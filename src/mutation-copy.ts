import { mutationResult, controlResult } from './mutation-judgment.ts';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { failedBunFiles } from './bun-report.ts';
import type { Run } from './command.ts';
import type { FeedbackConfig } from './config.ts';
import { recordsDirectory } from './records.ts';
import { errorMessage, optionalObject, optionValues, tryRead } from './values.ts';
import { failedVitestFiles } from './vitest-report.ts';
import { vitestPackage } from './vitest-package.ts';
import { excludeArgs } from './vitest.ts';
import { type Copy, Unobserved, projectCopies } from './mutation-worktree.ts';

type CopyJudgment = 'killed' | 'unchanged' | { unobserved: string };

type CopyRequest = {
  root: string;
  config: FeedbackConfig;
  run: Run;
  tests: string[];
  path: string;
  source: string;
  mutated: string;
};

type CopyRunner = {
  report: { label: string; file: string };
  baselineCommand: string[];
  command: (copy: Copy, files: string[]) => string[];
  failedFiles: (text: string, root: string) => string[];
};

export const bunDefaultTimeoutMs = 5000;
const vitestDefaultTimeoutMs = { test: 5000, hook: 10000 };
const mutatorTestVariables = new Set([
  'MUTATOR_ACTIVE',
  'MUTATOR_BUN_MANIFEST',
  'MUTATOR_BUN_OUT',
  'MUTATOR_HIT_LIMIT',
  'MUTATOR_WATCH_PARENT',
]);
const cancellationSignals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
const limitFactor = 3;

function signalsArrivedDuringSyncWorkDelivered() {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

export function mutationEnvironment() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !mutatorTestVariables.has(name)),
  );
}

function vitestTimeoutMs(testArgs: string[]) {
  const lastGiven = (names: string[], fallback: number) => {
    const value = [...optionValues(testArgs, ...names)].at(-1)?.value;
    const parsed = Number(value ?? fallback);
    assert(
      Number.isSafeInteger(parsed) && parsed >= 0,
      `testArgsの${names[0]}を0以上の整数として読めません: ${value}`,
    );
    return parsed === 0 ? fallback : parsed;
  };
  return Math.max(
    lastGiven(['--testTimeout', '--test-timeout'], vitestDefaultTimeoutMs.test),
    lastGiven(['--hookTimeout', '--hook-timeout'], vitestDefaultTimeoutMs.hook),
  );
}

function bunRunner(config: FeedbackConfig, tests: string[]): CopyRunner {
  const testCommand = (files: string[]) => [
    process.versions.bun ? process.execPath : 'bun',
    ...config.bunArgs,
    'test',
    ...files.map((file) => `./${file}`),
    ...config.testArgs,
    `--parallel=${config.bunWorkers}`,
    '--bail',
    '--reporter=junit',
    '--reporter-outfile',
  ];
  return {
    report: { label: 'JUnit', file: 'report.xml' },
    baselineCommand: testCommand(tests),
    command: (copy, files) => [...testCommand(files), copy.report],
    failedFiles: failedBunFiles,
  };
}

function vitestRunner(config: FeedbackConfig, tests: string[]): CopyRunner {
  const testSet = new Set(tests);
  const excluded = config.assurance.filter((path) => !testSet.has(path));
  return {
    report: { label: 'VitestのJSON', file: 'report.json' },
    baselineCommand: ['vitest', 'run', ...tests, ...config.testArgs, ...excluded, '--bail=1'],
    command: (copy, files) => {
      let cli: string;
      try {
        cli = vitestPackage(copy.root).cli;
      } catch (error) {
        throw new Unobserved(`写しからVitestのCLIを解決できません（${errorMessage(error)}）`);
      }
      return [
        'node',
        cli,
        'run',
        ...files,
        ...config.testArgs,
        ...excludeArgs(copy.root, excluded),
        '--bail=1',
        '--reporter=json',
        `--outputFile=${copy.report}`,
      ];
    },
    failedFiles: failedVitestFiles,
  };
}

function listedFiles(files: string[] | undefined) {
  return files && files.length > 0 ? `: ${files.join(', ')}` : '';
}

export class CopyCancelled extends Error {}

function watchCancellation() {
  let cancelled: NodeJS.Signals | undefined;
  const onSignal = (signal: NodeJS.Signals) => {
    cancelled ??= signal;
  };
  const assertNotCancelled = () => {
    if (cancelled !== undefined) {
      throw new CopyCancelled(`検査失敗または取消: ${cancelled}`);
    }
  };
  for (const signal of cancellationSignals) {
    process.on(signal, onSignal);
  }
  return {
    assertNotCancelled,
    cancelled: () => cancelled !== undefined,
    stop() {
      for (const signal of cancellationSignals) {
        process.off(signal, onSignal);
      }
    },
  };
}

export function bunTestCopies(root: string) {
  const { withCopy } = projectCopies(root, process.env, 'report.xml');
  return async <T>(body: (copy: Copy) => Promise<T>) => {
    const cancellation = watchCancellation();
    try {
      return await withCopy(async (copy) => {
        await signalsArrivedDuringSyncWorkDelivered();
        cancellation.assertNotCancelled();
        return body(copy);
      });
    } finally {
      await signalsArrivedDuringSyncWorkDelivered();
      cancellation.stop();
      cancellation.assertNotCancelled();
    }
  };
}

export async function judgeInCopy(request: CopyRequest): Promise<CopyJudgment> {
  const { root, config, run } = request;
  const env = mutationEnvironment();
  const testTimeoutMs =
    config.runner === 'bun' ? bunDefaultTimeoutMs : vitestTimeoutMs(config.testArgs);
  const runner =
    config.runner === 'bun'
      ? bunRunner(config, request.tests)
      : vitestRunner(config, request.tests);
  const failedFiles = (copy: Copy) =>
    tryRead(() => runner.failedFiles(readFileSync(copy.report, 'utf8'), copy.root));
  const cancellation = watchCancellation();
  const { assertNotCancelled } = cancellation;
  try {
    const { withCopy, commit } = projectCopies(root, env, runner.report.file, assertNotCancelled);

    const runTests = async (copy: Copy, files: string[], timeoutMs?: number) => {
      assertNotCancelled();
      if (config.prepare.length > 0) {
        const prepared = await run(config.prepare, {
          cwd: copy.root,
          env: copy.env,
          stdout: 'ignore',
          allowFailure: true,
        });
        if (prepared.code !== 0) {
          throw new Unobserved(`写しでprepareが${prepared.signal ?? prepared.code}で終わりました`);
        }
      }
      rmSync(copy.report, { force: true });
      const started = performance.now();
      const result = await run(runner.command(copy, files), {
        cwd: copy.root,
        env: copy.env,
        stdout: 'ignore',
        allowFailure: true,
        timeoutMs,
      });
      return { ...result, seconds: (performance.now() - started) / 1000 };
    };

    const baselineFile = join(recordsDirectory(root), 'mutator', 'copy-baseline.json');
    const expected = {
      head: commit,
      prepare: config.prepare,
      command: runner.baselineCommand,
    };
    const saved = optionalObject(baselineFile);
    let seconds =
      saved !== undefined &&
      isDeepStrictEqual(
        { head: saved.head, prepare: saved.prepare, command: saved.command },
        expected,
      ) &&
      typeof saved.seconds === 'number' &&
      saved.seconds >= 0
        ? saved.seconds
        : undefined;
    if (seconds === undefined) {
      seconds = await withCopy(async (copy) => {
        const baseline = await runTests(copy, request.tests);
        if (baseline.code !== 0) {
          throw new Unobserved(
            `壊していない写しでテストが${baseline.signal ?? baseline.code}で終わりました${listedFiles(failedFiles(copy))}`,
          );
        }
        return baseline.seconds;
      });
      mkdirSync(dirname(baselineFile), { recursive: true });
      const temporary = `${baselineFile}.${process.pid}.tmp`;
      writeFileSync(temporary, `${JSON.stringify({ ...expected, seconds })}\n`);
      renameSync(temporary, baselineFile);
    }
    const limitMs = Math.ceil(seconds * 1000 * limitFactor) + testTimeoutMs;
    const overLimit = `時間の上限（${Math.ceil(limitMs / 1000)}秒）を超えたため止めました`;

    const judgment = await withCopy(async (copy): Promise<CopyJudgment> => {
      const target = join(copy.root, request.path);
      writeFileSync(target, request.mutated);
      const mutated = await runTests(copy, request.tests, limitMs);
      const failed = mutationResult(mutated, () => failedFiles(copy));
      if (failed === 'timeout') {
        throw new Unobserved(`壊したコードのテストが${overLimit}`);
      }
      if (failed === 'unchanged') {
        return 'unchanged';
      }
      if (failed === 'signal') {
        throw new Unobserved(`壊したコードのテストが${mutated.signal}で終わりました`);
      }
      if (failed === 'unreadable') {
        throw new Unobserved(`壊したコードのテストの${runner.report.label}の報告を読めません`);
      }
      if (failed === 'empty') {
        throw new Unobserved(
          `壊したコードのテストが${mutated.code}で終わりましたが、${runner.report.label}の報告に落ちたテストファイルがありません`,
        );
      }
      const { source } = request;
      writeFileSync(target, `${source}${source.endsWith('\n') ? '' : '\n'}// rein\n`);
      const confirmed = await runTests(copy, failed, limitMs);
      const verdict = controlResult(confirmed);
      if (verdict === 'timeout') {
        throw new Unobserved(`壊す前のコードでの確かめが${overLimit}${listedFiles(failed)}`);
      }
      if (verdict === 'failed') {
        throw new Unobserved(
          `壊す前のコードに1行のコメントを足しただけでも落ちるテストがあります${listedFiles(failedFiles(copy) ?? failed)}`,
        );
      }
      return verdict;
    });
    await signalsArrivedDuringSyncWorkDelivered();
    assertNotCancelled();
    return judgment;
  } catch (error) {
    if (error instanceof Unobserved) {
      await signalsArrivedDuringSyncWorkDelivered();
      if (!cancellation.cancelled()) {
        return { unobserved: error.message };
      }
    }
    throw error;
  } finally {
    cancellation.stop();
  }
}
