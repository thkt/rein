import { expect, test } from 'bun:test';
import { pre, post, reportProjects } from './support/codex.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

test('同じプロジェクトの承認済みと再承認待ちが矛盾するときは応答順によらず取得不能とする', async () => {
  const cwd = process.cwd();
  const trusted = { cwd, hooks: [pre, post], errors: [] };
  const modified = { cwd, hooks: [pre, { ...post, trustStatus: 'modified' }], errors: [] };
  for (const data of [
    [trusted, modified],
    [modified, trusted],
  ]) {
    const result = await reportProjects(data);
    expect(result.ready).toBe(false);
    expect(result.PostToolUse.message).toContain('取得不能');
    expect(result.PostToolUse.message).toContain('再実行');
  }
});
