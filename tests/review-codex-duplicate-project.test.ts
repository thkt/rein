import { expect, test } from 'bun:test';
import { pre, post, reportProjects } from './support/codex.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

test('同じプロジェクトの承認済みと未承認が矛盾するときは完了扱いにしない', async () => {
  const cwd = process.cwd();
  const trusted = { cwd, hooks: [pre, post], errors: [] };
  const pending = { cwd, hooks: [pre, { ...post, trustStatus: 'untrusted' }], errors: [] };
  expect((await reportProjects([trusted, pending])).ready).toBe(false);
  expect((await reportProjects([trusted, trusted])).ready).toBe(false);
  const other = { ...pending, cwd: cwd + '/other' };
  expect((await reportProjects([other, trusted])).ready).toBe(true);
  expect((await reportProjects([other])).PreToolUse.message).toContain('取得不能');
});
