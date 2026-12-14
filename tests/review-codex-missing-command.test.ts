import { expect, test } from 'bun:test';
import { pre, post, report } from './support/codex.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

test('対象候補のcommandが欠けているときは未検出と取得不能を区別する', async () => {
  const result = await report([pre, { ...post, command: undefined }]);
  expect(result.PostToolUse.message).toContain('取得不能');
  expect(result.PostToolUse.message).not.toContain('未検出');
  expect(result.PreToolUse.ready).toBe(true);
});

test('識別情報が不完全な候補と明らかに別のhookを区別する', async () => {
  for (const field of ['matcher', 'handlerType', 'command']) {
    const candidate = { ...pre, [field]: null };
    const result = await report([candidate, post]);
    expect(result.PreToolUse.message, field).toContain('取得不能');
    expect(result.PostToolUse.ready).toBe(true);
    expect((await report([pre, candidate, post])).ready).toBe(false);
  }
  const otherCommand = { ...pre, matcher: undefined, command: 'node /rein/hooks/other.mjs' };
  expect((await report([pre, otherCommand, post])).ready).toBe(true);
  const other = { ...pre, matcher: 'Read', command: undefined };
  expect((await report([other, post])).PreToolUse.message).toContain('未検出');
  expect((await report([pre, other, post])).ready).toBe(true);
});
