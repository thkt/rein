import { verificationAction } from './verified.ts';
import { changesSince } from './git.ts';
import { detectPackageManager, gitRoot as findGitRoot, packageScripts } from './inspect.ts';
import assert from 'node:assert/strict';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  affectedChanges,
  baseVariable,
  comparisonBase,
  fullVariable,
  runtimeBase,
  runtimeFull,
} from './changes.ts';
import type { ComparisonBase, RuntimeBase } from './changes.ts';
import { classification } from './classification.ts';
import { isAssurance, isFile, readConfig } from './config.ts';
import { callsOperation, executionRuntime, verificationPath, writePlaced } from './installed.ts';
import type { PackageManager } from './installed.ts';
import { runVitestTests } from './vitest.ts';
import { commandRunner, FailureAlreadyReported } from './command.ts';
import type { KeyReport, MutationReport, MutationRequest } from './mutator.ts';
import { errorMessage, optionValues, readObject, shellQuote, tryRead } from './values.ts';

let detected: PackageManager | undefined;
function targetManager() {
  return (detected ??= managerFor(process.cwd()));
}

function managerFor(root: string) {
  const manager = detectPackageManager(
    root,
    findGitRoot(root),
    readObject(join(root, 'package.json')).packageManager,
  );
  if (manager.packageManager === null) {
    assert.fail(manager.reason);
  }
  return manager.packageManager;
}

type Operation = 'affected' | 'classification' | 'changed' | 'mutation';

const verificationDir = process.env.REIN_VERIFY_RUNTIME_DIR ?? process.env.REIN_VERIFY_DIR;
delete process.env.REIN_VERIFY_RUNTIME_DIR;
delete process.env.REIN_VERIFY_DIR;

function confirmVerification(root: string, operation: 'classification' | 'affected') {
  if (verificationDir !== undefined && verificationDir !== '') {
    const directory = verificationPath(verificationDir, root, operation);
    writePlaced(join(directory, String(process.pid)), JSON.stringify(executionRuntime()));
  }
}

const argumentSeparator: Record<PackageManager, string> = { bun: '', npm: ' --', pnpm: '' };

function directCommand() {
  return [basename(process.execPath), ...process.argv.slice(1)].map(shellQuote).join(' ');
}

function retryCommand(root: string, operation: Operation, options: string[]) {
  if (operation === 'mutation') {
    return directCommand();
  }
  if (operation === 'changed') {
    const name = process.env.npm_lifecycle_event ?? '';
    return callsOperation(packageScripts(root)[name], operation)
      ? `${targetManager()} run ${name}`
      : directCommand();
  }
  const scripts = packageScripts(root);
  const connected = `check:${operation}`;
  let name = connected;
  if (typeof scripts[connected] !== 'string') {
    const candidates = [
      process.env.npm_lifecycle_event ?? '',
      `test:${operation}`,
      ...Object.keys(scripts),
    ];
    name =
      candidates.find((candidate) => callsOperation(scripts[candidate], operation)) ?? connected;
  }
  const suffix = options.length
    ? argumentSeparator[targetManager()] + ' ' + options.map(shellQuote).join(' ')
    : '';
  return `${targetManager()} run ${name}${suffix}`;
}

function showBase(base: ComparisonBase, evenWhenNotGivenAtRuntime = false) {
  if (base.runtimeDisplayLabel !== undefined || evenWhenNotGivenAtRuntime) {
    console.log(`比較元: ${base.ref}（${base.runtimeDisplayLabel ?? base.diagnosticSubject}）`);
  }
}

function baseOverride(args: string[]) {
  const lastGiven = [...optionValues(args, '--base')].at(-1);
  if (!lastGiven) {
    const npmConsumedBaseAndPassedOnlyTheRef =
      argumentSeparator[targetManager()] !== '' &&
      process.env.npm_config_base === 'true' &&
      args.length > 0;
    assert(
      !npmConsumedBaseAndPassedOnlyTheRef,
      `npmが--baseを自分の設定として読み、参照だけを渡しました（${args.join(' ')}）。check:affectedを呼ぶscriptを「npm run <script> -- --base <参照>」の形で直接呼んでください`,
    );
    return undefined;
  }
  const base = lastGiven.value;
  assert(base !== undefined && base !== '', `--baseには参照を指定してください: ${args.join(' ')}`);
  return base;
}

function jsonRequested(args: string[]) {
  assert(
    args.every((arg) => arg === '--' || arg === '--json'),
    `classificationの指定は--jsonだけです: ${args.join(' ')}`,
  );
  return args.includes('--json');
}

function changedRequest(args: string[]) {
  const separator = args.indexOf('--');
  assert(
    separator !== -1 && separator < args.length - 1,
    'changedは「changed [--ext <拡張子>] [--base <参照>] [--git-root] -- <コマンド>」の形で呼びます',
  );
  const options = args.slice(0, separator);
  let values: { ext?: string[]; base?: string; 'git-root'?: boolean };
  try {
    values = parseArgs({
      args: options,
      options: {
        ext: { type: 'string', multiple: true },
        base: { type: 'string' },
        'git-root': { type: 'boolean' },
      },
    }).values;
  } catch {
    const valueless = options.some(
      (option, index) => option === '--base' && (options[index + 1] ?? '-').startsWith('-'),
    );
    assert(!valueless, `--baseには参照を指定してください: ${options.join(' ')}`);
    assert.fail(
      `changedの指定は--ext <拡張子>と--base <参照>と--git-rootだけです: ${options.join(' ')}`,
    );
  }
  assert(values.base !== '', `--baseには参照を指定してください: ${options.join(' ')}`);
  const extensions = values.ext
    ?.flatMap((value) => value.split(','))
    .map((extension) => (extension.startsWith('.') ? extension : `.${extension}`));
  assert(
    extensions === undefined || extensions.every((extension) => /^\.[\w.-]+$/.test(extension)),
    `--extには拡張子をカンマ区切りで指定してください: ${values.ext?.join(' ')}`,
  );
  return {
    extensions,
    base: values.base,
    gitRoot: values['git-root'] === true,
    command: args.slice(separator + 1),
  };
}

const shownFilesPerRun = 20;

const maxPathBytesPerRun = 100_000;

function notReadAsOption(path: string) {
  return path.startsWith('-') ? `./${path}` : path;
}

function* batches(files: string[]) {
  let batch: string[] = [];
  let size = 0;
  for (const file of files) {
    const length = Buffer.byteLength(file) + 1;
    if (batch.length && size + length > maxPathBytesPerRun) {
      yield batch;
      batch = [];
      size = 0;
    }
    batch.push(file);
    size += length;
  }
  if (batch.length) {
    yield batch;
  }
}

function comparisonRun(
  root: string,
  operation: 'changed' | 'affected',
  option?: string,
  full = false,
  { audit = false, explain = false } = {},
) {
  const specified = runtimeBase(option);
  const options = operation === 'affected' && option !== undefined ? ['--base', option] : [];
  if (audit) {
    options.push('--audit');
  }
  if (explain) {
    options.push('--explain');
  }
  const run = runnerFor(root, operation, options, specified, full);
  const config = readConfig(root);
  assert(!explain || config.runner === 'bun', '--explainはBun専用です');
  assert(!audit || config.runner === 'bun', '--auditはBun専用です');
  assert(!audit || !full, '--auditとREIN_FULLは併用できません');
  return { run, config, base: comparisonBase(root, config, specified) };
}

async function runOnChanged(root: string, args: string[]) {
  const { extensions, command, base, gitRoot } = changedRequest(args);
  const { run, base: comparison } = comparisonRun(root, 'changed', base);
  const { changedInRoot, prefix, gitRootPath } = await changesSince(root, comparison, true);
  const files = changedInRoot
    .filter(
      (path) =>
        (extensions === undefined || extensions.some((extension) => path.endsWith(extension))) &&
        isFile(join(root, path)),
    )
    .sort()
    .map((path) => (gitRoot ? `${prefix}${path}` : path))
    .map(notReadAsOption);
  showBase(comparison, files.length === 0);
  if (files.length === 0) {
    console.log(`変更したファイルがありません。コマンドを実行しません: ${command.join(' ')}`);
    return;
  }
  await Array.fromAsync(batches(files), async (batch) => {
    const shown = batch.slice(0, shownFilesPerRun);
    const rest = batch.length - shown.length;
    await run([...command, ...batch], {
      ...(gitRoot ? { cwd: gitRootPath } : {}),
      displayedArgv: [...command, ...shown, ...(rest > 0 ? [`…ほか${rest}件`] : [])],
    });
  });
}

function settledValue<T>(result: PromiseSettledResult<T>) {
  if (result.status === 'rejected') {
    throw result.reason;
  }
  return result.value;
}

const affectedOptions = new Set(['--', '--base', '--audit', '--explain']);

async function runAffected(root: string, args: string[]) {
  const option = baseOverride(args);
  const full = runtimeFull();
  const flags = { audit: args.includes('--audit'), explain: args.includes('--explain') };
  const { run, config, base } = comparisonRun(root, 'affected', option, full, flags);
  const { localFailedQuality, openVerified } = await import('./records.ts');
  const runTests =
    config.runner === 'bun' ? (await import('./bun.ts')).runBunTests : runVitestTests;
  const [collected, compared] = await Promise.allSettled([
    classification(root, config, run),
    affectedChanges(root, base, targetManager()),
  ]);
  const { quality } = settledValue(collected);
  const changes = settledValue(compared);
  const { changedInRootAndAncestorLockfiles: changed, otherChangedOutsideRoot } = changes;
  showBase(base);
  console.log(`quality候補: ${quality.length}件（全体checkではありません）`);
  const vitestMayReachFromOutsideRoot =
    config.runner === 'vitest' && otherChangedOutsideRoot.length > 0;
  let retry: string[] | undefined;
  if (!full && changed.length === 0 && !vitestMayReachFromOutsideRoot) {
    retry = config.runner === 'bun' ? localFailedQuality(root, quality) : [];
    assert(retry.length > 0, '変更なし: テストを実行しません');
  }
  assert(quality.length > 0, '候補0件: qualityがありません');
  if (config.prepare.length > 0) {
    await run(config.prepare);
  }
  const assurance = changed.filter((path) => isAssurance(path, config));
  if (assurance.length > 0) {
    console.log(
      `assuranceのテストファイルは、このコマンドの実行対象に選びません。全体checkとCIで実行します: ${assurance.join(', ')}`,
    );
  }
  const verified = openVerified(root, config.runner, changes, flags.audit);
  const ctx = {
    root,
    config,
    quality,
    changes,
    run,
    verified: verified.unchanged,
    fullRunRequested: full,
  };
  const outcome = await runTests(ctx, { retry, ...flags }, verified.start);
  assert(outcome.kind !== 'none', '変更なし: テストを実行しません');
  const action = verificationAction(outcome, flags.audit, full);
  if (action !== 'skip') {
    verified.save();
    if (action === 'saveAndConfirm') {
      confirmVerification(root, 'affected');
    }
  }
  if (flags.audit) {
    return;
  }
  if (outcome.kind === 'ran') {
    console.log('選択したqualityが成功しました。全体checkの成功ではありません');
    return;
  }
  const reasons: [string[], string][] = [
    [outcome.ignored, 'ignoredChangesに当たる変更'],
    [outcome.mutantsRecord, '壊し方の記録ファイルの変更'],
    [outcome.assurance, 'assuranceのテストファイルの変更'],
    [outcome.assuranceReach, 'assuranceのテストにしか届かない変更'],
    [outcome.verified, '全件で確かめた中身のままの変更'],
  ];
  const subjects = reasons.filter(([paths]) => paths.length > 0).map(([, label]) => label);
  console.log(`変更なし: ${subjects.join('と')}だけのため、テストを実行していません`);
}

function mutationRequest(args: string[]): MutationRequest {
  const usage = `mutationは「mutation <モジュール> [--with-assurance]」か「mutation <モジュール> --key <鍵> [--with-assurance]」か「mutation <モジュール> --compare <変更前のmutation.json> [--with-assurance]」の形で呼びます: ${args.join(' ')}`;
  const given = args.filter((arg) => arg !== '--');
  const [module, ...options] = given;
  const rest = options.filter((option) => option !== '--with-assurance');
  const withAssurance = rest.length < options.length;
  assert(
    module !== undefined && !module.startsWith('-') && options.length - rest.length <= 1,
    usage,
  );
  const [flag, key, ...extra] = rest;
  if (flag === undefined) {
    return { module, key: undefined, withAssurance };
  }
  assert(
    (flag === '--key' || flag === '--compare') &&
      key !== undefined &&
      key !== '' &&
      extra.length === 0,
    usage,
  );
  if (flag === '--compare') {
    return { module, compare: key, withAssurance };
  }
  return { module, key, withAssurance };
}

function reportMutation(report: MutationReport | KeyReport) {
  console.log(JSON.stringify(report, null, 2));
  if ('verdict' in report) {
    assert(
      report.unobserved === undefined,
      `既存のテストがこの壊し方を拾っているかを判定できませんでした（${report.unobserved}）: ${report.key}`,
    );
    assert(
      report.verdict !== 'survived' && report.verdict !== 'uncovered',
      `テストは、この壊し方を拾いません（${report.verdict}）: ${report.key}`,
    );
    if (report.verdict === 'error') {
      assert.fail(`壊し方を判定できませんでした: ${report.reason}`);
    }
    return;
  }
  if (report.comparison) {
    const { lost, uncertain } = report.comparison;
    assert(
      lost.length === 0,
      `以前検出した壊し方を${lost.length}件見逃しました。comparison.lostを確認してください`,
    );
    assert(
      uncertain.length === 0,
      `以前検出した壊し方のうち${uncertain.length}件は判定できません。comparison.uncertainを確認してください`,
    );
  }
  assert(
    report.errors.length === 0,
    `mutatorが判定を返さなかった壊し方が${report.errors.length}件あります。errorsのreasonを確かめてください`,
  );
  if (report.survived.length + report.uncovered.length === 0) {
    console.error(`テストをすり抜けた壊し方は0件です（時間切れ${report.timedOut.length}件）`);
  }
}

function runnerFor(
  root: string,
  operation: Operation,
  options: string[],
  specified?: RuntimeBase,
  full = false,
) {
  const envAssignmentsForRetry =
    (full ? `${fullVariable}=1 ` : '') +
    (specified?.from === 'environment' ? `${baseVariable}=${shellQuote(specified.ref)} ` : '');
  return commandRunner(envAssignmentsForRetry + retryCommand(root, operation, options));
}

const operations: Record<Operation | 'improve', (root: string, args: string[]) => Promise<void>> = {
  async classification(root, args) {
    const json = jsonRequested(args);
    const run = runnerFor(root, 'classification', json ? ['--json'] : []);
    const classes = await classification(root, readConfig(root), run);
    confirmVerification(root, 'classification');
    console.log(
      json
        ? JSON.stringify(classes, null, 2)
        : `分類: all ${classes.all.length}件、quality ${classes.quality.length}件、assurance ${classes.assurance.length}件（パスの一覧: ${retryCommand(root, 'classification', ['--json'])}）`,
    );
  },
  async affected(root, args) {
    if (args.includes('-h') || args.includes('--help')) {
      const manager = tryRead(targetManager);
      const usage = manager
        ? `${manager} run check:affected${argumentSeparator[manager]}`
        : 'rein affected (check:affected)';
      console.log(`使い方: ${usage} [オプション]

  -h, --help       この一覧を表示します
  --base <参照>    比較元を指定します（--base=<参照>も可）
  --audit          選択外のテストも実行し、選択漏れを調べます（Bun専用）
  --explain        テストを選んだ理由と所要時間を表示します（Bun専用）`);
      return;
    }
    for (const [index, arg] of args.entries()) {
      if (
        arg.startsWith('-') &&
        arg.length > 1 &&
        !affectedOptions.has(arg) &&
        !arg.startsWith('--base=')
      ) {
        assert.fail(
          args[index - 1] === '--base'
            ? `--baseに指定した参照をGitのcommitとして読めません: ${arg}`
            : `check:affectedの未対応のオプション: ${arg}`,
        );
      }
    }
    await runAffected(root, args);
  },
  changed: runOnChanged,
  async mutation(root, args) {
    const request = mutationRequest(args);
    const { mutation } = await import('./mutator.ts');
    const run = runnerFor(root, 'mutation', []);
    reportMutation(await mutation(root, run, request));
  },
  async improve(root, args) {
    const { improve } = await import('./improve.ts');
    const result = await improve(root, args, targetManager);
    if (result !== undefined) {
      console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
    }
  },
};

function isOperation(name: string | undefined): name is keyof typeof operations {
  return name !== undefined && Object.hasOwn(operations, name);
}

try {
  const [operation, ...args] = process.argv.slice(2);

  for (const output of [process.stdout, process.stderr]) {
    output.on('error', () => {});
  }
  assert(
    isOperation(operation),
    '操作はclassification・affected・changed・mutation・improveのいずれかです',
  );
  const root = process.cwd();

  await operations[operation](root, args);
} catch (error) {
  if (!(error instanceof FailureAlreadyReported)) {
    console.error(`rein未完了: ${errorMessage(error)}`);
  }
  process.exitCode = 1;
}
