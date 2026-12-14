import { expect, test } from 'bun:test';
import { pre, post, report } from './support/codex.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

test('reinのキャッシュを指す候補のpluginIdが欠けた場合は取得不能とする', async () => {
  const root = '/plugins/cache/rein/rein/0.9.0';
  const candidate = {
    ...post,
    pluginId: undefined,
    source: 'plugin',
    sourcePath: root + '/hooks/hooks.json',
    command: 'node ' + root + '/hooks/commit-hook.mjs',
  };
  const result = await report([pre, candidate]);
  expect(result.PostToolUse.message).toContain('取得不能');
  expect(result.PostToolUse.message).not.toContain('未検出');
  expect(result.PreToolUse.ready).toBe(true);
  expect(result.ready).toBe(false);
  expect((await report([pre, { ...candidate, command: undefined }])).PostToolUse.message).toContain(
    '取得不能',
  );
});

test('同じreinの定義にpluginIdが欠けた再承認待ちの候補があれば完了扱いにしない', async () => {
  const root = '/home/user/.codex/plugins/cache/rein/rein/0.9.0';
  const trusted = {
    ...post,
    sourcePath: root + '/hooks/hooks.json',
    command: 'node ' + root + '/hooks/commit-hook.mjs',
  };
  const modified = { ...trusted, pluginId: undefined, trustStatus: 'modified' };
  const result = await report([pre, trusted, modified]);
  expect(result.ready).toBe(false);
  expect(result.PostToolUse.message).toContain('取得不能');
  expect(result.PreToolUse.ready).toBe(true);
  expect((await report([{ ...modified, pluginId: 'other@rein' }, trusted, pre])).ready).toBe(true);
});

test('定義元がないときも実行パスからreinの候補を区別し、別のキャッシュは除外する', async () => {
  const candidate = {
    ...pre,
    pluginId: null,
    command: 'bun "/home/user name/plugins/cache/rein/rein/1/hooks/commit-hook.mjs"',
  };
  const result = await report([candidate, pre, post]);
  expect(result.PreToolUse.message).toContain('取得不能');
  expect(result.PostToolUse.ready).toBe(true);
  const other = { ...candidate, command: candidate.command.replace('/rein/rein/', '/other/rein/') };
  expect((await report([other, pre, post])).ready).toBe(true);
  expect((await report([other, post])).PreToolUse.message).toContain('未検出');
});
