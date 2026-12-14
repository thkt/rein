import { expect, test } from 'bun:test';
import { pre, post, report } from './support/codex.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

test('pluginIdとキャッシュ上の所有者が矛盾するhookを完了判定に使わない', async () => {
  const root = '/plugins/cache/other/other/1';
  const result = await report([
    pre,
    {
      ...post,
      sourcePath: root + '/hooks/hooks.json',
      command: 'node ' + root + '/hooks/commit-hook.mjs',
    },
  ]);
  expect(result.PostToolUse.ready).toBe(false);
  expect(result.ready).toBe(false);
  expect(result.PreToolUse.ready).toBe(true);
});

test('sourcePathがなくてもコマンドのキャッシュからプラグイン名とマーケットプレイスを照合する', async () => {
  for (const owner of ['other/rein', 'rein/other', 'rein/rein']) {
    const command = 'bun /home/plugins/cache/' + owner + '/1/hooks/commit-hook.mjs';
    expect((await report([{ ...pre, command }, post])).ready, owner).toBe(owner === 'rein/rein');
  }
});
