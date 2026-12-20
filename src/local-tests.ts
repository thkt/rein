import assert from 'node:assert/strict';
import {
  existsSync,
  readdirSync,
  mkdtempSync,
  rmSync,
  lstatSync,
  readlinkSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { verificationPath } from './installed.ts';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { commandRunner, FailureAlreadyReported } from './command.ts';
import { readConfig, matchesAny } from './config.ts';
import { checkFaults } from './faults.ts';
import { gitText } from './git.ts';
import { checkApplied, replace, withEdits } from './improve-files.ts';
import { packageScripts } from './inspect.ts';
import type { PackageManager } from './installed.ts';
import { fingerprint } from './verification-versions.ts';
import { evaluateVerifications } from './verification.ts';
import {
  assertObject,
  errorMessage,
  isRecord,
  assertStringRecord,
  isStringArray,
  nonblank,
  readObject,
  sha256,
} from './values.ts';

type Options = {
  id: string;
  start: boolean;
  modules: string[];
  file: string;
  fault?: string;
  items?: string;
  mutation: (args: string[]) => Promise<{ stdout: string; code: number | null }>;
  snapshot: () => Record<string, string>;
};
type Row = Record<string, unknown>;

function workingInputs(root: string) {
  const { testGlobs } = readConfig(root);
  const changed = gitText(root, [
    'diff',
    '--name-only',
    '--relative',
    '--no-renames',
    '-z',
    'HEAD',
    '--',
    '.',
  ]);
  const other = gitText(root, ['ls-files', '--others', '--exclude-standard', '-z']);
  const files = (changed + other).split('\0').filter(Boolean).sort();
  const changes = [];
  for (const path of files) {
    const target = join(root, path);
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (!stat) {
      changes.push([path, null]);
      continue;
    }
    if (stat.isSymbolicLink()) {
      changes.push([path, readlinkSync(target)]);
      continue;
    }
    assert(stat.isFile(), '通常のファイルではありません: ' + path);
    if (!matchesAny(path, testGlobs)) {
      changes.push([path, stat.mode, sha256(readFileSync(target))]);
    }
  }
  return sha256(JSON.stringify(changes));
}

function inputs(root: string, modules: string[]) {
  const paths = [...modules, 'package.json', '.rein.json'];
  return {
    head: gitText(root, ['rev-parse', 'HEAD']),
    sources: paths.map((path) => sha256(readFileSync(join(root, path)))),
    working: workingInputs(root),
  };
}

export function mutationItem(item: unknown, name: string) {
  return (
    isRecord(item) &&
    nonblank(item.key) &&
    nonblank(item.path) &&
    Number.isSafeInteger(item.line) &&
    nonblank(item.rule) &&
    typeof item.original === 'string' &&
    typeof item.replacement === 'string' &&
    (name !== 'errors' || nonblank(item.reason))
  );
}

class Incomplete extends Error {
  constructor(
    message: string,
    readonly details: unknown,
  ) {
    super(message);
  }
}

async function inspectModule(module: string, mutation: Options['mutation']) {
  const scan = await mutation([module]);
  const report: unknown = JSON.parse(scan.stdout);
  assertObject(report);
  if (
    scan.code !== 0 ||
    !isDeepStrictEqual(report.errors, []) ||
    !isDeepStrictEqual(report.timedOut, [])
  ) {
    throw new Incomplete('scan未確認: ' + module, { module, code: scan.code, report });
  }
  const seen = new Set<string>();
  const results: Row[] = [];
  const candidates: { item: Row; key: string }[] = [];
  for (const verdict of ['killed', 'survived', 'uncovered']) {
    const items: unknown = report[verdict];
    assert(Array.isArray(items), 'scanの一覧がありません: ' + verdict);
    for (const item of items) {
      assertObject(item);
      const { key } = item;
      assert(
        mutationItem(item, verdict) &&
          item.unobserved === undefined &&
          nonblank(key) &&
          item.path === module &&
          !seen.has(key),
        '鍵の不一致または重複・未確認',
      );
      seen.add(key);
      if (verdict === 'killed') {
        results.push({ ...item, module, verdict, detected: true });
      } else {
        candidates.push({ item, key });
      }
    }
  }
  return results.concat(
    await Array.fromAsync(candidates, ({ item, key }) => probe(module, item, key, mutation)),
  );
}

async function probe(module: string, item: Row, key: string, mutation: Options['mutation']) {
  const { stdout, code } = await mutation([module, '--key', key]);
  const result: unknown = JSON.parse(stdout);
  assertObject(result);
  const { verdict, unobserved, ...details } = result;
  const detected = verdict === 'killed';
  const observed = detected
    ? code === 0
    : code === 1 && (verdict === 'survived' || verdict === 'uncovered');
  if (!isDeepStrictEqual(details, item) || unobserved !== undefined || !observed) {
    throw new Incomplete('鍵の再確認不能: ' + key, { module, key, code, result });
  }
  return { ...item, module, verdict, detected };
}

async function inspectFaults(root: string, fault: Row | undefined) {
  if (!fault) {
    return { request: null, results: [], detections: [] };
  }
  const { request, results } = await checkFaults(root, fault, undefined, 'review');
  const detections = results.map((result) => {
    assert(
      'after' in result && result.after,
      '追加故障が未確認: ' + ('reason' in result ? result.reason : '結果なし'),
    );
    return result.after.some((row) => row.failed.length > 0);
  });
  return { request, results, detections };
}

function identity({ module, key, path, line, rule, original, replacement }: Row) {
  return JSON.stringify([module, key, path, line, rule, original, replacement]);
}

function compare(before: Row, current: Row[], faults: Awaited<ReturnType<typeof inspectFaults>>) {
  assert(
    Array.isArray(before.keys) &&
      isRecord(before.faults) &&
      Array.isArray(before.faults.detections),
  );
  const previous = new Map(
    before.keys.map((entry: unknown) => {
      assertObject(entry);
      return [identity(entry), entry.detected];
    }),
  );
  assert(
    previous.size === current.length && current.every((row) => previous.has(identity(row))),
    '検査対象の鍵が変わりました',
  );
  const lost = current.filter(
    (row) => previous.get(identity(row)) === true && row.detected === false,
  );
  const gained = current.filter(
    (row) => previous.get(identity(row)) === false && row.detected === true,
  );
  const { detections, request } = before.faults;
  assert(
    isDeepStrictEqual(request, faults.request) && detections.length === faults.detections.length,
    '故障定義または検査条件が変わりました',
  );
  const lostFaults = faults.detections.flatMap((hit, i) =>
    !hit && detections[i] === true ? [i + 1] : [],
  );
  const gainedFaults = faults.detections.flatMap((hit, i) =>
    hit && detections[i] === false ? [i + 1] : [],
  );
  return { lost, gained, lostFaults, gainedFaults };
}

function versions(value: unknown): Row[] {
  assert(
    Array.isArray(value) && value.length > 0 && value.every(isRecord),
    'sessionの記録がありません',
  );
  return value;
}

function loadSession(root: string, options: Options) {
  const { id: session, start, file, snapshot } = options;
  const scripts = packageScripts(root);
  assert(
    readConfig(root).mutation && nonblank(scripts.mutation) && nonblank(scripts['check:feedback']),
    'mutationとcheck:feedbackを接続してください',
  );
  const raw = start ? null : readFileSync(file, 'utf8');
  const stored: unknown =
    raw === null
      ? {
          session,
          modules: options.modules,
          fault: options.fault === undefined ? undefined : readObject(options.fault),
        }
      : JSON.parse(raw);
  assertObject(stored);
  const { modules, fault } = stored;
  assert(
    stored.session === session &&
      isStringArray(modules) &&
      modules.length &&
      new Set(modules).size === modules.length,
    '同じsessionと対象モジュールが必要です',
  );
  assert(
    fault === undefined ||
      (isRecord(fault) && nonblank(fault.module) && modules.includes(fault.module)),
    '対象外の故障定義です',
  );
  const source = inputs(root, modules);
  const history = start ? [] : versions(stored.history);
  const initial = snapshot();
  const index = history.findLastIndex((row) => isDeepStrictEqual(row.snapshot, initial));
  assert(
    start || (isDeepStrictEqual(source, stored.source) && index >= 0),
    'sessionと現在の版が異なります。再調査してください',
  );
  const previous = history[index];
  assert(start || previous, '変更前の検査がありません');
  return { raw, source, modules, fault, history, initial, index, previous };
}

function cancelled(error: unknown) {
  return error instanceof FailureAlreadyReported || /取消: SIG/.test(errorMessage(error));
}

async function collect<T>(missing: Row[], target: string, operation: () => Promise<T>) {
  try {
    return await operation();
  } catch (error) {
    if (cancelled(error)) {
      throw error;
    }
    missing.push({
      target,
      reason: errorMessage(error),
      details: error instanceof Incomplete ? error.details : undefined,
    });
    return undefined;
  }
}

export async function localTests(root: string, manager: PackageManager, options: Options) {
  try {
    return await runSession(root, manager, options, loadSession(root, options));
  } catch (error) {
    process.exitCode = 1;
    return {
      session: options.id,
      complete: false,
      reason: errorMessage(error),
      missing: ['session'],
    };
  }
}

async function runFeedback(root: string, manager: PackageManager, full: boolean) {
  const directory = full ? mkdtempSync(join(tmpdir(), 'rein-local-')) : undefined;
  try {
    const result = await commandRunner('local tests')([manager, 'run', 'check:feedback'], {
      cwd: root,
      env:
        directory === undefined
          ? process.env
          : { ...process.env, REIN_FULL: '1', REIN_VERIFY_RUNTIME_DIR: directory },
      stdout: 'capture',
      allowFailure: true,
    });
    if (directory !== undefined && result.code === 0) {
      const receipts = verificationPath(directory, root, 'affected');
      assert(
        existsSync(receipts) && readdirSync(receipts).length > 0,
        'check:feedbackで全qualityの実行を確認できません',
      );
    }
    return result;
  } finally {
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
}

async function runSession(
  root: string,
  manager: PackageManager,
  options: Options,
  loaded: ReturnType<typeof loadSession>,
) {
  const { id: session, items, file, mutation, snapshot } = options;
  const { raw, source, modules, fault, history, initial, index, previous } = loaded;
  const decisions = ['仕様と期待値の根拠', '関連テストの範囲と追加故障案', '故障時の失敗理由'];
  function expectedTests(edits: Parameters<typeof checkApplied>[0]) {
    if (!edits.length) {
      return initial;
    }
    checkApplied(edits);
    const applied = snapshot();
    const expected = { ...initial };
    for (const edit of edits) {
      assert(edit.after !== null);
      if (initial[edit.path] !== undefined && applied[edit.path] === undefined) {
        const head = gitText(root, ['rev-parse', 'HEAD:./' + edit.path]);
        assert(
          gitText(root, ['hash-object', '--', edit.path]) === head ||
            gitText(root, ['hash-object', '--no-filters', '--', edit.path]) === head,
          '検査前に入力が変わりました',
        );
        delete expected[edit.path];
      } else {
        expected[edit.path] = fingerprint(Buffer.from(edit.after));
      }
    }
    return expected;
  }
  async function check(tests: Record<string, string>) {
    assert(
      isDeepStrictEqual(snapshot(), tests) && isDeepStrictEqual(source, inputs(root, modules)),
      '検査前に入力が変わりました',
    );
    const missing: Row[] = [];
    const keys = (
      await Array.fromAsync(
        modules,
        async (module) =>
          (await collect(missing, module, () => inspectModule(module, mutation))) ?? [],
      )
    ).flat();
    const faults = await collect(missing, 'faults', () => inspectFaults(root, fault));
    const full = Object.keys(tests).length === 0;
    const feedback = options.start ? undefined : await runFeedback(root, manager, full);
    assert(
      isDeepStrictEqual(tests, snapshot()) && isDeepStrictEqual(source, inputs(root, modules)),
      '検査中に入力が変わりました',
    );
    if (missing.length > 0 || !faults) {
      throw new Incomplete('未確認の検査があります', {
        checks: missing,
        keys,
        faults,
        feedback: feedback?.code,
      });
    }
    return { snapshot: tests, keys, faults, feedback: feedback?.code, full: feedback && full };
  }
  function save(rows: Row[]) {
    const data = JSON.stringify({ session, modules, source, fault, history: rows });
    if (raw === null) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
    } else {
      replace(file, raw, data);
    }
  }
  let attempted;
  try {
    return await withEdits(root, 'tests', items, async (edits) => {
      const result = await check(expectedTests(edits));
      attempted = result;
      assert(options.start || result.feedback === 0, 'check:feedbackに失敗しました');
      const paths = edits.map((edit) => edit.path);
      const base = history.slice(0, index + 1);
      const delta = previous && compare(previous, result.keys, result.faults);
      if (delta) {
        assert(!delta.lost.length && !delta.lostFaults.length, '既存の検出を失いました');
        if (items !== undefined) {
          assert(delta.gained.length + delta.gainedFaults.length > 0, '新しい検出がありません');
          checkRestoredPaths(base, paths, result.snapshot, delta);
          assert(
            paths.some((path) => result.snapshot[path] !== undefined),
            '最終差分にない編集です',
          );
        }
      }
      const gains = delta?.gained.map(identity) ?? [];
      if (items === undefined && delta) {
        assert(gains.length + delta.gainedFaults.length === 0, '同じ版で検出結果が変わりました');
      }
      const rechecked: string[] = [];
      const rows =
        items === undefined && previous ? base : [...base, { ...result, paths, gains, rechecked }];
      const evidence = await finalEvidence(root, rows, base, paths, result.snapshot, rechecked);
      assert(
        isDeepStrictEqual(result.snapshot, snapshot()) &&
          isDeepStrictEqual(source, inputs(root, modules)),
        '検出元の確認中に入力が変わりました',
      );
      checkApplied(edits);
      save(rows);
      return {
        session,
        modules,
        decisions,
        complete: items !== undefined,
        result,
        delta,
        evidence,
      };
    });
  } catch (error) {
    process.exitCode = 1;
    const failure = {
      session,
      complete: false,
      reason: errorMessage(error),
      attempted,
      decisions,
      missing: error instanceof Incomplete ? error.details : undefined,
    };
    if (items === undefined || cancelled(error)) {
      return failure;
    }
    try {
      const restored = await check(initial);
      const delta = previous && compare(previous, restored.keys, restored.faults);
      const confirmed =
        restored.feedback === 0 && delta?.lost.length === 0 && delta.lostFaults.length === 0;
      return { ...failure, restored, delta, confirmed };
    } catch (recheck) {
      return {
        ...failure,
        confirmed: false,
        unconfirmed: errorMessage(recheck),
        restored: recheck instanceof Incomplete ? recheck.details : undefined,
      };
    }
  }
}

function evaluate(rows: Row[], snapshot: Record<string, string>) {
  const initial = rows[0]?.snapshot;
  assertStringRecord(initial);
  return evaluateVerifications(
    rows.flatMap((row) => entries(row, initial)),
    (path, version) => snapshot[path] === version,
  );
}

function evidencePaths(paths: string[], snapshot: Row, initial: Row) {
  return paths.filter((path) => snapshot[path] !== undefined && snapshot[path] !== initial[path]);
}

function checkRestoredPaths(
  base: Row[],
  paths: string[],
  snapshot: Record<string, string>,
  delta: ReturnType<typeof compare>,
) {
  const start = base[0]?.snapshot;
  assertStringRecord(start);
  const remaining = evidencePaths(paths, snapshot, start);
  if (remaining.length === paths.length) {
    return;
  }
  const missed = new Set<string>();
  const faults = new Set<number>();
  for (const { snapshot: before, keys, faults: prior } of base) {
    assertStringRecord(before);
    const files = Object.keys({ ...before, ...snapshot });
    if (!files.every((path) => remaining.includes(path) || before[path] === snapshot[path])) {
      continue;
    }
    assert(Array.isArray(keys) && isRecord(prior) && Array.isArray(prior.detections));
    for (const key of keys) {
      assertObject(key);
      if (key.detected === false) {
        missed.add(identity(key));
      }
    }
    prior.detections.forEach((hit, i) => {
      if (hit === false) {
        faults.add(i + 1);
      }
    });
  }
  assert(
    delta.gained.every((key) => missed.has(identity(key))) &&
      delta.gainedFaults.every((id) => faults.has(id)),
    '最終差分に検出の根拠がありません',
  );
}

async function finalEvidence(
  root: string,
  rows: Row[],
  base: Row[],
  paths: string[],
  snapshot: Record<string, string>,
  rechecked: string[],
) {
  const improved = new Set(
    rows.flatMap((row) => {
      assert(isStringArray(row.gains));
      return row.gains;
    }),
  );
  const message = '最終差分に検出の根拠がありません';
  const previous = base.at(-1)?.snapshot;
  if (paths.length > 0 && previous !== undefined) {
    assertStringRecord(previous);
    const prior = evaluate(base, previous);
    const targets = prior.filter((row) =>
      row.files.some((file) => paths.includes(file) && snapshot[file] !== row.missed?.[file]),
    );
    if (targets.length > 0) {
      assert(paths.length === 1, message);
      await recheckSources(root, targets, rechecked);
    }
  }
  const checked = evaluate(rows, snapshot);
  assert(
    checked.every((row) => row.valid) &&
      checked.filter((row) => row.files.length > 0).length === improved.size,
    message,
  );
  return checked;
}

async function recheckSources(
  root: string,
  targets: ReturnType<typeof evaluate>,
  rechecked: string[],
) {
  const message = '最終差分に検出の根拠がありません';
  const { mutation } = await import('./mutator.ts');
  await Array.fromAsync(targets, async ({ module, key, files }) => {
    const [path] = files;
    assert(nonblank(path) && files.length === 1, message);

    const report = await mutation(
      root,
      commandRunner('local tests'),
      { module, key, withAssurance: false },
      path,
    );
    assert(
      'verdict' in report && report.verdict === 'killed' && report.unobserved === undefined,
      message,
    );
    rechecked.push(JSON.stringify([module, key]));
  });
}

function entries(row: Row, initial: Record<string, string>) {
  const { keys, paths, snapshot, gains, rechecked = [] } = row;
  assert(
    isStringArray(gains) &&
      Array.isArray(keys) &&
      isStringArray(paths) &&
      isRecord(snapshot) &&
      isStringArray(rechecked),
  );
  const remaining = evidencePaths(paths, snapshot, initial);
  return keys
    .map((key: unknown) => {
      assertObject(key);
      const edited =
        gains.includes(identity(key)) || rechecked.includes(JSON.stringify([key.module, key.key]));
      return Object.assign({}, key, { snapshot, paths: remaining, edited });
    })
    .sort((a, b) => Number(b.edited) - Number(a.edited));
}
