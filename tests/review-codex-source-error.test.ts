import { expect, test } from 'bun:test';
import { pre, post, report } from './support/codex.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

test('承認済みの両hookと同じ定義ファイルの読取エラーがあれば完了扱いにしない', async () => {
  const sourcePath = '/rein/hooks/hooks.json';
  const hooks = [
    { ...pre, sourcePath },
    { ...post, sourcePath },
  ];
  const result = await report(hooks, undefined, [{ path: sourcePath, message: 'invalid JSON' }]);
  expect(result.ready).toBe(false);
  for (const hook of [result.PreToolUse, result.PostToolUse]) {
    expect(hook.ready).toBe(false);
    expect(hook.message).toContain('取得不能');
    expect(hook.message).toContain('再実行');
  }
  const other = await report(hooks, undefined, [
    { path: '/plugins/cache/other/other/1/hooks/hooks.json', message: 'invalid JSON' },
  ]);
  expect(other.ready).toBe(true);
});

test('読取エラーが片方の定義にだけ該当するときはもう一方の判定を保つ', async () => {
  const path = '/custom/hooks/hooks.json';
  const result = await report(
    [pre, { ...post, command: 'bun /custom/hooks/commit-hook.mjs', sourcePath: path }],
    undefined,
    [{ path, message: 'invalid JSON' }],
  );
  expect(result.PostToolUse.ready).toBe(false);
  expect(result.PreToolUse.ready).toBe(true);
  expect(
    (
      await report([pre, post], undefined, [
        { path: '/rein/hooks/hooks.json', message: 'invalid JSON' },
      ])
    ).ready,
  ).toBe(false);
});
