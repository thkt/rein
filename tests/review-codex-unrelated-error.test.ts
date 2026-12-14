import { expect, test } from 'bun:test';
import { report } from './support/codex.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

test('別のhookの読取エラーがあってもreinの無効状態を報告する', async () => {
  const errors = [{ path: '/other-plugin/hooks/hooks.json', message: 'invalid JSON' }];
  expect(
    (
      await report([], undefined, [
        { path: '/home/rein/plugins/cache/rein/other/1/hooks/hooks.json', message: 'invalid JSON' },
      ])
    ).PreToolUse.message,
  ).toContain('未検出');
  const disabled = await report([], { installed: true, enabled: false }, errors);
  expect(disabled.PreToolUse.message).toContain('無効');
  expect(
    (await report([], { installed: false, enabled: false }, errors)).PostToolUse.message,
  ).toContain('未導入');
  expect((await report([], undefined, errors)).PostToolUse.message).toContain('未検出');
  expect(
    (await report([], undefined, [{ path: '/rein/hooks/hooks.json', message: 'invalid JSON' }]))
      .PreToolUse.message,
  ).toContain('取得不能');
});
