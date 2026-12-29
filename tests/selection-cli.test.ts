import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { baseEnv, fileFixture, type Fixture } from './support/runner-affected.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

const tests = [
  'outside.spec.ts',
  'one.test.ts',
  'two.test.ts',
  'extra.test.ts',
  'safe.test.ts',
  'skip.test.ts',
];
const config = {
  runner: 'bun',
  testGlobs: ['*.test.ts'],
  globalChanges: ['global.ts'],
  assurance: ['safe.test.ts'],
  dependencies: [
    { inputs: ['src/*.ts', 'global.ts', 'package.json'], tests: ['one.test.ts'] },
    { inputs: ['src/a.ts', 'extra.test.ts'], tests: ['two.test.ts'] },
    { inputs: ['missing.ts'], tests: ['absent.test.ts'] },
  ],
  collect: ['bun', 'fail.ts'],
  prepare: ['bun', 'fail.ts'],
};
const fail = "await Bun.write('executed', '1'); process.exit(1)";
const files = {
  ...Object.fromEntries(tests.map((path) => [path, fail])),
  'fail.ts': fail,
  '.rein/config.json': JSON.stringify(config),
  'src/a.ts': '',
  'global.ts': '',
  'unknown.ts': '',
  'missing.ts': '',
  'package.json': '{}',
};

function run(f: Fixture, input: unknown, env: NodeJS.ProcessEnv = {}) {
  return spawnSync(join(import.meta.dir, '../bin/rein'), ['selection'], {
    cwd: f.repo,
    env: { ...baseEnv(f), ...env },
    input: JSON.stringify(input),
    encoding: 'utf8',
  });
}

function selection(f: Fixture, changed: string[], env?: NodeJS.ProcessEnv) {
  const result = run(f, { tests, changed }, env);
  expect(result.status, result.stderr).toBe(0);
  const parsed: unknown = JSON.parse(result.stdout);
  return parsed;
}

test('selectionは収集も実行も記録もせず、明示依存と追加テスト、assurance、範囲外を入力順に残す', async () => {
  await fileFixture(files, async (f) => {
    const before = readdirSync(f.repo);
    expect(selection(f, ['src/a.ts', 'extra.test.ts', 'src/a.ts'])).toEqual({
      kind: 'some',
      tests: tests.slice(0, -1),
    });
    expect(selection(f, ['extra.test.ts'])).toEqual({
      kind: 'some',
      tests: ['outside.spec.ts', 'two.test.ts', 'extra.test.ts', 'safe.test.ts'],
    });
    expect(readdirSync(f.repo)).toEqual(before);
  });
});

test('selectionは未対応、削除、全件指定、対応先の不足で一覧全体に戻る', async () => {
  await fileFixture(files, async (f) => {
    const all = { kind: 'all', tests };
    for (const path of [
      'unknown.ts',
      'src/deleted.ts',
      'global.ts',
      'package.json',
      'missing.ts',
    ]) {
      expect(selection(f, ['src/a.ts', path])).toEqual(all);
    }
    symlinkSync('a.ts', join(f.repo, 'src/link.ts'));
    expect(selection(f, ['src/link.ts'])).toEqual(all);
    expect(selection(f, [])).toEqual(all);
    expect(selection(f, ['src/a.ts'], { REIN_FULL: '1' })).toEqual(all);
    for (const path of ['../src/a.ts', 'src//a.ts', '/src/a.ts']) {
      const result = run(f, { tests, changed: [path] });
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
    }
  });
});

test('selectionは設定を信頼できない場合とBun以外では全件を返す', async () => {
  await fileFixture(files, async (f) => {
    for (const value of [
      '{',
      JSON.stringify({ ...config, runner: 'vitest' }),
      JSON.stringify({ ...config, assurance: ['unknown.test.ts'] }),
    ]) {
      writeFileSync(join(f.repo, '.rein/config.json'), value);
      expect(selection(f, ['src/a.ts'])).toEqual({ kind: 'all', tests });
    }
  });
});
