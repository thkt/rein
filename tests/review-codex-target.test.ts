import { expect, test } from 'bun:test';
import { pre, post, report } from './support/codex.ts';
import manifest from '../plugins/rein/hooks/hooks.json';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

test('commit用ではない同一プラグインのhookを完了扱いにしない', async () => {
  const other = { ...post, matcher: 'Read', command: 'node /rein/hooks/other.mjs' };
  expect((await report([pre, other])).ready).toBe(false);
  expect((await report([pre, { ...other, matcher: 'Bash' }])).ready).toBe(false);
  expect((await report([pre, { ...post, matcher: 'Read' }])).ready).toBe(false);
  expect(
    (await report([pre, { ...post, command: 'echo node /rein/hooks/commit-hook.mjs' }])).ready,
  ).toBe(false);
  expect(
    (
      await report([
        pre,
        {
          ...post,
          sourcePath: '/rein/hooks/hooks.json',
          command: 'node /other/hooks/commit-hook.mjs',
        },
      ])
    ).ready,
  ).toBe(false);
  const command = manifest.hooks.PostToolUse[0]?.hooks[0]?.command.replaceAll(
    '${CLAUDE_PLUGIN_ROOT}',
    '/repo with spaces/rein',
  );
  expect((await report([pre, other, { ...post, command }])).ready).toBe(true);
});
