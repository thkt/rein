import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { probeCases, probeCommand } from './bun-report.ts';
import { commandRunner } from './command.ts';
import { readConfig } from './config.ts';
import { checkFaults } from './faults.ts';
import { gitText } from './git.ts';
import { bunTestCopies } from './mutation-copy.ts';
import { nonblank } from './values.ts';

type Edit = { path: string; before: string | null };

async function cases(
  root: string,
  test: string,
  module: string,
  version: 'head' | 'mixed' | 'previous',
  before: string,
) {
  const config = readConfig(root);
  const run = commandRunner('local tests');
  return bunTestCopies(root)(async (copy) => {
    if (version === 'previous') {
      writeFileSync(join(copy.root, test), before);
    } else {
      const paths = version === 'head' ? [test, module] : [test];
      gitText(copy.root, [
        '--literal-pathspecs',
        'restore',
        '--source=HEAD',
        '--worktree',
        '--',
        ...paths,
      ]);
    }
    const options = { cwd: copy.root, env: copy.env, stdout: 'capture' as const };
    if (config.prepare.length) {
      await run(config.prepare, options);
    }
    const result = await run(probeCommand(config, test, copy.report), {
      ...options,
      allowFailure: true,
    });
    if (version === 'mixed' && result.code === 1 && !result.signal && !result.timedOut) {
      const report = probeCases(readFileSync(copy.report, 'utf8'), copy.root, test);
      assert(report.failed.length, 'HEAD のテストで通常実行の失敗を確認できません');
      return undefined;
    }
    const label = { head: 'HEAD', previous: '編集直前', mixed: '現実装とHEADのテスト' };
    assert(result.code === 0, label[version] + ' の通常実行に失敗しました');
    if (version === 'mixed') {
      return [];
    }
    return probeCases(readFileSync(copy.report, 'utf8'), copy.root, test, 'review').tests;
  });
}

export async function changedImplementation(
  root: string,
  edits: Edit[],
  modules: string[],
  initial: Record<string, string>,
) {
  const [edit] = edits;
  const [module] = modules;
  if (
    edits.length !== 1 ||
    !edit ||
    edit.before === null ||
    initial[edit.path] === undefined ||
    modules.length !== 1 ||
    module === undefined ||
    readConfig(root).runner !== 'bun'
  ) {
    return undefined;
  }
  const { path: test, before } = edit;
  const git = (...args: string[]) => gitText(root, ['--literal-pathspecs', ...args]);
  if (!git('diff', '--name-only', 'HEAD', '--', module) || !git('ls-tree', 'HEAD', '--', test)) {
    return undefined;
  }
  if (await cases(root, test, module, 'mixed', before)) {
    return undefined;
  }
  const head = await cases(root, test, module, 'head', before);
  const previous = await cases(root, test, module, 'previous', before);
  assert(
    head && previous && head.length === previous.length,
    'HEAD と編集直前の実行テスト数が異なります',
  );
  const existing = new Set([...head, ...previous]);
  const detected = (row: { tests: string[]; failed: string[] }) =>
    previous.every((name) => row.tests.includes(name)) &&
    row.failed.some((name) => !existing.has(name));
  return async (
    key: Record<string, unknown> | undefined,
    fault?: { tests: string[]; failed: string[] },
  ) => {
    if (fault) {
      assert(detected(fault), '新しいテストでの追加故障の検出を確認できません');
      return;
    }
    const { original: from, replacement: to } = key ?? {};
    assert(nonblank(from) && typeof to === 'string', '変異の置換内容を特定できません');
    const { results } = await checkFaults(
      root,
      { module, test: [test], faults: [{ from, to }] },
      undefined,
      'review',
    );
    const [result] = results;
    assert(
      result && 'after' in result && result.after,
      result && 'reason' in result ? result.reason : '変異を再現できません',
    );
    assert(result.after.some(detected), '新しいテストでの変異検出を確認できません');
  };
}
