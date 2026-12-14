import { expect, test } from 'bun:test';
import manifest from '../plugins/rein/hooks/hooks.json';
import { pre, post, report } from './support/codex.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

test('別のスクリプトの標準入力にcommit-hook.mjsを指定しても承認済みのcommit hookとは判定しない', async () => {
  const other = { ...post, command: 'node /rein/other.mjs</rein/hooks/commit-hook.mjs' };
  const result = await report([pre, other]);
  expect(result.PostToolUse.ready).toBe(false);
  expect(result.ready).toBe(false);
});

test('commit前の検査でもリダイレクトや別コマンドのパスはスクリプト引数に数えない', async () => {
  for (const operator of ['>', '|', ';', '&&', '*']) {
    const command = 'bun /rein/other.mjs' + operator + '/rein/hooks/commit-hook.mjs';
    const result = await report([{ ...pre, command }, post]);
    expect(result.PreToolUse.ready, command).toBe(false);
    expect(result.ready, command).toBe(false);
  }
});

test('二重引用符で囲まれても展開を含むパスではcommit hookを特定しない', async () => {
  const root = '/repo/$DIR/rein';
  const wrapper = manifest.hooks.PostToolUse[0]?.hooks[0]?.command.replaceAll(
    '${CLAUDE_PLUGIN_ROOT}',
    root,
  );
  for (const command of ['node "/repo/$DIR/rein/hooks/commit-hook.mjs"', wrapper]) {
    expect((await report([pre, { ...post, command }])).ready, command).toBe(false);
  }
  const command = 'bun "/repo with spaces/rein/hooks/commit-hook.mjs"';
  expect((await report([pre, { ...post, command }])).ready).toBe(true);
});
