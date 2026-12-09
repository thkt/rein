import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { repoPath } from './config.ts';
import { recorderPath } from './installed.ts';
import { runSelection, selectQuality, type QualityRunInput } from './selection.ts';
import { changesSince, untrackedOutsideRoot } from './git.ts';
import { openRecords, type FileUpdate } from './records.ts';
import { readBunReport, type BunFileResult } from './bun-report.ts';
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
      return false;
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
      return false;
    }
    const update = (file: string): FileUpdate => {
      const modules = recorded.get(file);
      if (modules === undefined) {
        return 'keepPrevious';
      }
      const result = results.get(file);
      if (!result || result.failed) {
        const inputs = previous.get(file)?.union(modules);
        if (inputs === undefined && !result?.failed) {
          return 'dropRecord';
        }
        return { inputs: inputs ?? modules, failed: true };
      }
      return result.passed > 0 && (allowSkipped || result.skipped === 0)
        ? { inputs: modules, failed: false }
        : 'dropRecord';
    };
    candidates.forEach((file) => states.set(file, update(file)));
    return true;
  }
  return { states, apply };
}

async function changedAfterRun(root: string, mergeBaseCommit: string) {
  try {
    const [{ changedInRoot, changedOutsideRoot }, untracked] = await Promise.all([
      changesSince(root, mergeBaseCommit),
      untrackedOutsideRoot(root),
    ]);
    return [...changedInRoot, ...changedOutsideRoot, ...untracked];
  } catch {
    return undefined;
  }
}

export function selectBunQuality(
  ctx: QualityRunInput,
  previous: Map<string, Set<string>>,
  { fullRunReason, failing = new Set() }: { fullRunReason?: string; failing?: Set<string> } = {},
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
      return {
        kind: 'queried',
        reached,
        alwaysSelected: unrecorded,
        unrecorded,
        reachingOnlyAssurance: new Set(),
      };
    },
  });
}

export async function runBunTests(ctx: QualityRunInput, retry?: string[]) {
  const { root, quality, config, run } = ctx;
  const { mergeBaseCommit } = ctx.changes;
  const records = openRecords(
    root,
    {
      ...ctx.changes,
      otherChangedOutsideRoot: [
        ...ctx.changes.otherChangedOutsideRoot,
        ...(await untrackedOutsideRoot(root)),
      ],
    },
    quality,
  );
  const { previous, failing, stale, fullRunReason } = records;
  const selected = retry
    ? await selectQuality(ctx, {
        fullRunReason: undefined,
        failing: new Set(retry),
        reach: async () => ({ kind: 'skipped' }),
      })
    : await selectBunQuality(ctx, previous, { fullRunReason, failing });
  return runSelection(selected, async (ready) => {
    if (!retry && ready.kind === 'some' && stale > 0) {
      console.log(`依存記録が古いため、${stale}件のqualityを記録なしとして選びます`);
    }
    const recorderFile = join(root, recorderPath);
    const recorder: unknown = await import(pathToFileURL(recorderFile).href);
    recorderModule(recorder);
    const dir = await mkdtemp(join(tmpdir(), 'rein-'));
    const { states, apply } = batchRecorder({ root, config }, previous);
    let settled = false;
    const runBatch = async (files: string[], index: 0 | 1) => {
      const partial = index === 0 && ready.kind === 'some' && mergeBaseCommit !== undefined;
      for (const file of files) {
        states.set(file, 'dropRecord');
      }
      const batchDir = join(dir, String(index));
      const report = join(batchDir, 'results.xml');
      const recordDir = join(batchDir, 'records');
      await mkdir(recordDir, { recursive: true });
      const argv = [
        process.versions.bun ? process.execPath : 'bun',
        ...config.bunArgs,
        'test',
        ...files.map((file) => `./${file}`),
        ...config.testArgs,
        `--parallel=${config.bunWorkers}`,
        '--reporter=junit',
        '--reporter-outfile',
        report,
        ...(partial ? [`--changed=${mergeBaseCommit}`] : []),
      ];
      const outcome = await run(argv, {
        env: recorder.recorderEnv(process.env, recordDir, recorderFile, records.top),
        allowFailure: true,
      });
      const { code, signal } = outcome;
      if (signal !== null) {
        assert.fail(`検査失敗または取消: ${signal}`);
      }
      const recorded = new Map(
        [...(await recorder.readRecords(recordDir))].map(([owner, inputs]) => [
          repoPath(root, owner),
          records.inputsOf(inputs),
        ]),
      );
      const usable = await apply(report, files, partial, recorded, outcome);
      if (code !== 0) {
        settled = usable;
        assert.fail(`検査失敗または取消: ${code}`);
      }
    };
    try {
      await runBatch(retry ?? quality, retry ? 1 : 0);
      if (!retry && ready.kind === 'some') {
        const remaining = ready.files.filter((file) => states.get(file) === 'keepPrevious');
        if (remaining.length > 0) {
          await runBatch(remaining, 1);
        }
      }
      const executed = [...states.values()].filter((update) => update !== 'keepPrevious');
      console.log(`quality選択: ${executed.length}件（Bunの実行結果と補完依存の和集合）`);
      assert(executed.length > 0, '候補0件: 関連テストがありません');
      const allSkipped = executed.every((update) => update === 'dropRecord');
      assert(!allSkipped, '未実行: 選択したテストがすべてskipされています');
      settled = true;
    } finally {
      try {
        if (!retry || settled) {
          records.save(states, await changedAfterRun(root, mergeBaseCommit), settled);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });
}
