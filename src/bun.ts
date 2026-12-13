import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { matchesAny, repoPath } from './config.ts';
import { withTemporaryDirectory } from './mutation-copy.ts';
import { recorderPath } from './installed.ts';
import {
  type Change,
  shownPath,
  runSelection,
  selectQuality,
  type QualityRunInput,
} from './selection.ts';
import { changesSince, untrackedOutsideRoot } from './git.ts';
import { openRecords, type FileUpdate } from './records.ts';
import { durationMs, readBunReport, type BunFileResult } from './bun-report.ts';
import { assertObject } from './values.ts';
import type * as Recorder from './record-modules.ts';

function recorderModule(value: unknown): asserts value is typeof Recorder {
  assertObject(value);
  assert(
    typeof value.recorderEnv === 'function' && typeof value.readRecords === 'function',
    '記録器を読み込めません',
  );
}

function batchRecorder(
  { root, config }: Pick<QualityRunInput, 'root' | 'config'>,
  previous: Map<string, Set<string>>,
) {
  const states = new Map<string, FileUpdate>();
  async function apply(
    path: string,
    files: string[],
    partial: boolean,
    recorded: Map<string, Set<string>>,
    { code, stderr }: Awaited<ReturnType<QualityRunInput['run']>>,
  ) {
    const candidates = new Set(files);
    const { allowSkipped } = config;
    const read = async (strict?: boolean) =>
      readBunReport(await readFile(path, 'utf8'), root, candidates, strict);
    const bunFoundNoAffectedTests =
      code === 0 &&
      partial &&
      !existsSync(path) &&
      recorded.size === 0 &&
      /^--changed: (?:\d+ changed files?, but no test files are affected|no changed files, nothing to run)\r?$/m.test(
        stripVTControlCharacters(stderr),
      );
    const results = bunFoundNoAffectedTests
      ? new Map<string, BunFileResult>()
      : await (code === 0 ? read(allowSkipped) : read().catch(() => undefined));
    if (results === undefined) {
      return undefined;
    }
    const loaded = [...results.keys()].every((file) => recorded.has(file));
    const complete = partial || results.size === candidates.size;
    if (code === 0) {
      assert(
        loaded && recorded.size === results.size,
        '読み込んだテストとJUnitのファイル集合が一致しません',
      );
      assert(complete, '指定したテストの結果が欠落しています');
    } else if (!loaded || !complete || ![...results.values()].some((result) => result.failed)) {
      return undefined;
    }
    const update = (file: string): FileUpdate => {
      const modules = recorded.get(file);
      if (modules === undefined) {
        return 'keepPrevious';
      }
      const result = results.get(file);
      if (!result || result.failed) {
        const inputs = previous.get(file)?.union(modules);
        if (inputs === undefined && result?.failed !== true) {
          return 'dropRecord';
        }
        return { inputs: inputs ?? modules, failed: true };
      }
      return result.passed > 0 && (allowSkipped || result.skipped === 0)
        ? { inputs: modules, failed: false }
        : 'dropRecord';
    };
    candidates.forEach((file) => states.set(file, update(file)));
    return results;
  }
  return { states, apply };
}

async function changedAfterRun(
  root: string,
  { mergeBaseCommit, gitRootPath }: QualityRunInput['changes'],
) {
  try {
    const [{ changedInRoot, changedOutsideRoot }, untracked] = await Promise.all([
      changesSince(root, mergeBaseCommit),
      untrackedOutsideRoot(root, gitRootPath),
    ]);
    return [...changedInRoot, ...changedOutsideRoot, ...untracked];
  } catch {
    return undefined;
  }
}

function elapsed(ms: number | undefined) {
  if (ms === undefined) {
    return '時間不明';
  }
  return ms < 1 ? '1 ms未満' : `${Math.round(ms)} ms`;
}

function configuredReason({ path, rules }: Change, file: string) {
  const inputs = rules.filter((rule) => rule.tests.includes(file)).flatMap((rule) => rule.inputs);
  const matched = [...new Set(inputs.filter((input) => matchesAny(path, [input])))];
  const patterns =
    matched.length === 1 && matched[0] === path ? '' : `（${matched.map(shownPath).join(', ')}）`;
  return `設定 ${shownPath(path)}${patterns}`;
}

function selectionReasons(stale: Set<string>, failing: Set<string>) {
  const rows: { label: string; ms: number | undefined }[] = [];
  const reasons = new Map<string, Set<string>>();
  function add(file: string, reason: string) {
    const entries = reasons.get(file) ?? new Set<string>();
    entries.add(reason);
    reasons.set(file, entries);
  }
  return {
    inputs(changes: Change[], reached: Map<string, string[]>, unrecorded: string[]) {
      for (const change of changes) {
        const { path, targets } = change;
        for (const file of targets) {
          add(file, file === path ? 'テスト自身の変更' : configuredReason(change, file));
        }
        for (const file of reached.get(path) ?? []) {
          if (file === path) {
            continue;
          }
          add(file, `依存記録 ${shownPath(path)}`);
        }
      }
      for (const file of unrecorded) {
        add(file, stale.has(file) ? '依存記録が古い' : '依存記録なし');
      }
    },
    collect(
      files: string[],
      results: Map<string, BunFileResult> | undefined,
      partial: boolean,
      full: boolean,
    ) {
      if (partial && !results) {
        console.error('Bun --changed の実行結果を確認できません。選択理由の表示を省略します');
        return;
      }
      for (const file of results?.keys() ?? files) {
        const parts = partial ? ['Bun --changed'] : [];
        if (failing.has(file)) {
          parts.push('前回失敗');
        }
        parts.push(...(reasons.get(file) ?? []));
        const label = full
          ? `全件実行: ${shownPath(file)}`
          : `選択理由: ${shownPath(file)} ← ${parts.join('; ')}`;
        const result = results?.get(file);
        const ms = durationMs(result?.time);
        const line = result?.slowestLine();
        const detail = line
          ? ` 最長: ${line.number}行目の${line.count}件で${elapsed(line.ms)}`
          : '';
        rows.push({ label: `${label}（${elapsed(ms)}）${detail}`, ms });
      }
    },
    show() {
      for (const { label } of rows.sort((a, b) => (b.ms ?? -1) - (a.ms ?? -1))) {
        console.log(label);
      }
    },
  };
}

export function selectBunQuality(
  ctx: QualityRunInput,
  previous: Map<string, Set<string>>,
  { fullRunReason, failing = new Set() }: { fullRunReason?: string; failing?: Set<string> } = {},
  reasons?: ReturnType<typeof selectionReasons>,
) {
  return selectQuality(ctx, {
    fullRunReason,
    failing,
    async reach(changes) {
      const directlyMapped = new Set(changes.flatMap(({ targets }) => targets));
      const reached = new Map(changes.map(({ path }) => [path, new Array<string>()]));
      for (const file of ctx.quality) {
        for (const path of previous.get(file)?.intersection(reached) ?? []) {
          reached.get(path)?.push(file);
        }
      }
      const unrecorded = ctx.quality.filter(
        (file) => !previous.has(file) && !directlyMapped.has(file),
      );
      reasons?.inputs(changes, reached, unrecorded);
      return { reached, unrecorded };
    },
  });
}

async function auditOutside(
  quality: string[],
  states: Map<string, FileUpdate>,
  runBatch: (files: string[], batch: 'audit') => Promise<void>,
) {
  const outside = quality.filter(
    (file) => !states.has(file) || states.get(file) === 'keepPrevious',
  );
  console.log(
    `通常選択: ${quality.length - outside.length}ファイル、選択外: ${outside.length}ファイル`,
  );
  if (!outside.length) {
    return;
  }
  await runBatch(outside, 'audit');
  for (const file of outside) {
    const state = states.get(file);
    if (typeof state === 'object' && state.failed) {
      console.error(`選択外で失敗: ${file}`);
    }
  }
}

export async function runBunTests(
  ctx: QualityRunInput,
  retry?: string[],
  { audit = false, explain = false } = {},
) {
  const { root, quality, config, run } = ctx;
  const { mergeBaseCommit } = ctx.changes;
  const records = openRecords(
    root,
    {
      ...ctx.changes,
      otherChangedOutsideRoot: [
        ...ctx.changes.otherChangedOutsideRoot,
        ...(await untrackedOutsideRoot(root, ctx.changes.gitRootPath)),
      ],
    },
    quality,
  );
  const { previous, stale, fullRunReason } = records;
  const failing = retry ? new Set(retry) : records.failing;
  const reasons = explain ? selectionReasons(stale, failing) : undefined;
  const selected = retry
    ? await selectQuality(ctx, { failing, reach: async () => undefined })
    : await selectBunQuality(ctx, previous, { fullRunReason, failing }, reasons);
  const plan =
    audit && selected.kind === 'exempt'
      ? { ...selected, kind: 'some' as const, files: [], ignoredButUsed: [] }
      : selected;
  return runSelection(plan, async (ready) => {
    if (!retry && ready.kind === 'some' && stale.size > 0) {
      console.log(`依存記録が古いため、${stale.size}件のqualityを記録なしとして選びます`);
    }
    const recorderFile = join(root, recorderPath);
    const recorder: unknown = await import(pathToFileURL(recorderFile).href);
    recorderModule(recorder);
    const dir = await mkdtemp(join(await realpath(tmpdir()), 'rein-'));
    const { states, apply } = batchRecorder({ root, config }, previous);
    let settled = false;
    let failed = false;
    const runBatch = async (files: string[], batch: 'changed' | 'selected' | 'audit') => {
      const partial = batch === 'changed';
      for (const file of files) {
        states.set(file, 'dropRecord');
      }
      const batchDir = join(dir, batch);
      const report = join(batchDir, 'results.xml');
      const recordDir = join(batchDir, 'records');
      const temporary = join(batchDir, 'tmp');
      await mkdir(recordDir, { recursive: true });
      await mkdir(temporary);
      const command = [process.versions.bun ? process.execPath : 'bun', ...config.bunArgs, 'test'];
      const options = [
        ...config.testArgs,
        `--parallel=${config.bunWorkers}`,
        '--reporter=junit',
        '--reporter-outfile',
        report,
        ...(partial ? [`--changed=${mergeBaseCommit}`] : []),
      ];
      const argv = [...command, ...files.map((file) => `./${file}`), ...options];
      const outcome = await run(argv, {
        displayedArgv: partial ? [...command, `（候補${files.length}件）`, ...options] : argv,
        env: withTemporaryDirectory(
          recorder.recorderEnv(process.env, recordDir, recorderFile, records.top),
          temporary,
        ),
        allowFailure: true,
      });
      const { code, signal } = outcome;
      if (signal !== null) {
        assert.fail(`検査失敗または取消: ${signal}`);
      }
      const recorded = new Map<string, Set<string>>();
      for (const [owner, inputs] of await recorder.readRecords(recordDir, temporary)) {
        const file = repoPath(root, owner);
        recorded.set(file, records.inputsOf(file, inputs));
      }
      const results = await apply(report, files, partial, recorded, outcome);
      const usable = results !== undefined;
      if (batch !== 'audit') {
        reasons?.collect(files, results, partial, ready.kind === 'all');
      }
      if (code !== 0 && (!audit || !usable)) {
        settled = usable;
        assert.fail(`検査失敗または取消: ${code}`);
      }
      failed ||= code !== 0;
    };
    try {
      const partial = !retry && ready.files.length > 0 && ready.files.length < quality.length;
      if (partial) {
        await runBatch(quality, 'changed');
        const remaining = ready.files.filter((file) => states.get(file) === 'keepPrevious');
        if (remaining.length > 0) {
          await runBatch(remaining, 'selected');
        }
      } else if (ready.files.length > 0) {
        await runBatch(retry ?? quality, 'selected');
      }
      const executed = [...states.values()].filter((update) => update !== 'keepPrevious');
      if (audit) {
        await auditOutside(quality, states, runBatch);
        assert(!failed, '--audit でテストが失敗しました');
      } else {
        console.log(`quality選択: ${executed.length}件（Bunの実行結果と補完依存の和集合）`);
      }
      assert(states.size > 0, '候補0件: 関連テストがありません');
      const allSkipped = (executed.length ? executed : [...states.values()]).every(
        (update) => update === 'dropRecord',
      );
      assert(!allSkipped, '未実行: 選択したテストがすべてskipされています');
      settled = true;
    } finally {
      try {
        if (!audit && (!retry || settled)) {
          records.save(states, await changedAfterRun(root, ctx.changes), settled);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
        reasons?.show();
      }
    }
  });
}
