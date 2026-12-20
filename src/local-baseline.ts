import assert from 'node:assert/strict';
import { readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { probeCases, probeCommand } from './bun-report.ts';
import { commandRunner } from './command.ts';
import { matchesAny, readConfig } from './config.ts';
import { correspondingMutation, unchangedStatement } from './local-correspondence.ts';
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

async function headFault(
  root: string,
  module: string,
  tests: string[],
  change: Change,
  edited: string,
  before: string,
) {
  assert(tests.length, '追加故障のテストを特定できません');
  return bunTestCopies(root)(async (copy) => {
    const tracked: string[] = [];
    const added: string[] = [];
    for (const path of tests) {
      const inHead = gitText(copy.root, ['--literal-pathspecs', 'ls-tree', 'HEAD', '--', path]);
      (inHead ? tracked : added).push(path);
    }
    const detected = async (paths: string[]) => {
      const reports = await Array.fromAsync(paths, (test) =>
        replay(copy.root, module, test, change),
      );
      return reports.flat().some((row) => row.failed.length > 0);
    };
    if (added.length) {
      writeFileSync(join(copy.root, edited), before);
      if (await detected(added)) {
        return true;
      }
    }
    restoreHeadSuite(copy.root, module);
    assert(
      readFileSync(join(copy.root, module), 'utf8').includes(change.from),
      'HEAD に追加故障の置換対象がありません',
    );
    return detected(tracked);
  });
}

type Key = Record<string, unknown>;
type Scan = (module: string, cwd: string, env: NodeJS.ProcessEnv) => Promise<Key[]>;

function restoreHeadSuite(root: string, module: string) {
  const { testGlobs } = readConfig(root);
  const tests = (args: string[]) =>
    gitText(root, args)
      .split('\0')
      .filter((path) => path.length > 0 && matchesAny(path, testGlobs));
  const changed = tests([
    'diff',
    '--relative',
    '--no-renames',
    '--name-only',
    '-z',
    'HEAD',
    '--',
    '.',
  ]);
  const added = tests(['ls-files', '--others', '--exclude-standard', '-z']);
  for (const path of added) {
    rmSync(join(root, path));
  }
  restoreHead(root, [module, ...changed]);
}

function headMutations(root: string, module: string, scan: Scan) {
  let baseline: { keys: Key[]; source: string } | undefined;
  const transpiler = new Bun.Transpiler({ loader: 'ts' });
  function normalized(rule: unknown, value: string) {
    const code =
      rule === 'BlockStatement'
        ? 'export function candidate() ' + value
        : 'export default (' + value + ');';
    return transpiler.transformSync(code);
  }
  function equivalent(rule: unknown, a: unknown, b: unknown) {
    if (a === b) {
      return true;
    }
    assert(nonblank(a) && nonblank(b), '変異の式を比較できません');
    return normalized(rule, a) === normalized(rule, b);
  }
  return async (key: Key) => {
    baseline ??= await bunTestCopies(root)(async (copy) => {
      restoreHeadSuite(copy.root, module);
      const source = readFileSync(join(copy.root, module), 'utf8');
      const keys = await scan(module, copy.root, copy.env);
      assert(readFileSync(join(copy.root, module), 'utf8') === source, 'HEAD の実装が変わりました');
      return { keys, source };
    });
    const { keys, source } = baseline;
    const current = readFileSync(join(root, module), 'utf8');
    assert(keys.length, 'HEAD の変異一覧が空です');
    const same = keys.filter(
      (row) => row.rule === key.rule && equivalent(key.rule, row.original, key.original),
    );
    const matches = same.filter((row) => equivalent(key.rule, row.replacement, key.replacement));
    if (same.length === 0 && nonblank(key.original) && !source.includes(key.original)) {
      return correspondingMutation(root, key, keys, source, current);
    }
    assert(matches.length === 1 && matches[0], 'HEAD の同じ変異を一意に特定できません');
    if (
      matches[0].detected !== true &&
      keys.some((row) => row.rule === key.rule && row !== matches[0]) &&
      !unchangedStatement(root, source, current, key.original)
    ) {
      return correspondingMutation(root, key, keys, source, current);
    }
    return {
      detected: matches[0].detected === true,
      uncertain: false,
      numbersChanged: false,
      retainsNumber: false,
      original: key.original,
    };
  };
}

function applyChange(target: string, change: Change) {
  assert(realpathSync(target) === target, '写しの実装が異なります');
  const source = readFileSync(target, 'utf8');
  const index = source.indexOf(change.from);
  assert(
    index >= 0 && index === source.lastIndexOf(change.from),
    '変異の置換箇所が一意ではありません',
  );
  const body = source.slice(0, index) + change.to + source.slice(index + change.from.length);
  writeFileSync(target, body);
  return body;
}

async function cases(
  root: string,
  test: string,
  module: string,
  version: 'head' | 'mixed' | 'previous',
  before: string,
  change?: Change,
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
    const target = join(copy.root, module);
    const body = change && applyChange(target, change);
    const options = { cwd: copy.root, env: copy.env, stdout: 'capture' as const };
    if (config.prepare.length) {
      await run(config.prepare, options);
      assert(
        body === undefined || readFileSync(target, 'utf8') === body,
        'prepare 後の変異を確認できません',
      );
    }
    const result = await run(probeCommand(config, test, copy.report), {
      ...options,
      allowFailure: true,
    });
    const label = { head: 'HEAD', previous: '編集直前', mixed: '現実装とHEADのテスト' };
    assert(
      !result.signal &&
        !result.timedOut &&
        (result.code === 0 || (version === 'mixed' && result.code === 1)),
      label[version] + ' の実行に失敗しました',
    );
    const text = readFileSync(copy.report, 'utf8');
    const review = () => probeCases(text, copy.root, test, 'review');
    if (version === 'mixed' && result.code === 1 && !change) {
      const normal = probeCases(text, copy.root, test);
      assert(normal.failed.length, 'HEAD のテストで通常実行の失敗を確認できません');
      return { code: result.code, review, tests: normal.tests };
    }
    return { code: result.code, review, tests: undefined };
  });
}

async function restoredDetection(
  root: string,
  test: string,
  module: string,
  before: string,
  change: Change,
  head: string[],
  normal: ReturnType<typeof probeCases>,
) {
  const mutated = await cases(root, test, module, 'mixed', before, change);
  const report = mutated.review();
  assert(
    isDeepStrictEqual(normal.tests, head) && isDeepStrictEqual(report.tests, head),
    '現実装で HEAD の実行テストが変わりました',
  );
  assert(
    mutated.code === (report.failed.length ? 1 : 0),
    '変異後の終了コードと失敗名が一致しません',
  );
  return report.failed.some((name) => !normal.failed.includes(name));
}

export async function changedImplementation(
  root: string,
  edits: Edit[],
  modules: string[],
  initial: Record<string, string>,
  faultTests: string[],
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
  const mixed = await cases(root, test, module, 'mixed', before);
  if (mixed.code === 0) {
    return undefined;
  }
  const head = (await cases(root, test, module, 'head', before)).review().tests;
  const previous = (await cases(root, test, module, 'previous', before)).review().tests;
  assert(
    head.length === previous.length,
    'HEAD と編集直前の実行テスト数が異なります。開始前の追加も含め、session を替えても件数差は残ります。追加をまとめて適用するか、前段をコミットして新規開始してください',
  );
  const detectedAtHead = headMutations(root, module, scan);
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
      if (await headFault(root, module, faultTests, definition, test, before)) {
        return false;
      }
      assert(detected(fault), '新しいテストでの追加故障の検出を確認できません');
      return true;
    }
    const { original: from, replacement: to } = key ?? {};
    assert(nonblank(from) && typeof to === 'string', '変異の置換内容を特定できません');
    const change = { from, to };
    assert(key);
    const status = await detectedAtHead(key);
    if (!status.numbersChanged && status.detected) {
      return false;
    }
    if (
      (status.numbersChanged ||
        status.uncertain ||
        (status.original !== from && isDeepStrictEqual(mixed.tests, head))) &&
      (await restoredDetection(root, test, module, before, change, head, mixed.review()))
    ) {
      return false;
    }
    assert(!status.uncertain, 'HEAD の変異が同じ宣言に対応するか確認できません');
    if (status.detected && status.retainsNumber) {
      return false;
    }
    const rows = await replay(root, module, test, change);
    assert(rows.some(detected), '新しいテストでの変異検出を確認できません');
    if (status.detected) {
      assert(nonblank(status.original), 'HEAD の置換元がありません');
      const prior = await replay(root, module, test, { from, to: status.original });
      const failures = new Set(prior.flatMap((row) => row.failed));
      return rows.some((row) =>
        row.failed.some((name) => !existing.has(name) && failures.has(name)),
      );
    }
    return true;
  };
}
