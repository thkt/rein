import assert from 'node:assert/strict';
import type { MteReport } from '@mizchi/mutator';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { classification, mutationTestFiles } from './classification.ts';
import type { Run } from './command.ts';
import { isFile, mutantsRecordFile, repoPath } from './config.ts';
import type { FeedbackConfig } from './config.ts';
import { mutationPreloadPath, writePlaced } from './installed.ts';
import { judgeInCopy, withTemporaryDirectory, withoutGitLocation } from './mutation-copy.ts';
import { vitestRunnerArgs } from './mutator-vitest.ts';
import { recordsDirectory } from './records.ts';
import {
  existingText,
  nearestFile,
  optionValues,
  readObject,
  readJson,
  assertObject,
  assertRepoRelativePath,
  isRecord,
} from './values.ts';

export type MutationRequest = { module: string; key: string | undefined; withAssurance: boolean };

type Judged = ReturnType<typeof readJudged>[number];
type Item = Judged['item'];

export type MutationReport = Record<'survived' | 'uncovered' | 'timedOut', Item[]> & {
  errors: (Item & { reason: string })[];
};
export type KeyReport = ReturnType<typeof singleVerdict> & { unobserved?: string };

const childProcessReason = 'possibly reached in a child process';
const bunDefaultTimeoutMs = 5000;
const vitestDefaultTimeoutMs = { test: 5000, hook: 10000 };
const timeoutFactor = 3;
const preloadOriginalVariable = 'REIN_MUTATION_BUN_OPTIONS';
const instrumentationPreloadVariable = 'REIN_MUTATOR_BUN_PRELOAD';
const userPreloadsVariable = 'REIN_MUTATION_USER_PRELOADS';
const userPreloadPrefix = '--preload=';
const mutatorTestVariables = new Set([
  'MUTATOR_ACTIVE',
  'MUTATOR_BUN_MANIFEST',
  'MUTATOR_BUN_OUT',
  'MUTATOR_HIT_LIMIT',
  'MUTATOR_WATCH_PARENT',
]);
const wrappingGuide =
  'setup-reinスキルの「ファイルの配置と接続」のとおり、環境変数はcheck:affectedとmutationのscriptを包んで渡してください';

function escapeGlob(path: string) {
  return path.replace(/[*?[\]{}()]/g, '[$&]');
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

function assertInstallOnlyBunfig(root: string) {
  let lastHeaderIsInstall: boolean | undefined;
  for (const raw of existingText(join(root, 'bunfig.toml'))?.split(/\r?\n/) ?? []) {
    const line = raw.trim();
    const header = /^\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/.exec(line);
    if (header) {
      lastHeaderIsInstall = /^install(?:\.|$)/.test(header[1] ?? '');
    } else if (line !== '' && !line.startsWith('#')) {
      const isDottedInstallKey = line.startsWith('install.');
      assert(
        lastHeaderIsInstall ?? isDottedInstallKey,
        'bunfig.tomlが[install]のほかの設定を持つため、壊し方を実行せずに止めます。mutationは導入先のbunfig.tomlを引き継がず、[install]だけのbunfig.tomlで動きます',
      );
    }
  }
}

function resolveMutator(root: string) {
  const manifest =
    nearestFile(root, 'node_modules/@mizchi/mutator/package.json') ??
    assert.fail(
      `@mizchi/mutatorを読み込めません。導入先のdevDependenciesに固定版で入れてください: ${root}から親のディレクトリのnode_modulesにありません`,
    );
  return join(dirname(realpathSync(manifest)), 'dist', 'index.js');
}

function resolveInstrumentationPreload(mutatorEntry: string) {
  let bunEntry: string;
  try {
    bunEntry = realpathSync(createRequire(mutatorEntry).resolve('@mizchi/mutator-bun'));
  } catch {
    assert.fail(
      `@mizchi/mutator-bunを読み込めません。壊し方を実行せずに止めます。@mizchi/mutatorの版を確かめてください: ${mutatorEntry}から解決できません`,
    );
  }
  const preload = join(dirname(dirname(bunEntry)), 'src', 'preload.js');
  assert(
    isFile(preload),
    `@mizchi/mutator-bunの計測のpreloadがありません。壊し方を実行せずに止めます。@mizchi/mutatorの版を確かめてください: ${preload}`,
  );
  return preload;
}

function mutatorFiles(root: string) {
  const directory = join(recordsDirectory(root), 'mutator');
  const config = join(directory, 'mutator.config.json');
  writePlaced(config, '{}\n');
  const report = join(directory, 'report');
  rmSync(report, { recursive: true, force: true });
  writePlaced(join(root, '.mutator', '.gitignore'), '*\n');
  return { directory, config, report };
}

function bunRunnerArgs(root: string, config: FeedbackConfig, tests: string[], directory: string) {
  const testSet = new Set(tests);
  const ignored = mutationTestFiles(root).filter((file) => !testSet.has(file));
  const bunfig = join(directory, 'bunfig.toml');
  writeFileSync(
    bunfig,
    `[test]\npreload = [${JSON.stringify(join(root, mutationPreloadPath))}]\npathIgnorePatterns = [${ignored.map((file) => JSON.stringify(escapeGlob(file))).join(', ')}]\n`,
  );
  const workers = String(config.bunWorkers);
  return [
    '--runner',
    'bun',
    '--bun-config',
    bunfig,
    '--no-typecheck',
    '--concurrency',
    workers,
    '--max-workers',
    workers,
  ];
}

function inheritedEnvironment() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !mutatorTestVariables.has(name)),
  );
}

function bunTestEnvironment(root: string, config: FeedbackConfig) {
  const user = process.env.BUN_OPTIONS;
  const timeout = bunDefaultTimeoutMs * timeoutFactor;
  const offending = config.bunArgs.find((arg) => !arg.startsWith('-') || /\s/.test(arg));
  assert(
    offending === undefined,
    `bunArgsの「${offending}」は、mutationでは渡せません。壊し方を実行せずに止めます。bunArgsの各要素は-で始め、空白を含めず、値を取る引数は--env-file=.env.testのように=でつないでください。スクリプトなら、${wrappingGuide}`,
  );
  const options = [
    `"--preload=${join(root, mutationPreloadPath)}"`,
    ...(user === undefined || user.trim() === '' ? [] : [user]),
    `--timeout=${timeout}`,
    ...config.bunArgs.filter((arg) => !arg.startsWith(userPreloadPrefix)),
  ];
  const preloads = config.bunArgs
    .filter((arg) => arg.startsWith(userPreloadPrefix))
    .map((arg) => arg.slice(userPreloadPrefix.length));
  const env = {
    ...inheritedEnvironment(),
    BUN_OPTIONS: options.join(' '),
    [preloadOriginalVariable]: JSON.stringify(user ?? null),
    [userPreloadsVariable]: JSON.stringify([root, ...preloads]),
  };
  assertInstallOnlyBunfig(root);
  return env;
}

type MteMutant = Pick<
  MteReport['files'][string]['mutants'][number],
  'id' | 'mutatorName' | 'replacement' | 'location' | 'status'
> & { statusReason?: unknown };

function offset(lineStarts: number[], { line, column }: { line: number; column: number }) {
  const start = lineStarts[line - 1];
  assert(start !== undefined, `mutatorの報告の行がソースにありません: ${line}`);
  return start + column - 1;
}

function readJudged(directory: string, path: string) {
  const file = join(directory, 'mutation.json');
  assert(
    existsSync(file),
    'mutatorが報告を書かずに終わりました。標準エラーのmutatorの診断を確かめてください（壊す前のテストの失敗など）',
  );
  const report = readObject(file);
  assertObject(report.files);
  const entry = report.files[path];
  if (entry === undefined) {
    return [];
  }
  assertObject(entry);
  assert(typeof entry.source === 'string' && Array.isArray(entry.mutants));
  const { source } = entry;
  const mutants: unknown[] = entry.mutants;
  assertMteMutants(mutants);
  const starts = [0, ...Array.from(source.matchAll(/\n/g), (match) => match.index + 1)];
  return mutants.map((mutant) => {
    const range = {
      start: offset(starts, mutant.location.start),
      end: offset(starts, mutant.location.end),
    };
    return {
      item: {
        key: mutant.id,
        path,
        line: mutant.location.start.line,
        rule: mutant.mutatorName,
        original: source.slice(range.start, range.end),
        replacement: mutant.replacement,
        ...(typeof mutant.statusReason === 'string' &&
        mutant.statusReason.startsWith(childProcessReason)
          ? { childProcess: true as const }
          : {}),
      },
      range,
      source,
      outcome: verdicts.get(mutant.status) ?? {
        reason: `mutatorが判定を返しませんでした（${mutant.status}${typeof mutant.statusReason === 'string' ? `: ${mutant.statusReason}` : ''}）`,
      },
    };
  });
}

function assertMteMutants(mutants: unknown[]): asserts mutants is MteMutant[] {
  for (const value of mutants) {
    assertObject(value);
    assert(
      typeof value.id === 'string' &&
        typeof value.mutatorName === 'string' &&
        typeof value.replacement === 'string' &&
        typeof value.status === 'string' &&
        isRecord(value.location),
      'mutatorの報告の壊し方の形が想定と違います',
    );
    const { start, end } = value.location;
    assert(isRecord(start) && isRecord(end));
    assert(
      typeof start.line === 'number' &&
        typeof start.column === 'number' &&
        typeof end.line === 'number' &&
        typeof end.column === 'number',
    );
  }
}

const verdicts = new Map(
  Object.entries({
    Killed: 'killed',
    RuntimeError: 'killed',
    Survived: 'survived',
    NoCoverage: 'uncovered',
    Timeout: 'timedOut',
    Ignored: 'ignored',
    CompileError: 'uncompilable',
  } as const),
);

type Callable = (...args: unknown[]) => unknown;

function isCallable(value: unknown): value is Callable {
  return typeof value === 'function';
}

function method(target: Record<string, unknown>, name: string) {
  const value = target[name];
  assert(isCallable(value), `createBunCheckerの戻り値に${name}がありません`);
  return (...args: unknown[]) => value.apply(target, args);
}

async function typeErrors(root: string, mutatorEntry: string, candidates: Judged[]) {
  const tsconfig = join(root, 'tsconfig.json');
  if (candidates.length === 0 || !existsSync(tsconfig)) {
    return new Map<string, string>();
  }
  console.error(`型検査: ${candidates.length}件`);
  const typecheckEntry = realpathSync(
    createRequire(mutatorEntry).resolve('@mizchi/mutator-typecheck'),
  );
  const module: unknown = await import(pathToFileURL(join(dirname(typecheckEntry), 'bun.js')).href);
  assert(
    isRecord(module) && isCallable(module.createBunChecker),
    '@mizchi/mutator-typecheckのcreateBunCheckerを読み込めません。mutatorの版を確かめてください',
  );
  const createBunChecker = module.createBunChecker;
  const checker = createBunChecker({ root, tsconfig }, 'bun check');
  assertObject(checker);
  const close = method(checker, 'close');
  try {
    const check = method(checker, 'check');
    const changes = candidates.map(({ item, range }) => ({
      key: item.key,
      file: join(root, item.path),
      range,
      replacement: item.replacement,
    }));
    const value = check(changes);
    assert(
      value instanceof Map &&
        [...value].every(([key, error]) => typeof key === 'string' && typeof error === 'string'),
      'createBunCheckerの検査の結果の形が想定と違います',
    );
    return new Map<string, string>(value);
  } finally {
    close();
  }
}

export async function mutation(
  root: string,
  config: FeedbackConfig,
  run: Run,
  request: MutationRequest,
) {
  const path = repoPath(root, request.module);
  assertRepoRelativePath(path);
  assert(
    isFile(join(root, path)),
    `対象のモジュールがrepoの中のファイルではありません: ${request.module}`,
  );
  const bun = config.runner === 'bun';
  const env = bun ? bunTestEnvironment(root, config) : undefined;
  const entry = resolveMutator(root);
  if (bun) {
    assert(
      isFile(join(root, mutationPreloadPath)),
      `${mutationPreloadPath}がありません。setup-reinのapply --updateで置いてください`,
    );
  }
  const environment =
    env === undefined
      ? inheritedEnvironment()
      : { ...env, [instrumentationPreloadVariable]: resolveInstrumentationPreload(entry) };
  const vitestArgs = bun ? undefined : vitestRunnerArgs(root, config);
  const classes = await classification(root, config, run);
  assert(classes.quality.length > 0, '候補0件: qualityがありません');
  const tests = request.withAssurance
    ? [...classes.quality, ...classes.assurance]
    : classes.quality;
  const temporary = mkdtempSync(join(tmpdir(), 'rein-tmp-'));
  let files: ReturnType<typeof mutatorFiles>;
  try {
    if (config.prepare.length > 0) {
      await run(config.prepare, {
        env: withTemporaryDirectory(process.env, temporary),
        stdout: 'ignore',
      });
    }
    files = mutatorFiles(root);
    const runtime = config.runner === 'bun' && !process.versions.bun ? 'bun' : process.execPath;
    const args = vitestArgs
      ? vitestArgs(tests, files.directory)
      : bunRunnerArgs(root, config, tests, files.directory);
    const argv = [
      runtime,
      ...(bun ? ['--preload', join(root, mutationPreloadPath)] : []),
      join(dirname(entry), 'cli.js'),
      ...args,
      '--include',
      escapeGlob(path),
      '--config-file',
      files.config,
      '--no-arid',
      '--reporter',
      'json',
      '--report-dir',
      files.report,
      ...(request.key === undefined ? [] : ['--only', request.key]),
    ];
    if (request.key !== undefined) {
      assertUnrecorded(root, request.key);
    }
    await run(argv, {
      cwd: root,
      env: withTemporaryDirectory(environment, temporary),
      stdout: 'ignore',
      allowFailure: true,
    });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  const judged = readJudged(files.report, path);
  const found = judged.find(({ item }) => item.key === request.key);
  assert(
    request.key === undefined || found,
    `鍵に当たる壊し方が今の${path}から作られません: ${request.key}`,
  );
  const report = await mutationReport(
    path,
    found,
    judged,
    bun ? (candidates) => typeErrors(root, entry, candidates) : undefined,
  );
  return copyVerdict(report, found, path, { root, config, run, tests });
}

async function copyVerdict(
  report: KeyReport | MutationReport,
  found: Judged | undefined,
  path: string,
  target: { root: string; config: FeedbackConfig; run: Run; tests: string[] },
): Promise<KeyReport | MutationReport> {
  if (
    !('verdict' in report) ||
    found === undefined ||
    !report.childProcess ||
    (report.verdict !== 'survived' && report.verdict !== 'uncovered')
  ) {
    return report;
  }
  const { source, range } = found;
  const judgment = await judgeInCopy({
    ...target,
    env: withoutGitLocation(inheritedEnvironment()),
    path,
    source,
    mutated: source.slice(0, range.start) + found.item.replacement + source.slice(range.end),
    testTimeoutMs:
      target.config.runner === 'bun'
        ? bunDefaultTimeoutMs
        : vitestTimeoutMs(target.config.testArgs),
  });
  if (judgment === 'unchanged') {
    return report;
  }
  return judgment === 'killed' ? { ...report, verdict: 'killed' } : { ...report, ...judgment };
}

function unreadableRecords(detail: string) {
  return `${mutantsRecordFile}を読めません。{"<鍵>": {"reason": "<理由>"}}の形で書いてください（${detail}）`;
}

function assertUnrecorded(root: string, key: string) {
  const file = join(root, mutantsRecordFile);
  if (!existsSync(file)) {
    return;
  }
  let records: unknown;
  try {
    records = readJson(file);
  } catch {
    assert.fail(unreadableRecords('JSONとして読めません'));
  }
  assert(isRecord(records), unreadableRecords('全体が鍵を名前に持つオブジェクトではありません'));
  let reason: string | undefined;
  for (const [name, entry] of Object.entries(records)) {
    assert(isRecord(entry) && typeof entry.reason === 'string', unreadableRecords(name));
    if (name === key) {
      reason = entry.reason;
    }
  }
  assert(
    reason === undefined,
    `この鍵は${mutantsRecordFile}に記録されています${reason !== undefined && reason !== '' ? `（${reason}）` : ''}。記録にある鍵は、壊し方を実行せずに止めます。記録から外すと、結果を標準出力に書きます: ${key}`,
  );
}

async function mutationReport(
  path: string,
  found: Judged | undefined,
  judged: Judged[],
  checkTypes?: (candidates: Judged[]) => Promise<Map<string, string>>,
): Promise<KeyReport | MutationReport> {
  if (judged.length === 0) {
    console.error(
      `mutatorは${path}から壊し方を作りませんでした。mutatorが対象にしないファイルか、壊せるコードが無いファイルです`,
    );
  }
  const candidates = (found ? [found] : judged).filter(
    ({ outcome }) => outcome === 'survived' || outcome === 'uncovered',
  );
  const errors = candidates.length ? await checkTypes?.(candidates) : undefined;
  if (found) {
    return singleVerdict(found, errors?.get(found.item.key));
  }
  const report: MutationReport = { survived: [], uncovered: [], timedOut: [], errors: [] };
  for (const { item, outcome } of judged) {
    if (errors?.has(item.key) === true) {
      continue;
    }
    if (typeof outcome !== 'string') {
      report.errors.push({ ...item, ...outcome });
    } else if (outcome === 'survived' || outcome === 'uncovered' || outcome === 'timedOut') {
      report[outcome].push(item);
    }
  }
  return report;
}

function singleVerdict({ item, outcome }: Judged, typeError: string | undefined) {
  assert(outcome !== 'ignored', `この鍵の壊し方は、mutatorが実行の対象から外しました: ${item.key}`);
  if (typeof outcome !== 'string') {
    return { ...item, verdict: 'error' as const, ...outcome };
  }
  if (outcome === 'uncompilable' || typeError !== undefined) {
    return { ...item, verdict: 'error' as const, reason: typeError ?? '型検査に通りません' };
  }
  return { ...item, verdict: outcome };
}
