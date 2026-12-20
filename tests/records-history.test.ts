import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  files,
  fixture,
  header,
  internalRecordFile,
  affectedArgs,
  run,
} from './support/rein-batch.ts';
import { commitFixture, git, bunPassedLine, bunFailedLine } from './support/runner-affected.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';
import { isRecord, isStringArray } from './support/json.ts';

useDefaultTimeout();

type Integer = { '#bigint': string };
type Contents = { '#map': [string, Integer][] };
type State = {
  event: { '#tup': [string, Integer] };
  base: Contents;
  work: Contents;
  chosen: { '#set': string[] };
  lastOk: boolean;
  rec: { '#map': [string, { '#set': { inputs: Contents; failed: boolean }[] }][] };
};

function integer(n: unknown): n is Integer {
  return isRecord(n) && typeof n['#bigint'] === 'string';
}

function contents(c: unknown): c is Contents {
  return (
    isRecord(c) &&
    Array.isArray(c['#map']) &&
    c['#map'].every(([key, n]) => typeof key === 'string' && integer(n))
  );
}

function isState(s: unknown): s is State {
  if (!isRecord(s) || !isRecord(s.event) || !isRecord(s.chosen) || !isRecord(s.rec)) {
    return false;
  }
  const event = s.event['#tup'];
  const records = s.rec['#map'];
  return (
    Array.isArray(event) &&
    typeof event[0] === 'string' &&
    integer(event[1]) &&
    contents(s.base) &&
    contents(s.work) &&
    isStringArray(s.chosen['#set']) &&
    typeof s.lastOk === 'boolean' &&
    Array.isArray(records) &&
    records.every(
      ([name, set]) =>
        typeof name === 'string' &&
        isRecord(set) &&
        Array.isArray(set['#set']) &&
        set['#set'].length <= 1 &&
        set['#set'].every(
          (r: unknown) => isRecord(r) && contents(r.inputs) && typeof r.failed === 'boolean',
        ),
    )
  );
}

function trace(directory: string) {
  const output = join(directory, 'trace.json');
  const result = spawnSync(
    process.execPath,
    [
      '--bun',
      'node_modules/.bin/quint',
      'run',
      'models/history.qnt',
      '--backend=typescript',
      '--init=begin',
      '--step=replay',
      '--max-samples=1',
      '--max-steps=23',
      '--verbosity=0',
      '--out-itf=' + output,
    ],
    { cwd: join(import.meta.dir, '..'), encoding: 'utf8' },
  );
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const data: unknown = JSON.parse(readFileSync(output, 'utf8'));
  assert(isRecord(data) && Array.isArray(data.states) && data.states.every(isState));
  const { states } = data;
  expect(states).toHaveLength(1 + Number(states[0]?.event['#tup'][1]['#bigint']));
  return states;
}

function source(value: string) {
  return `export const value = ${value};\n`;
}

function quality(name: string, file: string) {
  return (
    header +
    `import {value} from '../src/${file}.ts';
test('${name}', async () => {
  const other = value === 1 ? (await import('../src/' + process.env.REIN_HISTORY_FILE + '.ts')).value : 0;
  expect([value, other]).not.toContain(2);
});\n`
  );
}

function saved(repo: string) {
  const path = internalRecordFile(repo);
  if (!existsSync(path)) {
    return {};
  }
  const data: unknown = JSON.parse(readFileSync(path, 'utf8'));
  assert(isRecord(data) && isRecord(data.tests));
  return Object.fromEntries(
    Object.entries(data.tests).map(([file, entry]) => {
      assert(isRecord(entry) && isRecord(entry.inputs));
      const { inputs, failed } = entry;
      return [
        file,
        {
          failed: failed ?? false,
          inputs: Object.fromEntries(
            Object.entries(inputs).filter(([key]) => key.startsWith('src/')),
          ),
        },
      ];
    }),
  );
}

function expected(state: State) {
  return Object.fromEntries(
    state.rec['#map'].flatMap(([name, records]) =>
      records['#set'].map(({ failed, inputs }) => [
        `test/${name}.test.ts`,
        {
          failed,
          inputs: Object.fromEntries(
            inputs['#map'].map(([file, value]) => [
              `src/${file}.ts`,
              Bun.SHA256.hash(source(value['#bigint']), 'hex'),
            ]),
          ),
        },
      ]),
    ),
  );
}

test('編集・失敗・復元・commit の各段階で Git と Bun の選択と依存記録が Quint に一致する', async () => {
  const initial = Object.fromEntries(
    ['a', 'b', 'c'].map((file) => [`src/${file}.ts`, source('0')]),
  );
  await fixture(
    {
      'package.json': files['package.json'],
      '.rein.json': files['.rein.json'],
      'scripts/collect.ts': files['scripts/collect.ts'],
      '.gitignore': '.rein-records/\n',
      ...initial,
      'test/t1.test.ts': quality('t1', 'a'),
      'test/t2.test.ts': quality('t2', 'c'),
    },
    async (f) => {
      const history: string[] = [];
      for (const state of trace(f.runnerTmpdirOutsideRepo)) {
        const [action, value] = state.event['#tup'];
        history.push(action.length === 1 ? action + '=' + value['#bigint'] : action);
        const context = history.join(' → ');
        if (action === 'commit') {
          commitFixture(f.repo, context);
        } else if (action === 'check') {
          const { code, output } = run(f, affectedArgs, { REIN_HISTORY_FILE: 'b' });
          const selected = ['t1', 't2'].filter(
            (name) => output.includes(bunPassedLine(name)) || output.includes(bunFailedLine(name)),
          );
          expect(selected, context + '\n' + output).toEqual(state.chosen['#set'].toSorted());
          const failed = state.rec['#map']
            .filter(([, records]) => records['#set'].some((record) => record.failed))
            .map(([name]) => name);
          expect(
            selected.filter((name) => output.includes(bunFailedLine(name))),
            context + '\n' + output,
          ).toEqual(failed.toSorted());
          expect(code, context + '\n' + output).toBe(state.lastOk ? 0 : 1);
        } else if (action !== 'init') {
          writeFileSync(join(f.repo, `src/${action}.ts`), source(value['#bigint']));
        }
        const base = new Map(state.base['#map']);
        const changed = state.work['#map']
          .filter(([file, n]) => base.get(file)?.['#bigint'] !== n['#bigint'])
          .map(([file]) => `src/${file}.ts`);
        expect(git(f.repo, 'diff', '--name-only', 'main'), context).toBe(
          changed.toSorted().join('\n'),
        );
        expect(saved(f.repo), context).toEqual(expected(state));
      }
    },
  );
});
