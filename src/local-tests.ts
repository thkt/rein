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
import { controls, workingPaths } from './local-controls.ts';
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
  mutation: (
    args: string[],
    cwd?: string,
    env?: NodeJS.ProcessEnv,
  ) => Promise<{ stdout: string; code: number | null }>;
  snapshot: (cwd?: string) => Record<string, string>;
};
type Row = Record<string, unknown>;

function workingInputs(root: string) {
  const { testGlobs } = readConfig(root);
  const changes = [];
  for (const path of workingPaths(root)) {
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

export function mutationItem(
  item: unknown,
  name: string,
): item is Row & { key: string; path: string; rule: string } {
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
  assert(
    scan.stdout.trim(),
    module +
      ' の変異検査が結果を返しませんでした（終了 ' +
      scan.code +
      '）。通常版のテストと実装の整合性を確認してください',
  );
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
      assert(
        mutationItem(item, verdict) &&
          item.unobserved === undefined &&
          item.path === module &&
          !seen.has(item.key),
        '鍵の不一致または重複・未確認',
      );
      const { key } = item;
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

function checkTargets(
  before: Row,
  current: Row[],
  faults?: Awaited<ReturnType<typeof inspectFaults>>,
) {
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
  const { detections, request } = before.faults;
  assert(
    !faults ||
      (isDeepStrictEqual(request, faults.request) &&
        detections.length === faults.detections.length),
    '故障定義または検査条件が変わりました',
  );
  return { previous, detections };
}

function compare(before: Row, current: Row[], faults: Awaited<ReturnType<typeof inspectFaults>>) {
  const { previous, detections } = checkTargets(before, current, faults);
  const lost: Row[] = [];
  const gained: Row[] = [];
  for (const row of current) {
    const hit = previous.get(identity(row));
    if (hit === true && row.detected === false) {
      lost.push(row);
    }
    if (hit === false && row.detected === true) {
      gained.push(row);
    }
  }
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
  assert(
    start || history.length === 1 || stored.headSuite === true,
    'HEAD 全体を検査していない旧形式のsessionです。再調査してください',
  );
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

async function collect<T>(missing: Row[] | undefined, target: string, operation: () => Promise<T>) {
  try {
    return await operation();
  } catch (error) {
    if (!missing || cancelled(error)) {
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
  async function inspectScope(
    cwd: string,
    plan: Row | undefined,
    run: Options['mutation'],
    missing?: Row[],
  ) {
    const keys = (
      await Array.fromAsync(
        modules,
        async (module) => (await collect(missing, module, () => inspectModule(module, run))) ?? [],
      )
    ).flat();
    const faults = await collect(missing, 'faults', () => inspectFaults(cwd, plan));
    return { keys, faults };
  }
  async function check(tests: Record<string, string>) {
    assert(
      isDeepStrictEqual(snapshot(), tests) && isDeepStrictEqual(source, inputs(root, modules)),
      '検査前に入力が変わりました',
    );
    const missing: Row[] = [];
    const { keys, faults } = await inspectScope(root, fault, mutation, missing);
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
    const data = JSON.stringify({
      session,
      modules,
      source,
      fault,
      history: rows,
      headSuite: true,
    });
    if (raw === null) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
    } else {
      replace(file, raw, data);
    }
  }
  let attempted;
  let comparison:
    | { incremental: string[]; net: string[]; restored: string[]; novel: string[] }
    | undefined;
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
        if (items === undefined) {
          assert(
            !delta.gained.length && !delta.gainedFaults.length,
            '同じ版で検出結果が変わりました',
          );
        } else {
          assert(delta.gained.length + delta.gainedFaults.length > 0, '新しい検出がありません');
        }
      }
      const sources = readSources(previous);
      if (delta && edits.length) {
        const registered = [fault?.test].flat().filter(nonblank);
        const inspect = async (cwd: string, env: NodeJS.ProcessEnv, missing: string[]) => {
          const tests = snapshot(cwd);
          const controlSource = inputs(cwd, modules);
          const remaining = registered.filter((path) => !missing.includes(path));
          const plan = fault && remaining.length ? { ...fault, test: remaining } : undefined;
          const { keys, faults } = await inspectScope(cwd, plan, (args) =>
            mutation(args, cwd, env),
          );
          assert(faults);
          assert(
            isDeepStrictEqual(tests, snapshot(cwd)) &&
              isDeepStrictEqual(controlSource, inputs(cwd, modules)),
            '対照の入力が変わりました',
          );
          checkTargets(result, keys, missing.length ? undefined : faults);
          return hits({ keys, faults });
        };
        const { head, resolve } = controls(
          root,
          edits,
          result.snapshot,
          base.map((row) => ({ snapshot: row.snapshot, hits: hits(row) })),
          initial,
          registered,
          inspect,
        );
        const first = base[0];
        assert(first);
        const incremental = gains(delta);
        const net =
          first === previous ? incremental : gains(compare(first, result.keys, result.faults));
        const baseline = await head().catch((error: unknown) => {
          if (cancelled(error)) {
            throw error;
          }
          throw new Incomplete(
            'HEAD のテスト全体と現実装を比較できません（' +
              incremental.join(', ') +
              '）: ' +
              errorMessage(error),
            { modules, paths, ids: incremental },
          );
        });
        const novel = net.filter((id) => !baseline.has(id));
        comparison = {
          incremental,
          net,
          restored: net.filter((id) => baseline.has(id)),
          novel,
        };
        const checked = retainFaults(result.faults, resolve);
        await attribute(
          root,
          base,
          paths,
          result.snapshot,
          delta,
          sources,
          checked,
          incremental.filter((id) => novel.includes(id)),
        );
      }
      const rows = items === undefined && previous ? base : [...base, { ...result, sources }];
      const evidence = evaluate(rows, result.snapshot);
      assert(
        evidence.every((row) => row.valid),
        message,
      );
      const faultEvidence = result.faults.detections.flatMap((_, i) => {
        const files = sources[faultId(i + 1)];
        if (!files) {
          return [];
        }
        assert(
          files.every((path) => result.snapshot[path] !== undefined),
          message,
        );
        return [{ id: i + 1, files, valid: true }];
      });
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
        comparison,
        delta,
        evidence,
        faultEvidence,
      };
    });
  } catch (error) {
    process.exitCode = 1;
    const failure = {
      session,
      complete: false,
      reason: errorMessage(error),
      attempted,
      comparison,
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

type Sources = Record<string, string[]>;
const faultId = (id: number) => 'fault:' + id;
const message = '最終差分に検出の根拠がありません';

function readSources(row: Row | undefined): Sources {
  if (!row) {
    return {};
  }
  const { sources } = row;
  assert(isRecord(sources), '旧形式のsessionです。再調査してください');
  const result: Sources = {};
  for (const [id, files] of Object.entries(sources)) {
    assert(isStringArray(files) && files.length);
    result[id] = files;
  }
  return result;
}

function sourceId({ module, key }: Row) {
  return JSON.stringify([module, key]);
}

function hits({ keys, faults }: Row) {
  assert(Array.isArray(keys) && isRecord(faults) && Array.isArray(faults.detections));
  const detected = new Set<string>();
  for (const key of keys) {
    assertObject(key);
    if (key.detected === true) {
      detected.add(sourceId(key));
    }
  }
  faults.detections.forEach((hit, i) => {
    if (hit === true) {
      detected.add(faultId(i + 1));
    }
  });
  return detected;
}

function evaluate(rows: Row[], snapshot: Record<string, string>) {
  return evaluateVerifications(
    rows.flatMap((row) => {
      assert(Array.isArray(row.keys));
      const sources = readSources(row);
      return row.keys.map((key: unknown) => {
        assertObject(key);
        const paths = sources[sourceId(key)] ?? [];
        return {
          ...key,
          snapshot: row.snapshot,
          paths,
          edited: key.detected === true && row !== rows[0],
        };
      });
    }),
    (path, version) => snapshot[path] === version,
  );
}

type Resolve = ReturnType<typeof controls>['resolve'];
function gains(delta: ReturnType<typeof compare>) {
  return [...delta.gained.map(sourceId), ...delta.gainedFaults.map(faultId)];
}
function retainFaults(
  faults: Awaited<ReturnType<typeof inspectFaults>>,
  resolve: Resolve,
): Resolve {
  return async (id, candidates, oldSources) => {
    const [path] = candidates;
    if (
      !id.startsWith('fault:') ||
      candidates.length !== 1 ||
      oldSources?.length !== 1 ||
      oldSources[0] !== path
    ) {
      return resolve(id, candidates, oldSources);
    }
    const index = faults.results.findIndex((_, i) => faultId(i + 1) === id);
    const result = faults.results[index];
    const fault =
      result && 'after' in result ? result.after?.find((row) => row.file === path) : undefined;
    return (fault?.failed.length ?? 0) > 0 ? candidates : resolve(id, candidates, oldSources);
  };
}

async function attribute(
  root: string,
  base: Row[],
  paths: string[],
  snapshot: Record<string, string>,
  delta: ReturnType<typeof compare>,
  sources: Sources,
  resolve: Resolve,
  gained: string[],
) {
  const start = base[0]?.snapshot;
  const previous = base.at(-1)?.snapshot;
  assertStringRecord(start);
  assertStringRecord(previous);
  const candidates = paths
    .filter((path) => snapshot[path] !== undefined && snapshot[path] !== start[path])
    .sort();
  assert(candidates.length, message);
  const prior = evaluate(base, previous);
  await Array.fromAsync(Object.entries(sources), async ([id, files]) => {
    if (!files.some((file) => paths.includes(file))) {
      return;
    }
    const target = prior.find((row) => sourceId(row) === id);
    if (
      target &&
      files.length === 1 &&
      files.some(
        (file) =>
          paths.includes(file) &&
          candidates.includes(file) &&
          snapshot[file] !== target.missed?.[file],
      )
    ) {
      assert(paths.length === 1, message);
      await recheckSource(root, target);
    } else {
      const retained = files.filter((file) => !paths.includes(file));
      const moved = await resolve(id, [...retained, ...candidates].sort(), files);
      assert(
        moved.length,
        message +
          '（' +
          id +
          '、移動先の対照で寄与を確認できません: ' +
          candidates.join(', ') +
          '）',
      );
      sources[id] = moved;
    }
  });
  await Array.fromAsync(gained, async (id) => {
    const files = await resolve(id, candidates);
    if (files.length) {
      sources[id] = files;
    }
  });
  assert(
    gained.some((id) => sources[id]),
    message,
  );
  delta.gained = delta.gained.filter((key) => sources[sourceId(key)]);
  delta.gainedFaults = delta.gainedFaults.filter((id) => sources[faultId(id)]);
}

async function recheckSource(
  root: string,
  { module, key, files }: ReturnType<typeof evaluate>[number],
) {
  const { mutation } = await import('./mutator.ts');
  const [path] = files;
  assert(nonblank(path), message);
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
}
