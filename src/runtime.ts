import { changesSince } from './git.ts';
import { packageScripts } from './inspect.ts';
import assert from 'node:assert/strict';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { runtimePath } from './installed.ts';
import type { PackageManager } from './installed.ts';
import { localFailedQuality } from './records.ts';
import { runBunTests } from './bun.ts';
import { runVitestTests } from './vitest.ts';
import {
  commandRunner,
  FailureAlreadyReported,
  reportedFailureExitCode,
  runMonitor,
} from './command.ts';
import { changesOutsideImprovement } from './mutation.ts';
import { openVerified } from './verified.ts';
import { mutation } from './mutator.ts';
import type { KeyReport, MutationReport, MutationRequest } from './mutator.ts';
import { errorMessage, optionValues, shellQuote } from './values.ts';

// 導入時に判定したpackage managerを、生成時のdefineで埋め込みます。
// 生成の時点では置き換え前の文字列なので、=== 'npm'のような比較は定数として畳まれ、導入後も偽のままになります。
// 値で分ける処理は、argumentSeparatorのように表を引きます。
declare const targetPackageManager: PackageManager;

type Operation = 'affected' | 'classification' | 'changed' | 'mutation';

// scriptの本文が、実行部のその操作を呼ぶか。実行部のパスは引用して書ける。
function callsOperation(script: unknown, operation: Operation) {
  return (
    typeof script === 'string' &&
    script
      .split(runtimePath)
      .slice(1)
      .some((rest) => new RegExp(`^["']?\\s+${operation}(\\s|$)`).test(rest))
  );
}

// npmは--の後の引数だけをscriptへ渡す。
const argumentSeparator: Record<PackageManager, string> = { bun: '', npm: ' --', pnpm: '' };

function directCommand() {
  return [basename(process.execPath), ...process.argv.slice(1)].map(shellQuote).join(' ');
}

function retryCommand(root: string, operation: Operation, options: string[]) {
  // mutationのscriptには既にモジュールが書かれていることがある。
  if (operation === 'mutation') {
    return directCommand();
  }
  if (operation === 'changed') {
    const name = process.env.npm_lifecycle_event ?? '';
    return callsOperation(packageScripts(root)[name], operation)
      ? `${targetPackageManager} run ${name}`
      : directCommand();
  }
  const scripts = packageScripts(root);
  const connected = `check:${operation}`;
  let name = connected;
  // 接続済みの名前を優先し、なければ実行中のscript、改名前の名前、宣言順に探す。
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
    ? argumentSeparator[targetPackageManager] + ' ' + options.map(shellQuote).join(' ')
    : '';
  return `${targetPackageManager} run ${name}${suffix}`;
}

// 実行時に指定した比較元は、出どころを添えて表示する。alwaysなら、設定と既定の規則で決めた比較元も表示する。
function showBase(base: ComparisonBase, always = false) {
  if (base.runtimeDisplayLabel !== undefined || always) {
    console.log(`比較元: ${base.ref}（${base.runtimeDisplayLabel ?? base.diagnosticSubject}）`);
  }
}

// affectedの引数から、この実行だけの比較元を読む。指定がなければundefinedを返す。
// --base以外の引数は読まない。hookが足すファイルのパスなどを、引数として受け取る導入先があるためである。
function baseOverride(args: string[]) {
  // scriptに書いた--baseより、実行時に足した--baseを優先する。
  const last = [...optionValues(args, '--base')].at(-1);
  if (!last) {
    // npmは、--の前に書いた--baseを自分の設定として読み、参照だけをscriptへ渡す。
    // 設定や外側のscriptから引き継いだだけのnpm_config_baseでは止めないよう、渡った引数がある場合に限る。
    assert(
      !(
        argumentSeparator[targetPackageManager] !== '' &&
        process.env.npm_config_base === 'true' &&
        args.length > 0
      ),
      `npmが--baseを自分の設定として読み、参照だけを渡しました（${args.join(' ')}）。check:affectedを呼ぶscriptを「npm run <script> -- --base <参照>」の形で直接呼んでください`,
    );
    return undefined;
  }
  const base = last.value;
  assert(base, `--baseには参照を指定してください: ${args.join(' ')}`);
  return base;
}

// classificationの引数から、件数の代わりにパスの一覧をJSONで出す指定を読む。
// pnpmは、script名の後に書いた--をそのまま渡す。
function jsonRequested(args: string[]) {
  assert(
    args.every((arg) => arg === '--' || arg === '--json'),
    `classificationの指定は--jsonだけです: ${args.join(' ')}`,
  );
  return args.includes('--json');
}

// --の前だけを補助の指定として検証し、後ろはコマンドの引数としてそのまま渡す。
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
    // parseArgsは、次が-で始まる--baseを、値のない指定として拒否する。
    const valueless = options.some(
      (option, index) => option === '--base' && (options[index + 1] ?? '-').startsWith('-'),
    );
    assert(!valueless, `--baseには参照を指定してください: ${options.join(' ')}`);
    assert.fail(
      `changedの指定は--ext <拡張子>と--base <参照>と--git-rootだけです: ${options.join(' ')}`,
    );
  }
  assert(values.base !== '', `--baseには参照を指定してください: ${options.join(' ')}`);
  // 複数の--extは、すべての拡張子を対象にする。
  const extensions = values.ext
    ?.flatMap((value) => value.split(','))
    .map((extension) => (extension.startsWith('.') ? extension : `.${extension}`));
  // どのパスにも当たらない指定は、lintを実行しないまま成功にする。globや空白を含む指定を受け取らない。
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

// 実行の表示に並べるファイルの数。
const shownFiles = 20;

// OSは、1回のコマンドに渡せる引数の長さを制限する（macOSは環境変数と合わせて1MiB）。
// パスの長さの合計が上限に届かないよう、分けて実行する。
const batchBytes = 100_000;

function* batches(files: string[]) {
  let batch: string[] = [];
  let size = 0;
  for (const file of files) {
    const length = Buffer.byteLength(file) + 1;
    if (batch.length && size + length > batchBytes) {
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

// 引数を検証してから環境の比較元を消費する。再実行の案内とGitには同じ指定を使う。
function comparisonRun(
  root: string,
  operation: 'changed' | 'affected',
  option?: string,
  full = false,
) {
  const specified = runtimeBase(option);
  const options = operation === 'affected' && option !== undefined ? ['--base', option] : [];
  const run = runnerFor(root, operation, options, specified, full);
  const config = readConfig(root);
  return { run, config, base: comparisonBase(root, config, specified) };
}

// 分岐点以降に変更した実在するファイルを、コマンドの引数に足して実行する。
// 対象が0件ならコマンドを実行しない。引数のないlintやformatterは、全ファイルを対象にするためである。
async function runOnChanged(root: string, args: string[]) {
  const { extensions, command, base, gitRoot } = changedRequest(args);
  const { run, base: comparison } = comparisonRun(root, 'changed', base);
  const { changedInRoot, prefix, gitRootPath } = await changesSince(root, comparison, true);
  const files = changedInRoot
    .filter(
      (path) =>
        (extensions === undefined || extensions.some((extension) => path.endsWith(extension))) &&
        // 作業ツリーで消しただけのファイルと、ディレクトリになったパスを除く。
        isFile(join(root, path)),
    )
    .sort()
    .map((path) => (gitRoot ? `${prefix}${path}` : path))
    // -で始まる名前を、コマンドがオプションとして読まないようにする。
    .map((path) => (path.startsWith('-') ? `./${path}` : path));
  // 対象が0件のときは、どの比較元で0件だったかを、指定がなくても表示する。
  // scriptの名前の後に足した--baseは、実行するコマンドへ渡り、比較元にならない。
  showBase(comparison, files.length === 0);
  if (files.length === 0) {
    console.log(`変更したファイルがありません。コマンドを実行しません: ${command.join(' ')}`);
    return;
  }
  for (const batch of batches(files)) {
    // 実行の表示に全パスを並べると、診断を読むエージェントの文脈を埋める。先頭だけを表示する。
    const shown = batch.slice(0, shownFiles);
    const rest = batch.length - shown.length;
    // 失敗した回で止め、実行の表示の順を保つため、並行に実行しません。
    // oxlint-disable-next-line no-await-in-loop
    await run([...command, ...batch], {
      ...(gitRoot ? { cwd: gitRootPath } : {}),
      displayedArgv: [...command, ...shown, ...(rest > 0 ? [`…ほか${rest}件`] : [])],
    });
  }
}

// 並行した処理の完了を待ち、呼び出し順に失敗を報告する。
function settledValue<T>(result: PromiseSettledResult<T>) {
  if (result.status === 'rejected') {
    throw result.reason;
  }
  return result.value;
}

async function affected(root: string, args: string[]) {
  const option = baseOverride(args);
  const full = runtimeFull();
  const { run, config, base } = comparisonRun(root, 'affected', option, full);
  const [collected, compared] = await Promise.allSettled([
    classification(root, config, run),
    affectedChanges(root, base, targetPackageManager),
  ]);
  // 両方失敗したときに診断が完了順で入れ替わらないよう、収集の診断を先に返します。
  const { quality } = settledValue(collected);
  const changes = settledValue(compared);
  const { changedInRootAndAncestorLockfiles: changed, otherChangedOutsideRoot } = changes;
  showBase(base);
  console.log(`quality候補: ${quality.length}件（全体checkではありません）`);
  // Vitestは外の変更からもテストへ届くため、届くかどうかを選択の後に判定します。
  let retry: string[] | undefined;
  if (
    !full &&
    changed.length === 0 &&
    !(config.runner === 'vitest' && otherChangedOutsideRoot.length > 0)
  ) {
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
  const verified = openVerified(root, changes);
  const execute = config.runner === 'bun' ? runBunTests : runVitestTests;
  const outcome = await execute(
    {
      root,
      config,
      quality,
      changes,
      run,
      verified: verified.unchanged,
      fullRunRequested: full,
    },
    retry,
  );
  assert(outcome.kind !== 'none', '変更なし: テストを実行しません');
  if (outcome.kind === 'ran') {
    if (outcome.full) {
      verified.save();
    }
    console.log('選択したqualityが成功しました。全体checkの成功ではありません');
    return;
  }
  // 影響しないと宣言した変更と、壊し方の記録ファイルと、このコマンドで実行しないassuranceの変更だけなら、実行するテストがないことは失敗ではありません。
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

// pnpmは、script名の後に書いた--をそのまま渡す。
function mutationRequest(args: string[]): MutationRequest | 'check-changes' {
  const usage = `mutationは「mutation <モジュール> [--with-assurance]」か「mutation <モジュール> --key <鍵> [--with-assurance]」か「mutation --check-changes」の形で呼びます: ${args.join(' ')}`;
  const given = args.filter((arg) => arg !== '--');
  if (given.includes('--check-changes')) {
    assert(given.length === 1, usage);
    return 'check-changes';
  }
  const [module, ...options] = given;
  const rest = options.filter((option) => option !== '--with-assurance');
  const withAssurance = rest.length < options.length;
  assert(
    module !== undefined && !module.startsWith('-') && options.length - rest.length <= 1,
    usage,
  );
  const [flag, key, ...extra] = rest;
  assert(flag === undefined || (flag === '--key' && key && extra.length === 0), usage);
  return { module, key, withAssurance };
}

function reportMutation(report: MutationReport | KeyReport) {
  console.log(JSON.stringify(report, null, 2));
  if ('verdict' in report) {
    assert(
      report.verdict !== 'survived' && report.verdict !== 'uncovered',
      `テストは、この壊し方を拾いません（${report.verdict}）: ${report.key}`,
    );
    if (report.verdict === 'error') {
      assert.fail(`壊し方を判定できませんでした: ${report.reason}`);
    }
    return;
  }
  assert(
    report.errors.length === 0,
    `mutatorが判定を返さなかった壊し方が${report.errors.length}件あります。errorsのreasonを確かめてください`,
  );
  if (report.survived.length + report.uncovered.length === 0) {
    console.error(`テストをすり抜けた壊し方は0件です（時間切れ${report.timedOut.length}件）`);
  }
}

// 再実行の案内を添えて、コマンドの実行部を作る。options、specified、fullは実行時の指定で、同じ指定で再実行できる形で足す。
function runnerFor(
  root: string,
  operation: Operation,
  options: string[],
  specified?: RuntimeBase,
  full = false,
) {
  // 環境変数で指定した全件の実行と比較元は、再実行の案内の先頭に同じ指定を付ける。
  const assignment =
    (full ? `${fullVariable}=1 ` : '') +
    (specified?.from === 'environment' ? `${baseVariable}=${shellQuote(specified.ref)} ` : '');
  return commandRunner(
    fileURLToPath(import.meta.url),
    assignment + retryCommand(root, operation, options),
  );
}

// 操作ごとに、引数を読んでから実行する。
const operations: Record<Operation, (root: string, args: string[]) => Promise<void>> = {
  // classificationは比較元を使わない。
  async classification(root, args) {
    const json = jsonRequested(args);
    const run = runnerFor(root, 'classification', json ? ['--json'] : []);
    const classes = await classification(root, readConfig(root), run);
    // 全体checkとCIは、成功するたびにこの出力を読む。パスの一覧は、求められたときだけ出す。
    console.log(
      json
        ? JSON.stringify(classes, null, 2)
        : `分類: all ${classes.all.length}件、quality ${classes.quality.length}件、assurance ${classes.assurance.length}件（パスの一覧: ${retryCommand(root, 'classification', ['--json'])}）`,
    );
  },
  affected,
  changed: runOnChanged,
  // 標準出力には一覧のJSONだけを書く。実行の表示と進み具合は、標準エラーへ書く。
  async mutation(root, args) {
    const request = mutationRequest(args);
    if (request === 'check-changes') {
      const outside = await changesOutsideImprovement(root, readConfig(root));
      assert(
        outside.length === 0,
        `改善の処理が変えてよいファイルの外の変更があります: ${outside.join(', ')}`,
      );
      console.error('改善の処理が変えてよいファイルの外の変更はありません');
      return;
    }
    const run = runnerFor(root, 'mutation', []);
    reportMutation(await mutation(root, readConfig(root), run, request));
  },
};

function isOperation(name: string | undefined): name is Operation {
  return name !== undefined && Object.hasOwn(operations, name);
}

try {
  const [operation, ...args] = process.argv.slice(2);
  if (operation === 'execute-child') {
    await runMonitor();
  } else {
    for (const output of [process.stdout, process.stderr]) {
      output.on('error', () => {
        process.exitCode = 1;
      });
    }
    assert(
      isOperation(operation),
      '操作はclassification・affected・changed・mutationのいずれかです',
    );
    await operations[operation](process.cwd(), args);
  }
} catch (error) {
  if (!(error instanceof FailureAlreadyReported)) {
    console.error(`rein未完了: ${errorMessage(error)}`);
  }
  // 監視プロセスは、診断を表示したことを、終了コードで起動した側へ伝える。
  process.exitCode = process.argv[2] === 'execute-child' ? reportedFailureExitCode : 1;
}
