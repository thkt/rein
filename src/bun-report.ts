import assert from 'node:assert/strict';
import { sha256 } from './values.ts';
import { type FeedbackConfig, repoPath } from './config.ts';

function named(name: string) {
  return (child: Bun.XML.Node['children'][number]): child is Bun.XML.Node =>
    typeof child !== 'string' && 'name' in child && child.name === name;
}

function elements(node: Bun.XML.Node, name: string) {
  return node.children.filter(named(name));
}

const skippedElement = named('skipped');
const failure = named('failure');
const error = named('error');

function failedCase(item: Bun.XML.Node) {
  return item.children.some(failure) || item.children.some(error);
}

function testcasesInNestedSuites(node: Bun.XML.Node): Bun.XML.Node[] {
  return [
    ...elements(node, 'testcase'),
    ...elements(node, 'testsuite').flatMap(testcasesInNestedSuites),
  ];
}

function junitCount(node: Bun.XML.Node, name: string, fallback?: string): number {
  const value = node.attributes[name] ?? fallback;
  assert(value !== undefined && /^\d+$/.test(value), `JUnitの${name}が不正です`);
  const result = Number(value);
  assert(Number.isSafeInteger(result), `JUnitの${name}が不正です`);
  return result;
}

function hasReportedFailure(node: Bun.XML.Node) {
  return junitCount(node, 'failures') > 0 || junitCount(node, 'errors', '0') > 0;
}

export function readBunSuites(text: string, root: string) {
  const report = globalThis.Bun.XML.parse(text, { compact: false });
  assert(report.name === 'testsuites', 'Bun JUnitのrootがありません');
  const suites = new Map<string, Bun.XML.Node>();
  for (const suite of elements(report, 'testsuite')) {
    const file = suite.attributes.file;
    assert(file !== undefined && file.trim() !== '', 'JUnitのテストファイルがありません');
    const owner = repoPath(root, file);
    assert(!suites.has(owner), `JUnitのファイルが重複しています: ${file}`);
    suites.set(owner, suite);
  }
  return { report, suites };
}

export function durationMs(time: string | undefined) {
  if (time === undefined || !/^\d+(?:\.\d+)?$/.test(time)) {
    return undefined;
  }
  const ms = Number(time) * 1000;
  return Number.isFinite(ms) ? ms : undefined;
}

type LineTiming = { number: number; count: number; ms: number };

const emptyLine = (number: number): LineTiming => ({ number, count: 0, ms: 0 });

function slowestLine(cases: Bun.XML.Node[]) {
  const lines = new Map<number, LineTiming>();
  for (const item of cases) {
    if (item.children.some(skippedElement)) {
      continue;
    }
    const number = Number(item.attributes.line);
    const ms = durationMs(item.attributes.time);
    if (!Number.isSafeInteger(number) || number < 1 || ms === undefined) {
      return undefined;
    }
    const line = lines.getOrInsertComputed(number, emptyLine);
    line.count++;
    line.ms += ms;
  }
  return lines
    .values()
    .reduce<LineTiming | undefined>(
      (longest, line) => (!longest || line.ms > longest.ms ? line : longest),
      undefined,
    );
}

export type BunFileResult = {
  time: string | undefined;
  suite: Bun.XML.Node;
  slowestLine: () => LineTiming | undefined;
  tests: number;
  passed: number;
  skipped: number;
  unhandled: boolean;
  failedCases: number;
  failed: boolean;
};

function suiteResult(root: string, owner: string, suite: Bun.XML.Node): BunFileResult {
  const file = suite.attributes.file;
  const suiteTests = junitCount(suite, 'tests');
  const suiteSkipped = junitCount(suite, 'skipped');
  const cases = testcasesInNestedSuites(suite);
  assert(cases.length === suiteTests, `JUnitのファイル別件数が一致しません: ${file}`);
  let skippedCases = 0;
  let failedCases = 0;
  for (const item of cases) {
    assert(
      item.attributes.file !== undefined &&
        item.attributes.file !== '' &&
        repoPath(root, item.attributes.file) === owner,
      `JUnitのtestcaseのファイルが一致しません: ${file}`,
    );
    if (failedCase(item)) {
      failedCases++;
    } else if (item.children.some(skippedElement)) {
      skippedCases++;
    }
  }
  assert(skippedCases === suiteSkipped, `JUnitのskip件数が一致しません: ${file}`);
  return {
    time: suite.attributes.time,
    suite,
    slowestLine: () => (suiteTests - suiteSkipped > 1 ? slowestLine(cases) : undefined),
    tests: suiteTests,
    passed: suiteTests - suiteSkipped - failedCases,
    skipped: suiteSkipped,
    unhandled:
      failedCases > 0 &&
      cases.some(
        ({ attributes }) =>
          attributes.name === '(unhandled error)' && attributes.line === undefined,
      ),
    failedCases,
    failed: failedCases > 0 || hasReportedFailure(suite),
  };
}

export function readBunReport(
  text: string,
  root: string,
  candidates: Set<string>,
  allowSkipped?: boolean,
): Map<string, BunFileResult> {
  const { report, suites } = readBunSuites(text, root);
  if (allowSkipped !== undefined) {
    const tests = junitCount(report, 'tests');
    const skipped = junitCount(report, 'skipped');
    assert(tests > 0 && skipped <= tests, 'JUnitの完了件数が不正または0件です');
    assert(allowSkipped || skipped === 0, '許可されていないskipがあります');
    assert(!hasReportedFailure(report), 'JUnitに失敗が記録されています');
  }
  const results = new Map<string, BunFileResult>();
  let tests = 0;
  let skipped = 0;
  for (const [owner, suite] of suites) {
    assert(candidates.has(owner), `JUnitに候補外のファイルがあります: ${suite.attributes.file}`);
    const result = suiteResult(root, owner, suite);
    results.set(owner, result);
    tests += result.tests;
    skipped += result.skipped;
  }
  assert(
    tests === junitCount(report, 'tests') && skipped === junitCount(report, 'skipped'),
    'JUnitのファイル別件数と全体件数が一致しません',
  );
  if (allowSkipped !== undefined) {
    for (const [owner, result] of results) {
      assert(result.tests > 0, 'JUnitの完了件数が不正または0件です');
      assert(result.failedCases === 0, `JUnitのtestcaseが失敗しています: ${owner}`);
      assert(!result.failed, 'JUnitに失敗が記録されています');
    }
  }
  return results;
}

export function failedBunFiles(text: string, root: string) {
  const { suites } = readBunSuites(text, root);
  return [...suites]
    .filter(
      ([, suite]) => hasReportedFailure(suite) || testcasesInNestedSuites(suite).some(failedCase),
    )
    .map(([owner]) => owner);
}

export function probeCommand(
  config: FeedbackConfig,
  file: string,
  report: string,
  preload?: string,
) {
  return [
    process.execPath,
    ...config.bunArgs,
    ...(preload === undefined ? [] : ['--preload=' + preload]),
    'test',
    './' + file,
    ...config.testArgs,
    '--parallel=1',
    '--reporter=junit',
    '--reporter-outfile',
    report,
  ];
}

export function probeCases(
  text: string,
  root: string,
  file: string,
  mode: 'probe' | 'measure' | 'inspect' | 'review' = 'probe',
) {
  const result = readBunReport(
    text,
    root,
    new Set([file]),
    mode === 'measure' ? false : undefined,
  ).get(file);
  assert(result, 'JUnitに対象ファイルがありません');
  assert(
    (mode !== 'inspect' && mode !== 'review') || !result.skipped,
    'skipがあるため確認範囲が不完全です',
  );
  const tests: string[] = [];
  const failed: string[] = [];
  const failures: { test: string; messageHash: string }[] = [];
  const label = (name: string) =>
    mode === 'measure' ? name.replaceAll('\\', '\\\\').replaceAll('>', '\\>') : name;
  const separator = mode === 'measure' ? ' > ' : ' ';
  function visit(node: Bun.XML.Node, prefix: string) {
    for (const child of elements(node, 'testsuite')) {
      visit(child, prefix + label(child.attributes.name ?? '') + separator);
    }
    for (const item of elements(node, 'testcase')) {
      if (item.children.some(skippedElement)) {
        continue;
      }
      const name = item.attributes.name;
      assert(name !== undefined && name !== '', 'JUnitにテスト名がありません');
      tests.push(prefix + label(name));
      const problems = [...elements(item, 'failure'), ...elements(item, 'error')];
      assert(
        !problems.some((problem) => problem.attributes.type === 'TimeoutError'),
        '時間切れで判定できません: ' + prefix + name,
      );
      if (mode === 'review') {
        assert(
          problems.every(
            (problem) => problem.name === 'failure' && problem.attributes.type === 'AssertionError',
          ),
          '期待値の不一致を確認できません: ' + prefix + name,
        );
        for (const problem of problems) {
          const message = problem.attributes.message;
          assert(
            message !== undefined && message.trim() !== '',
            '期待値の失敗メッセージがありません',
          );
          failures.push({ test: prefix + name, messageHash: sha256(message) });
        }
      }
      if (problems.length) {
        failed.push(prefix + label(name));
      }
    }
  }
  visit(result.suite, '');
  assert(
    tests.length && new Set(tests).size === tests.length,
    '実行テストが0件かテスト名が重複しています',
  );
  assert(result.failed === failed.length > 0, 'ファイルとケースの失敗が一致しません');
  return { tests: tests.sort(), failed: failed.sort(), ...(mode === 'review' ? { failures } : {}) };
}
