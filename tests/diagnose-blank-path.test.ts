import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

function run(env: NodeJS.ProcessEnv, ...args: string[]) {
  const result = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, '../src/runtime.ts'), 'improve', 'diagnose', ...args],
    { env },
  );
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).not.toContain('severity');
  return result.stderr.toString();
}

test('diagnoseは空のパスがcountと--itemsのどちらかを示す', () => {
  const countError = run(process.env, '', '--items', 'package.json');
  const itemsError = run(process.env, 'package.json', '--items', '');
  expect(countError).not.toBe(itemsError);
  expect(countError).toContain('countのパスが未指定または空');
  expect(itemsError).toContain('--itemsのパスが空');
});

test('diagnoseはファイルを読む前に未指定と空白だけのパスを検査する', () => {
  expect(run(process.env, '--items', 'missing.json')).toContain('countのパスが未指定または空');
  expect(run(process.env, ' \t', '--items', 'missing.json')).toContain(
    'countのパスが未指定または空',
  );
  expect(run(process.env, 'missing.json', '--items', ' \t')).toContain('--itemsのパスが空');
  expect(run(process.env, 'missing.json')).toContain('--itemsがない');
});

test('Gitの情報がなくてもdiagnoseは空の入力パスを特定する', () => {
  for (const [count, items, label] of [
    ['', 'package.json', 'count'],
    ['package.json', ' ', '--items'],
  ] as const) {
    const error = run({ ...process.env, GIT_DIR: 'missing.git' }, count, '--items', items);
    expect(error).toContain(label + 'のパス');
  }
});
