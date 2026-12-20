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

type Change = { from: string; to: string };

function restoreHead(root: string, paths: string[]) {
  gitText(root, ['--literal-pathspecs', 'restore', '--source=HEAD', '--worktree', '--', ...paths]);
}

async function replay(root: string, module: string, test: string, change: Change) {
  const { results } = await checkFaults(
    root,
    { module, test: [test], faults: [{ from: change.from, to: change.to }] },
    undefined,
    'review',
  );
  const [result] = results;
  assert(
    result && 'after' in result && result.after,
    result && 'reason' in result ? result.reason : '変異を再現できません',
  );
  return result.after;
}

async function headFault(root: string, module: string, test: string, change: Change) {
  return bunTestCopies(root)(async (copy) => {
    restoreHead(copy.root, [test, module]);
    assert(
      readFileSync(join(copy.root, module), 'utf8').includes(change.from),
      'HEAD に追加故障の置換対象がありません',
    );
    const rows = await replay(copy.root, module, test, change);
    return rows.some((row) => row.failed.length > 0);
  });
}

type Key = Record<string, unknown>;
type Scan = (module: string, cwd: string, env: NodeJS.ProcessEnv) => Promise<Key[]>;

function headMutations(root: string, module: string, test: string, scan: Scan) {
  let baseline: { keys: Key[]; source: string } | undefined;
  const transpiler = new Bun.Transpiler({ loader: 'ts' });
  const expression = (value: string) => transpiler.transformSync('export default (' + value + ');');
  function equivalent(a: unknown, b: unknown) {
    if (a === b) {
      return true;
    }
    assert(nonblank(a) && nonblank(b), '変異の式を比較できません');
    return expression(a) === expression(b);
  }
  return async (key: Key) => {
    baseline ??= await bunTestCopies(root)(async (copy) => {
      restoreHead(copy.root, [test, module]);
      const source = readFileSync(join(copy.root, module), 'utf8');
      const keys = await scan(module, copy.root, copy.env);
      assert(readFileSync(join(copy.root, module), 'utf8') === source, 'HEAD の実装が変わりました');
      return { keys, source };
    });
    const { keys, source } = baseline;
    assert(keys.length, 'HEAD の変異一覧が空です');
    const same = keys.filter(
      (row) => row.rule === key.rule && equivalent(row.original, key.original),
    );
    const matches = same.filter((row) => equivalent(row.replacement, key.replacement));
    if (same.length === 0 && nonblank(key.original) && !source.includes(key.original)) {
      return 'new-site';
    }
    assert(matches.length === 1 && matches[0], 'HEAD の同じ変異を一意に特定できません');
    return matches[0].detected === true ? 'detected' : 'missed';
  };
}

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
      restoreHead(copy.root, paths);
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
  scan: Scan,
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
  const detectedAtHead = headMutations(root, module, test, scan);
  const existing = new Set([...head, ...previous]);
  const detected = (row: { tests: string[]; failed: string[] }) =>
    previous.every((name) => row.tests.includes(name)) &&
    row.failed.some((name) => !existing.has(name));
  return async (
    key: Record<string, unknown> | undefined,
    fault?: { tests: string[]; failed: string[] },
    definition?: Change,
  ) => {
    if (fault) {
      assert(definition, '追加故障の置換内容を特定できません');
      if (await headFault(root, module, test, definition)) {
        return false;
      }
      assert(detected(fault), '新しいテストでの追加故障の検出を確認できません');
      return true;
    }
    const { original: from, replacement: to } = key ?? {};
    assert(nonblank(from) && typeof to === 'string', '変異の置換内容を特定できません');
    const change = { from, to };
    assert(key);
    if ((await detectedAtHead(key)) === 'detected') {
      return false;
    }
    const rows = await replay(root, module, test, change);
    assert(rows.some(detected), '新しいテストでの変異検出を確認できません');
    return true;
  };
}
