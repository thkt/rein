import assert from 'node:assert/strict';
import {
  existsSync,
  readdirSync,
  mkdtempSync,
  rmSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { verificationPath } from './installed.ts';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { commandRunner } from './command.ts';
import { readConfig } from './config.ts';
import { controls, testSnapshot, workingSnapshot } from './local-controls.ts';
import { gitText } from './git.ts';
import { checkApplied, replace, withEdits } from './improve-files.ts';
import { packageScripts } from './inspect.ts';
import type { PackageManager } from './installed.ts';
import { fingerprint } from './verification-versions.ts';
import {
  assertObject,
  errorMessage,
  isRecord,
  isStringArray,
  nonblank,
  readObject,
  sha256,
} from './values.ts';
import {
  compare,
  checkTargets,
  readSources,
  hits,
  retainedEvidence,
  gains,
  retainFaults,
  attribute,
} from './local-evidence.ts';
import {
  type RunMutation,
  type Row,
  Incomplete,
  inspectScope,
  cancelled,
} from './local-inspection.ts';

type Options = {
  id: string;
  start: boolean;
  modules: string[];
  file: string;
  fault?: string;
  items?: string;
  mutation: RunMutation;
};

function inputs(root: string, modules: string[]) {
  const head = gitText(root, ['rev-parse', 'HEAD']);
  const { working, tests } = workingSnapshot(root);
  const source = {
    head,
    sources: [...modules, 'package.json', '.rein/config.json'].map((path) =>
      sha256(readFileSync(join(root, path))),
    ),
    working,
  };
  return { source, tests };
}

function versions(value: unknown): Row[] {
  assert(
    Array.isArray(value) && value.length > 0 && value.every(isRecord),
    'sessionの記録がありません',
  );
  return value;
}

function loadSession(root: string, options: Options) {
  const { id: session, start, file } = options;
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
  const { source, tests: initial } = inputs(root, modules);
  const history = start ? [] : versions(stored.history);
  assert(
    start || history.length === 1 || stored.headSuite === true,
    'HEAD 全体を検査していない旧形式のsessionです。再調査してください',
  );
  const index = history.findLastIndex((row) => isDeepStrictEqual(row.snapshot, initial));
  assert(
    start || (isDeepStrictEqual(source, stored.source) && index >= 0),
    'sessionと現在の版が異なります。再調査してください',
  );
  const previous = history[index];
  assert(start || previous, '変更前の検査がありません');
  return { raw, source, modules, fault, history, initial, index, previous };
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
  const { id: session, items, file, mutation } = options;
  const { raw, source, modules, fault, history, initial, index, previous } = loaded;
  const decisions = ['仕様と期待値の根拠', '関連テストの範囲と追加故障案', '故障時の失敗理由'];
  function expectedTests(edits: Parameters<typeof checkApplied>[0]) {
    if (!edits.length) {
      return initial;
    }
    checkApplied(edits);
    let applied: Record<string, string> | undefined;
    const expected = { ...initial };
    for (const edit of edits) {
      assert(edit.after !== null);
      if (
        initial[edit.path] !== undefined &&
        (applied ??= testSnapshot(root))[edit.path] === undefined
      ) {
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
    if (items !== undefined) {
      assert(
        isDeepStrictEqual({ source, tests }, inputs(root, modules)),
        '検査前に入力が変わりました',
      );
    }
    const missing: Row[] = [];
    const { keys, faults } = await inspectScope(modules, root, fault, mutation, missing);
    const full = Object.keys(tests).length === 0;
    const feedback = options.start ? undefined : await runFeedback(root, manager, full);
    assert(
      isDeepStrictEqual({ source, tests }, inputs(root, modules)),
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
          const before = inputs(cwd, modules);
          const remaining = registered.filter((path) => !missing.includes(path));
          const plan = fault && remaining.length ? { ...fault, test: remaining } : undefined;
          const { keys, faults } = await inspectScope(modules, cwd, plan, (args) =>
            mutation(args, cwd, env),
          );
          assert(faults);
          assert(isDeepStrictEqual(before, inputs(cwd, modules)), '対照の入力が変わりました');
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
      const { evidence, faultEvidence } = retainedEvidence(rows, result, sources);
      assert(
        isDeepStrictEqual({ source, tests: result.snapshot }, inputs(root, modules)),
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
