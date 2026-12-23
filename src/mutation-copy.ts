import { mutationResult, controlResult } from './mutation-judgment.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  constants,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { copyFile, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { failedBunFiles } from './bun-report.ts';
import type { Run } from './command.ts';
import type { FeedbackConfig } from './config.ts';
import { gitOutput } from './git.ts';
import { recordsDirectory } from './records.ts';
import { errorMessage, optionalObject, optionValues, tryRead } from './values.ts';
import { failedVitestFiles } from './vitest-report.ts';
import { vitestPackage } from './vitest-package.ts';
import { excludeArgs } from './vitest.ts';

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

type Head = { top: string; commit: string; branch: string | undefined };
type Copy = { root: string; report: string; env: NodeJS.ProcessEnv };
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
const gitLocationVariables = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
]);
const cancellationSignals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
const limitFactor = 3;

class Unobserved extends Error {}

function signalsArrivedDuringSyncWorkDelivered() {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

export function withTemporaryDirectory(env: NodeJS.ProcessEnv, directory: string) {
  return { ...env, TMPDIR: directory, TMP: directory, TEMP: directory };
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

export function withoutGitLocation(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !gitLocationVariables.has(name)),
  );
}

function git(cwd: string, env: NodeJS.ProcessEnv, args: string[]) {
  const result = spawnSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(' ')}が${result.signal ?? result.status}で終わりました: ${result.stderr.trim()}`,
    );
  }
  return result.stdout;
}

function exists(path: string) {
  return tryRead(() => lstatSync(path)) !== undefined;
}

const copyConcurrency = 8;
const copyOptions = {
  recursive: true,
  verbatimSymlinks: true,
  force: true,
  mode: constants.COPYFILE_FICLONE,
};

function copyEntry(from: string, to: string) {
  mkdirSync(dirname(to), { recursive: true });
  cpSync(from, to, copyOptions);
}

async function copyModules(from: string, to: string) {
  const stat = lstatSync(from);
  if (!stat.isDirectory()) {
    copyEntry(from, to);
    return;
  }
  const entries = readdirSync(from);
  const cache = '.vitest-cache';
  const skipCache = entries.includes(cache) && lstatSync(join(from, cache)).isDirectory();
  const names = skipCache ? entries.filter((name) => name !== cache) : entries;
  const parallel =
    process.platform === 'darwin' &&
    process.versions.bun !== undefined &&
    names.length >= copyConcurrency &&
    !names.includes('.bun') &&
    !names.includes('.pnpm');
  if (!parallel && !skipCache) {
    copyEntry(from, to);
    return;
  }
  mkdirSync(to, { recursive: true });
  if (parallel) {
    await copyInParallel(names, (name) => cp(join(from, name), join(to, name), copyOptions));
  } else {
    for (const name of names) {
      cpSync(join(from, name), join(to, name), copyOptions);
    }
  }
  chmodSync(to, stat.mode & 0o777);
}

async function copyInParallel(
  entries: string[] | Set<string>,
  copy: (name: string) => Promise<void>,
) {
  const pending = entries.values();
  const worker = () => Array.fromAsync(pending, copy);
  const results = await Promise.allSettled(Array.from({ length: copyConcurrency }, worker));
  for (const result of results) {
    if (result.status === 'rejected') {
      throw result.reason;
    }
  }
}

function readHead(root: string, env: NodeJS.ProcessEnv): Head {
  const info = gitOutput(
    root,
    ['rev-parse', '--show-toplevel', 'HEAD^{commit}', '--symbolic-full-name', 'HEAD'],
    env,
  );
  const [, directory, oid, ref] =
    info?.match(/^(.+)\n([0-9a-f]{40}|[0-9a-f]{64})\n(HEAD|refs\/heads\/[^\n]+)$/s) ?? [];
  if (directory !== undefined && oid !== undefined && ref !== undefined) {
    return { top: realpathSync(directory), commit: oid, branch: ref === 'HEAD' ? undefined : ref };
  }
  const top = gitOutput(root, ['rev-parse', '--show-toplevel'], env);
  if (top === undefined || top === '') {
    throw new Unobserved('導入先のGitのrepoを読めないため、写しを作れません');
  }
  const commit = tryRead(() =>
    git(root, env, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']),
  );
  if (commit === undefined || commit.trim() === '') {
    throw new Unobserved('導入先のHEADにcommitがないため、写しを作れません');
  }
  const branch = tryRead(() => git(root, env, ['symbolic-ref', '--quiet', 'HEAD']))?.trim();
  return {
    top: realpathSync(top),
    commit: commit.trim(),
    branch: branch === '' ? undefined : branch,
  };
}

function overlappingPaths(paths: Set<string>) {
  const names = new Set(paths.values().map((path) => path.normalize().toLowerCase()));
  return (
    names.size !== paths.size ||
    names.values().some((path) => {
      for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) {
        if (names.has(path.slice(0, i))) {
          return true;
        }
      }
      return false;
    })
  );
}

async function copyWorktree(top: string, copyTop: string, paths: Set<string>) {
  if (overlappingPaths(paths)) {
    for (const path of paths) {
      const from = join(top, path);
      if (exists(from)) {
        copyEntry(from, join(copyTop, path));
      }
    }
    return;
  }
  await copyInParallel(paths, async (path) => {
    const from = join(top, path);
    const stat = tryRead(() => lstatSync(from));
    if (!stat) {
      return;
    }
    const to = join(copyTop, path);
    if (stat.isFile()) {
      mkdirSync(dirname(to), { recursive: true });
      await copyFile(from, to, copyOptions.mode);
    } else {
      copyEntry(from, to);
    }
  });
}

async function makeCopy(head: Head, copyTop: string, env: NodeJS.ProcessEnv) {
  const { top, commit, branch } = head;
  git(top, env, ['clone', '--shared', '--no-checkout', '--quiet', top, copyTop]);
  git(copyTop, env, ['remote', 'remove', 'origin']);
  if (branch === undefined) {
    git(copyTop, env, ['update-ref', '--no-deref', 'HEAD', commit]);
  } else {
    git(copyTop, env, ['update-ref', branch, commit]);
    git(copyTop, env, ['symbolic-ref', 'HEAD', branch]);
  }
  for (const ref of git(copyTop, env, ['for-each-ref', '--format=%(refname)', 'refs/heads'])
    .split('\n')
    .filter((name) => name !== '' && name !== branch)) {
    git(copyTop, env, ['update-ref', '-d', ref]);
  }
  const entries = git(top, env, ['ls-files', '-z', '-t', '-co', '--exclude-standard']);
  const paths = new Set<string>();
  const manifests = new Set<string>();
  for (const entry of entries.split('\0').filter(Boolean)) {
    assert(entry[1] === ' ');
    const path = entry.slice(2);
    paths.add(path);
    if (!entry.startsWith('? ') && basename(path) === 'package.json') {
      manifests.add(path);
    }
  }
  await copyWorktree(top, copyTop, paths);
  git(copyTop, env, ['reset', '--quiet']);
  await Array.fromAsync(manifests, async (manifest) => {
    const modules = join(dirname(manifest), 'node_modules');
    if (exists(join(top, modules)) && !exists(join(copyTop, modules))) {
      await copyModules(join(top, modules), join(copyTop, modules));
    }
  });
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

function projectCopies(
  root: string,
  environment: NodeJS.ProcessEnv,
  report: string,
  assertNotCancelled?: () => void,
) {
  const env = withoutGitLocation(environment);
  const head = readHead(root, env);
  const relativeRoot = relative(head.top, realpathSync(root));
  async function withCopy<T>(body: (copy: Copy) => Promise<T>) {
    const temp = realpathSync(mkdtempSync(join(tmpdir(), 'rein-mutation-')));
    try {
      const copyTop = join(temp, 'repo');
      try {
        await makeCopy(head, copyTop, env);
      } catch (error) {
        assertNotCancelled?.();
        throw new Unobserved(`写しを作れません（${errorMessage(error)}）`);
      }
      assertNotCancelled?.();
      const temporary = join(temp, 'tmp');
      mkdirSync(temporary);
      return await body({
        root: join(copyTop, relativeRoot),
        report: join(temp, report),
        env: withTemporaryDirectory(env, temporary),
      });
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }

  return { withCopy, commit: head.commit };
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
