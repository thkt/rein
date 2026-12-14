import { expect, test } from 'bun:test';
import { pre, post, report } from './support/codex.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

test('検出済みのrein hookと矛盾する未導入情報を確定扱いしない', async () => {
  const result = await report(
    [{ pluginId: 'rein@rein', eventName: 'preToolUse', enabled: true, trustStatus: 'trusted' }],
    { installed: false, enabled: false },
  );
  expect(result.ready).toBe(false);
  expect(result.PostToolUse.message).not.toContain('未導入');
  expect(result.PostToolUse.message).toContain('取得不能');
  expect((await report([post], { installed: true, enabled: false })).PreToolUse.message).toContain(
    '取得不能',
  );
  expect((await report([pre], { installed: false, enabled: false })).PostToolUse.message).toContain(
    '取得不能',
  );
});
