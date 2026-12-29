import { withTemporaryDirectory } from './process-environment.ts';
import {
  compareDetections,
  type Item,
  type Verdict,
  type Judged,
  type Comparison,
} from './mutation-comparison.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { classification, mutationTestFiles } from './classification.ts';
import type { Run } from './command.ts';
import { bunfigHasUnsupportedMutationSettings } from './bunfig.ts';
import { isFile, mutantsRecordFile, readConfig, repoPath } from './config.ts';
import type { FeedbackConfig } from './config.ts';
import { writeWithParents } from './installed.ts';
import { bunDefaultTimeoutMs, mutationEnvironment, judgeInCopy } from './mutation-copy.ts';
import { vitestRunnerArgs } from './mutator-vitest.ts';
import { outputDirectory, mutatorDirectoryName } from './installed.ts';
import {
  dependencyManifest,
  readJson,
  assertObject,
  assertRepoRelativePath,
  isRecord,
} from './values.ts';
import { readJudged, previousDetections } from './mutator-report.ts';

export type MutationRequest = {
  module: string;
  withAssurance: boolean;
} & ({ key: string | undefined; compare?: never } | { compare: string; key?: never });

export type MutationReport = {
  killed?: Item[];
  survived: Item[];
  uncovered: Item[];
  timedOut: Item[];
  comparison?: Comparison;
  errors: (Item & { reason: string })[];
};
export type KeyReport = Item & { unobserved?: string } & (
    | { verdict: 'error'; reason: string }
    | { verdict: Verdict }
  );

const timeoutFactor = 3;
const baselineFailureExitCode = 4;
const preloadOriginalVariable = 'REIN_MUTATION_BUN_OPTIONS';
const instrumentationPreloadVariable = 'REIN_MUTATOR_BUN_PRELOAD';
const userPreloadsVariable = 'REIN_MUTATION_USER_PRELOADS';
const userPreloadPrefix = '--preload=';

function escapeGlob(path: string) {
  return path.replace(/[*?[\]{}()]/g, '[$&]');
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
  const directory = outputDirectory(root, mutatorDirectoryName);
  const config = join(directory, 'mutator.config.json');
  writeWithParents(config, '{}\n');
  const report = join(directory, 'report');
  rmSync(report, { recursive: true, force: true });
  writeWithParents(join(root, '.mutator', '.gitignore'), '*\n');
  return { directory, config, report };
}

const mutationPreloadPath = fileURLToPath(new URL('./mutation-preload.ts', import.meta.url));

function bunRunnerArgs(root: string, config: FeedbackConfig, tests: string[], directory: string) {
  const testSet = new Set(tests);
  const ignored = mutationTestFiles(root).filter((file) => !testSet.has(file));
  const bunfig = join(directory, 'bunfig.toml');
  writeFileSync(
    bunfig,
    `[test]\npreload = [${JSON.stringify(mutationPreloadPath)}]\npathIgnorePatterns = [${ignored.map((file) => JSON.stringify(escapeGlob(file))).join(', ')}]\n`,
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

function bunTestEnvironment(root: string, config: FeedbackConfig) {
  const user = process.env.BUN_OPTIONS;
  const timeout = bunDefaultTimeoutMs * timeoutFactor;
  const offending = config.bunArgs.find((arg) => !arg.startsWith('-') || /\s/.test(arg));
  assert(
    offending === undefined,
    `bunArgsの「${offending}」は、mutationでは渡せません。壊し方を実行せずに止めます。bunArgsの各要素は-で始め、空白を含めず、値を取る引数は--env-file=.env.testのように=でつないでください。スクリプトで環境変数を設定する場合は、package.jsonのcheck:affectedとmutationの両方で同じスクリプトを経由してください。`,
  );
  const options = [
    `"--preload=${mutationPreloadPath}"`,
    ...(user === undefined || user.trim() === '' ? [] : [user]),
    `--timeout=${timeout}`,
    ...config.bunArgs.filter((arg) => !arg.startsWith(userPreloadPrefix)),
  ];
  const preloads = config.bunArgs
    .filter((arg) => arg.startsWith(userPreloadPrefix))
    .map((arg) => arg.slice(userPreloadPrefix.length));
  const env = {
    ...mutationEnvironment(),
    BUN_OPTIONS: options.join(' '),
    [preloadOriginalVariable]: JSON.stringify(user ?? null),
    [userPreloadsVariable]: JSON.stringify([root, ...preloads]),
  };
  assert(
    !bunfigHasUnsupportedMutationSettings(root),
    'bunfig.tomlが[install]と[lint]以外の設定を持つため、壊し方を実行せずに止めます。mutationは導入先のbunfig.tomlを引き継ぎません',
  );
  return env;
}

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
        value
          .entries()
          .every(([key, error]) => typeof key === 'string' && typeof error === 'string'),
      'createBunCheckerの検査の結果の形が想定と違います',
    );
    return new Map<string, string>(value);
  } finally {
    close();
  }
}

async function selectedTests(
  root: string,
  config: FeedbackConfig,
  run: Run,
  withAssurance: boolean,
  onlyTest?: string,
) {
  const classes = await classification(root, config, run);
  assert(classes.quality.length > 0, '候補0件: qualityがありません');
  const selected = withAssurance ? [...classes.quality, ...classes.assurance] : classes.quality;
  const tests = onlyTest === undefined ? selected : selected.filter((test) => test === onlyTest);
  assert(tests.length, '指定した検出元がqualityにありません');
  return tests;
}

export async function mutation(
  root: string,
  run: Run,
  request: MutationRequest,
  onlyTest?: string,
): Promise<KeyReport | MutationReport> {
  const config = readConfig(root);
  const path = repoPath(root, request.module);
  assertRepoRelativePath(path);
  assert(
    isFile(join(root, path)),
    `対象のモジュールがrepoの中のファイルではありません: ${request.module}`,
  );
  const before = previousDetections(root, path, request.compare);
  const bun = config.runner === 'bun';
  const env = bun ? bunTestEnvironment(root, config) : undefined;
  const entry = join(dirname(dependencyManifest(root, '@mizchi/mutator')), 'dist', 'index.js');
  if (bun) {
    assert(
      isFile(mutationPreloadPath),
      `${mutationPreloadPath}がありません。reinを再インストールしてください`,
    );
  } else if (config.collect !== undefined) {
    dependencyManifest(root, 'vitest');
  }
  const environment =
    env === undefined
      ? mutationEnvironment()
      : { ...env, [instrumentationPreloadVariable]: resolveInstrumentationPreload(entry) };
  const vitestArgs = bun ? undefined : vitestRunnerArgs(root, config);
  const tests = await selectedTests(root, config, run, request.withAssurance, onlyTest);
  const temporary = mkdtempSync(join(tmpdir(), 'rein-tmp-'));
  let files: ReturnType<typeof mutatorFiles>;
  let exit: Awaited<ReturnType<Run>>;
  try {
    if (config.prepare.length > 0) {
      await run(config.prepare, {
        cwd: root,
        env: withTemporaryDirectory(process.env, temporary),
        stdout: 'ignore',
      });
    }
    files = mutatorFiles(root);
    const freshInput = join(temporary, 'fresh-input.mjs');
    writeFileSync(freshInput, 'export default [];\n');
    const plugins = [`./${relative(root, freshInput)}`];
    writeFileSync(files.config, JSON.stringify({ plugins }) + '\n');
    const runtime = bun ? 'bun' : 'node';
    const args = vitestArgs
      ? vitestArgs(tests, files.directory)
      : bunRunnerArgs(root, config, tests, files.directory);
    const argv = [
      runtime,
      ...(bun ? ['--preload', mutationPreloadPath] : []),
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
    exit = await run(argv, {
      cwd: root,
      env: withTemporaryDirectory(environment, temporary),
      stdout: 'ignore',
      allowFailure: true,
    });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  assert(
    !bun || exit.code !== baselineFailureExitCode,
    '壊す前の実行で、テストが落ちました。落ちたテストは、標準エラーのmutatorの表示（tests fail without mutants）にあります。mutationを使わずに同じテストを実行すると、通常の実行でも落ちるかを確認できます。通常は通っても、計測で処理が遅くなり、時間切れになることがあります。mutationは、テストのファイルに書いたタイムアウトを伸ばしません。',
  );
  const judged = readJudged(join(files.report, 'mutation.json'), path);
  const found = judged.find(({ item }) => item.key === request.key);
  assert(
    request.key === undefined || found,
    `鍵に当たる壊し方が今の${path}から作られません: ${request.key}`,
  );
  assert(onlyTest === undefined || found?.status !== 'RuntimeError', '検出元で鍵を確認できません');
  const report = await mutationReport(
    path,
    found,
    judged,
    before,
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
    path,
    source,
    mutated: source.slice(0, range.start) + found.item.replacement + source.slice(range.end),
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

function includeLocalDetections(
  report: MutationReport,
  judged: Judged[],
  errors: Map<string, string> | undefined,
) {
  if (process.env.REIN_LOCAL_DETECTIONS === '1') {
    report.killed = judged
      .filter(({ status, item }) => status === 'Killed' && errors?.has(item.key) !== true)
      .map(({ item }) => item);
    for (const { item, status } of judged) {
      if (status === 'RuntimeError') {
        report.errors.push({ ...item, reason: status });
      }
    }
  }
}

async function mutationReport(
  path: string,
  found: Judged | undefined,
  judged: Judged[],
  before: Judged[] | undefined,
  checkTypes?: (candidates: Judged[]) => Promise<Map<string, string>>,
): Promise<KeyReport | MutationReport> {
  if (judged.length === 0) {
    assert(!before, `比較先に壊し方がありません: ${path}`);
    console.error(
      `mutatorは${path}から壊し方を作りませんでした。mutatorが対象にしないファイルか、壊せるコードが無いファイルです`,
    );
  }
  const localScan = !found && process.env.REIN_LOCAL_DETECTIONS === '1';
  const candidates = (found ? [found] : judged).filter(
    ({ outcome, status }) =>
      outcome === 'survived' || outcome === 'uncovered' || (localScan && status === 'Killed'),
  );
  const errors = candidates.length ? await checkTypes?.(candidates) : undefined;
  if (found) {
    return singleVerdict(found, errors?.get(found.item.key));
  }
  const report: MutationReport = { survived: [], uncovered: [], timedOut: [], errors: [] };
  includeLocalDetections(report, judged, errors);
  if (before) {
    const comparison = compareDetections(before, judged);
    if (typeof comparison === 'string') {
      assert.fail(comparison);
    }
    report.comparison = comparison;
  }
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

function singleVerdict({ item, outcome }: Judged, typeError: string | undefined): KeyReport {
  assert(outcome !== 'ignored', `この鍵の壊し方は、mutatorが実行の対象から外しました: ${item.key}`);
  if (typeof outcome !== 'string') {
    return { ...item, verdict: 'error', ...outcome };
  }
  if (outcome === 'uncompilable' || typeError !== undefined) {
    return { ...item, verdict: 'error', reason: typeError ?? '型検査に通りません' };
  }
  return { ...item, verdict: outcome };
}
