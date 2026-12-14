import { expect, test } from 'bun:test';
import { pre, post, report } from './support/codex.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

test('承認状態が欠落しても確認済みの無効状態を保持する', async () => {
  const result = await report([pre, { ...post, enabled: false, trustStatus: undefined }]);
  expect(result.PostToolUse).toMatchObject({ enabled: false, trustStatus: null, ready: false });
  expect(result.PostToolUse.message).toContain('無効');
});
test('有効化状態が欠落しても承認状態を保持する', async () => {
  const result = await report([
    { ...pre, enabled: undefined },
    { ...post, enabled: undefined, trustStatus: 'untrusted' },
  ]);
  expect(result.PreToolUse).toMatchObject({ enabled: null, trustStatus: 'trusted', ready: false });
  expect(result.PostToolUse).toMatchObject({
    enabled: null,
    trustStatus: 'untrusted',
    ready: false,
  });
  expect(result.PostToolUse.message).toContain('/hooks');
});
