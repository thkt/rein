import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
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
import { isRecord } from './support/json.ts';

useDefaultTimeout();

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

function record(inputs: Record<string, number>, failed = false) {
  return {
    failed,
    inputs: Object.fromEntries(
      Object.entries(inputs).map(([file, value]) => [
        `src/${file}.ts`,
        Bun.SHA256.hash(source(String(value)), 'hex'),
      ]),
    ),
  };
}

test('編集・失敗・復元・commit の各段階で Git と Bun の選択と依存記録を確認する', async () => {
  const initial = Object.fromEntries(
    ['a', 'b', 'c'].map((file) => [`src/${file}.ts`, source('0')]),
  );
  await fixture(
    {
      'package.json': files['package.json'],
      '.rein/config.json': files['.rein/config.json'],
      'scripts/collect.ts': files['scripts/collect.ts'],
      '.gitignore': '.rein/records/\n',
      ...initial,
      'test/t1.test.ts': quality('t1', 'a'),
      'test/t2.test.ts': quality('t2', 'c'),
    },
    async (f) => {
      const work = { a: 0, b: 0, c: 0 };
      let base: Record<string, number> = { ...work };
      let expected: Record<string, ReturnType<typeof record>> = {};
      const history = ['init'];
      function verifyState() {
        const changed = Object.entries(work)
          .filter(([file, value]) => base[file] !== value)
          .map(([file]) => `src/${file}.ts`);
        const context = history.join(' → ');
        expect(git(f.repo, 'diff', '--name-only', 'main'), context).toBe(changed.join('\n'));
        expect(saved(f.repo), context).toEqual(expected);
      }
      function edit(file: keyof typeof work, value: number) {
        history.push(`${file}=${value}`);
        work[file] = value;
        writeFileSync(join(f.repo, `src/${file}.ts`), source(String(value)));
        verifyState();
      }
      function commit() {
        history.push('commit');
        commitFixture(f.repo, history.join(' → '));
        base = { ...work };
        verifyState();
      }
      function check(
        chosen: string[],
        t1: ReturnType<typeof record>,
        t2: ReturnType<typeof record>,
      ) {
        history.push('check');
        const { code, output } = run(f, affectedArgs, { REIN_HISTORY_FILE: 'b' });
        const context = history.join(' → ') + '\n' + output;
        const names = ['t1', 't2'];
        const selected = names.filter(
          (name) => output.includes(bunPassedLine(name)) || output.includes(bunFailedLine(name)),
        );
        const failed = Object.entries({ t1, t2 })
          .filter(([, entry]) => entry.failed)
          .map(([name]) => name);
        expect(selected, context).toEqual(chosen);
        expect(
          names.filter((name) => output.includes(bunFailedLine(name))),
          context,
        ).toEqual(failed);
        expect(code, context).toBe(failed.length ? 1 : 0);
        expected = { 'test/t1.test.ts': t1, 'test/t2.test.ts': t2 };
        verifyState();
      }

      verifyState();
      edit('a', 1);
      check(['t1', 't2'], record({ a: 1, b: 0 }), record({ c: 0 }));
      commit();
      edit('a', 2);
      check(['t1'], record({ a: 2, b: 0 }, true), record({ c: 0 }));
      edit('a', 1);
      check(['t1'], record({ a: 1, b: 0 }), record({ c: 0 }));
      edit('b', 2);
      check(['t1'], record({ a: 1, b: 2 }, true), record({ c: 0 }));
      commit();
      edit('c', 1);
      check(['t1', 't2'], record({ a: 1, b: 2 }, true), record({ b: 2, c: 1 }, true));
      edit('b', 0);
      check(['t1', 't2'], record({ a: 1, b: 0 }), record({ b: 0, c: 1 }));
      commit();
      edit('c', 0);
      check(['t2'], record({ a: 1, b: 0 }), record({ c: 0 }));
      edit('c', 1);
      edit('a', 0);
      check(['t1', 't2'], record({ a: 0 }), record({ b: 0, c: 1 }));
      edit('a', 2);
      edit('c', 0);
      check(['t1', 't2'], record({ a: 2 }, true), record({ c: 0 }));
    },
  );
});
