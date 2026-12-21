import { receiptStatus } from './setup-verification.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  writeFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { bunfigHasSettingsOutsideInstall } from './bunfig.ts';
import { fullVariable } from './changes.ts';
import { codexHooks } from './codex-hooks.ts';
import { classification } from './classification.ts';
import { configExample, readConfig } from './config.ts';
import type { FeedbackConfig } from './config.ts';
import { reportLegacyInstructions } from './agents.ts';
import pkg from '../package.json' with { type: 'json' };
import { gitRoot, inspect, inspectManaged } from './inspect.ts';
import type { ManagedInspection } from './inspect.ts';
import { callsOperation, executionRuntime, verificationPath } from './installed.ts';
import type { PackageManager } from './installed.ts';
import { readBunSuites } from './bun-report.ts';
import { commandRunner, FailureAlreadyReported } from './command.ts';
import { testTargets } from './test-targets.ts';
import { unreadInputs } from './unread-inputs.ts';
import {
  optionalObject,
  readObject,
  errorMessage,
  hasErrorCode,
  shellQuote,
  versionAtLeast,
} from './values.ts';

const minimumBun = '1.5.0';
const mutatorVersion = pkg.devDependencies['@mizchi/mutator'];

function publicationTime(value: unknown) {
  assert(
    typeof value === 'string' &&
      /T.*(Z|[+-]\d\d:\d\d)$/.test(value) &&
      Number.isFinite(Date.parse(value)),
    '公開日時と期限にはタイムゾーン付きの日時が必要です',
  );
  return Date.parse(value);
}

function toolVersions(path: string, before: string) {
  const cutoff = publicationTime(before);
  const versions = Object.entries(readObject(path))
    .filter(([version, time]) => /^\d+\.\d+\.\d+$/.test(version) && publicationTime(time) <= cutoff)
    .map(([version]) => version)
    .sort((a, b) => Bun.semver.order(b, a));
  assert(versions.length > 0, '期限までに公開された安定版がありません');
  console.log(JSON.stringify({ versions }));
}

function install(root: string, inspected: ManagedInspection, packages: string[]) {
  assert(packages.length > 0, '--package NAME@固定バージョンを指定してください');
  const installed = { ...inspected.dependencies, ...inspected.devDependencies };
  const requested = new Map<string, string>();
  for (const spec of packages) {
    const match = /^(oxlint|oxfmt|fallow)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(spec);
    assert(match, `自動導入はoxlint・oxfmt・fallowの固定バージョンだけに対応します: ${spec}`);
    const [, name = '', version] = match;
    assert(version !== undefined && version !== '');
    assert(
      !requested.has(name) || requested.get(name) === version,
      `複数のバージョンが指定されています: ${name}`,
    );
    const current = installed[name];
    assert(
      current === undefined || current === version,
      `既存のバージョンを置換しません: ${name}=${current}`,
    );
    requested.set(name, version);
  }
  const missing = [...requested].filter(([name]) => installed[name] === undefined);
  if (missing.length === 0) {
    console.log('指定した固定バージョンは導入済みです。変更しません');
    return;
  }
  addDevDependencies(root, inspected.packageManager, missing);
}

function addDevDependencies(
  root: string,
  packageManager: PackageManager,
  packages: [string, string][],
) {
  const specs = packages.map(([name, version]) => `${name}@${version}`);
  const pnpmWorkspaceRoot =
    packageManager === 'pnpm' && existsSync(join(root, 'pnpm-workspace.yaml'))
      ? ['--workspace-root']
      : [];
  const args = [
    ...{
      bun: ['add', '--dev', '--exact'],
      npm: ['install', '--save-dev', '--save-exact'],
      pnpm: ['add', '--save-dev', '--save-exact'],
    }[packageManager],
    ...pnpmWorkspaceRoot,
    ...specs,
  ];
  console.log(`導入: ${packageManager} ${args.join(' ')}`);
  const result = spawnSync(packageManager, args, { cwd: root, stdio: 'inherit' });
  assert(
    !result.error && result.status === 0,
    `依存導入未完了: ${specs.join(', ')}; ${String(result.error ?? result.signal ?? result.status)}。部分変更を保持しています。package.jsonとlockfileを確認してください`,
  );
  const after = inspect(root);
  assert(
    packages.every(([name, version]) => after.devDependencies[name] === version),
    '導入後のdevDependenciesが指定した固定バージョンと一致しません',
  );
  return after;
}

const mutator = '@mizchi/mutator';

function needsMutator(config: FeedbackConfig, inspected: ManagedInspection) {
  if (!config.mutation) {
    return false;
  }
  const declared = [inspected.devDependencies[mutator], inspected.dependencies[mutator]];
  const different = declared.find((version) => version !== undefined && version !== mutatorVersion);
  assert(
    different === undefined,
    `既存のバージョンを置換しません: ${mutator}=${different}。${mutatorVersion}にそろえるか、.rein.jsonのmutationをfalseにしてください`,
  );
  return declared.every((version) => version === undefined);
}

function reconcileCommands(
  config: FeedbackConfig,
  scripts: Record<string, string>,
  feedback?: string,
) {
  const commands: Record<string, string> = {};
  function propose(name: string, command: string) {
    commands[name] = command;
    const current = scripts[name];
    if (current === command) {
      return;
    }
    if (feedback === undefined) {
      console.log(
        `package.jsonは変更しません。差分: ${name}: ${current ?? '(未定義)'} → ${command}`,
      );
    } else {
      const optOut =
        name === 'mutation' ? '。.rein.jsonのmutationをfalseにすると、mutationを接続しません' : '';
      assert(current === undefined, `既存コマンドと衝突しています: ${name}${optOut}`);
    }
  }
  function connect(name: string, operation: string) {
    const command = 'rein ' + operation;
    const current = scripts[name];
    propose(name, callsOperation(current, operation) ? current : command);
  }
  connect('check:affected', 'affected');
  connect('check:classification', 'classification');
  if (config.mutation) {
    connect('mutation', 'mutation');
  }
  if (feedback !== undefined) {
    propose('check:feedback', feedback);
  } else if (scripts['check:feedback'] === undefined) {
    console.log('package.jsonは変更しません。差分: check:feedback: (未定義)');
  }
  return commands;
}

function feedbackExample(manager: PackageManager) {
  return `対象にある自動修正なしの静的検査の後にcheck:affectedを実行します。静的検査がない場合の例: --feedback-command '${manager} run check:affected'
            対象のlintとtypecheckを使う例: --feedback-command '${manager} run lint && ${manager} run typecheck && ${manager} run check:affected'`;
}

async function apply(root: string, inspected: ManagedInspection, feedback: string) {
  assert(
    feedback,
    `--feedback-commandに診断用コマンドを指定してください。\n${feedbackExample(inspected.packageManager)}`,
  );
  const config = readConfig(root);
  assert(
    !(config.runner === 'bun' && config.mutation && bunfigHasSettingsOutsideInstall(root)),
    'bunfig.tomlが[install]のほかの設定を持つため、mutationを接続できません。mutationは[install]だけのbunfig.tomlで動きます。テストが頼るpreloadは、bunfig.tomlの[test]から.rein.jsonのbunArgsへ、--preload=./<根からの相対パス>の形で移してください。移せなければ、.rein.jsonのmutationをfalseにしてください',
  );
  const retryCommand = [
    process.execPath,
    ...process.execArgv,
    import.meta.path,
    'apply',
    '--repo',
    root,
    '--feedback-command',
    feedback,
  ]
    .map(shellQuote)
    .join(' ');
  const run = commandRunner(retryCommand);
  await classification(root, config, run);
  const commands = reconcileCommands(config, inspected.scripts, feedback);

  const installMutator = needsMutator(config, inspected);
  const current = installMutator
    ? addDevDependencies(root, inspected.packageManager, [[mutator, mutatorVersion]])
    : inspected;
  const nextPackage = { ...current.pkg, scripts: { ...current.scripts, ...commands } };
  if (JSON.stringify(nextPackage) !== JSON.stringify(current.pkg)) {
    writeFileSync(join(root, 'package.json'), `${JSON.stringify(nextPackage, null, 2)}\n`);
  }
  console.log(JSON.stringify({ scripts: commands }));

  reportLegacyInstructions(root);
  console.log('package scriptsを設定しました');
  console.log(
    '導入したブランチでcheck:affectedとcheck:feedbackを実行し、check:affectedが全qualityで成功してassuranceを実行しないこと、check:feedbackが全段通ることを確かめてください',
  );
  if (config.mutation) {
    console.log(
      'mutationを接続しました。qualityが読むソースを1つ選び、mutation <そのパス>を実行して、一覧のJSONを読めることを確かめてください',
    );
  }
  console.log('静的検査・通常check・CIの接続は導入担当が完了してください');
}

function readJunit(report: string) {
  try {
    return readFileSync(report, 'utf8');
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) {
      assert.fail('比較のコマンドがJUnitを書かずに終わりました');
    }
    throw error;
  }
}

async function compareTests(root: string, argv: string[]) {
  assert(argv[0] === 'bun' && argv.includes('test'), '--の後にbun testのargvが必要です');
  const config = readConfig(root);
  assert(config.runner === 'bun', 'compare-testsはBunだけで使用できます');
  const run = commandRunner('rein setup compare-testsを同じ引数で再実行');
  const { all } = await classification(root, config, run);
  const temp = mkdtempSync(join(tmpdir(), 'rein-compare-'));
  try {
    const report = join(temp, 'junit.xml');
    await run([...argv, '--reporter=junit', '--reporter-outfile', report], {
      cwd: root,
      stdout: 'capture',
      allowFailure: true,
    });
    const { suites } = readBunSuites(readJunit(report), root);
    for (const [file, suite] of suites) {
      if (suite.attributes.tests === '0') {
        suites.delete(file);
      }
    }
    const listed = new Set(all);
    const missing = [...listed.difference(suites)];
    const extra = [...suites.keys()].filter((path) => !listed.has(path)).sort();
    console.log(JSON.stringify({ missing, extra }));
    process.exitCode = missing.length + extra.length === 0 ? 0 : 1;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

async function verifyProject(repo: string) {
  const { packageManager } = inspectManaged(repo);
  const runtime = executionRuntime();
  const run = commandRunner('rein setup verifyを同じ引数で再実行');
  async function check(script: 'check:classification' | 'check:affected' | 'check:feedback') {
    const operation = script === 'check:classification' ? 'classification' : 'affected';
    const directory = mkdtempSync(join(tmpdir(), 'rein-verify-'));
    try {
      const runtimeDir = join(directory, 'runtime');
      const { code, stdout } = await run([packageManager, 'run', script], {
        cwd: repo,
        stdout: 'capture',
        allowFailure: true,
        env: {
          ...process.env,
          REIN_VERIFY_DIR: directory,
          REIN_VERIFY_RUNTIME_DIR: runtimeDir,
          ...(operation === 'affected' ? { [fullVariable]: '1' } : {}),
        },
      });
      assert(code === 0, `${script}が失敗しました\n${stdout}`);
      const expected =
        operation === 'classification' ? '分類' : 'check:affectedによる全qualityの実行';
      const receipts = verificationPath(runtimeDir, repo, operation);
      const status = receiptStatus(
        existsSync(verificationPath(directory, repo, operation)),
        () => (existsSync(receipts) ? readdirSync(receipts) : []),
        (file) => readObject(join(receipts, file)),
        runtime,
      );
      assert(
        status !== 'legacy',
        `${script}で実行先を照合できません。旧版のReinまたは環境変数の引き継ぎ漏れがないか、対象とworkspaceのnode_modules/.bin、PATH、scriptsを確認してください`,
      );
      assert(
        status !== 'missing',
        `${script}は終了0でしたが、このpackageで${expected}を確認できません。package.jsonのscriptsと環境変数の引き継ぎを確認してください。reinの導入とPATHを確認してください`,
      );
      if (status !== 'verified') {
        assert.fail(
          `${script}で起動したReinまたはBunがsetupと異なります。対象のnode_modules/.binとPATHを確認してください。実行先: ${JSON.stringify(status.mismatch)}、期待: ${JSON.stringify(runtime)}`,
        );
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
  await check('check:classification');
  await check('check:affected');
  await check('check:feedback');
  return { reinRuntime: runtime, unreadInputs: await unreadInputs(repo, run) };
}

async function verify(repo: string, codex: boolean) {
  if (!codex || optionalObject(join(repo, '.rein.json'))?.commitHook === false) {
    console.log(JSON.stringify(await verifyProject(repo), null, 2));
    return;
  }
  let project;
  try {
    readConfig(repo);
    project = { projectPassed: true, ...(await verifyProject(repo)) };
  } catch (error) {
    project = { projectPassed: false, projectError: errorMessage(error) };
  }
  const hooks = await codexHooks(repo);
  console.log(JSON.stringify({ ...project, codexHooks: hooks }, null, 2));
  if (!project.projectPassed || !hooks.ready) {
    process.exitCode = 1;
  }
}

const usage = `使い方: rein setup <操作> --repo <package.jsonがあるディレクトリの絶対パス> [引数]

操作:
  inspect   対象の構成とRein・Bunの実行先をJSONで表示します。ファイルは変更しません
  install   対象側で静的検査ツールの追加を選んだ場合だけ、指定した固定版を導入します
            --package <oxlint|oxfmt|fallow>@<バージョン>（複数指定可）
  apply     .rein.jsonを読み、package scriptsを設定します
            mutationを接続するとき、@mizchi/mutatorを固定バージョンで導入します
            --feedback-command <check:feedbackに設定する診断用コマンド>
            ${feedbackExample('bun')}
            --update  現在のscriptsとの差分を表示します。--feedback-commandとは併用しません

  compare-tests  通常checkのBun実行と分類の一覧を照合します
                -- bun test [通常checkと同じ引数]

  test-targets  testGlobsに当たるファイルのうち、型検査とlintの対象の外のものをJSONで表示します。ファイルは変更しません
                --tsconfig <型検査が使うtsconfigの--repoからの相対パス>（複数指定可）
                --linter <oxlint|biome|eslint>
                --lint-path <lintのコマンドが検査するパスの--repoからの相対パス>（複数指定可、--linterと併用）

  tools  registryの公開日時から採用できる安定版の候補を新しい版から表示します
         --published <版をキー、公開日時を値とするJSONファイル> --before <待機期間を引いた日時。UTCか時差付き、当該日時を含む>

  verify  分類と全qualityの成功を確認し、各scriptで使ったReinとBunをsetupと照合して、実行環境と未観測の入力をJSONで表示します。テストの依存記録を更新します
          --codex  commitHookがfalseでなければreinのcommit前後のhookの有効化と承認も確認します

  unread-inputs  Gitが持つファイルと未追跡のファイルのうち、どのテストも読まず、設定にも当たらないものをJSONで表示します。ファイルは変更しません

導入前にpackage.jsonと同じ場所に.rein.jsonを作成してください。
${configExample}

共通:
  --repo <パス>   Git checkoutの中で、対象のpackage.jsonがあるディレクトリの絶対パス
  -h, --help      この一覧を表示します`;

const repeatable = new Set(['--package', '--tsconfig', '--lint-path']);

function parseOptions(args: string[]) {
  const values = new Map<string, string[]>();
  for (let i = 0; i < args.length; i += 1) {
    const key = args[i];
    assert(key !== undefined && key !== '', '空の引数は指定できません');
    assert(repeatable.has(key) || !values.has(key), `${key}が重複しています`);
    const supplied = values.getOrInsertComputed(key, () => []);
    if (key === '--update' || key === '--codex') {
      supplied.push('true');
    } else {
      const nextIsAnotherOption = args[i + 1]?.startsWith('-') === true;
      supplied.push(nextIsAnotherOption ? '' : (args[++i] ?? ''));
    }
  }
  return values;
}

function setupOperation(run: (repo: string) => void | Promise<void>, ...options: string[]) {
  return { run, options };
}

async function setup() {
  const argv = process.argv.slice(2);
  const separator = argv.indexOf('--');
  const options = separator < 0 ? argv : argv.slice(0, separator);
  if (options.some((arg) => arg === '--help' || arg === '-h')) {
    console.log(usage);
    process.exit(0);
  }
  const [name = '', ...args] = options;
  const values = parseOptions(args);
  const {
    '--repo': [root = ''] = [],
    '--feedback-command': [feedback = ''] = [],
    '--published': [published = ''] = [],
    '--before': [before = ''] = [],
    '--package': packages = [],
    '--tsconfig': tsconfigs = [],
    '--linter': [linter] = [],
    '--lint-path': lintPaths = [],
  } = Object.fromEntries(values);
  const operations: Record<string, ReturnType<typeof setupOperation>> = {
    inspect: setupOperation((repo) => {
      const { pkg: _pkg, manager: _manager, ...report } = inspect(repo);
      console.log(JSON.stringify({ ...report, reinRuntime: executionRuntime() }, null, 2));
    }),
    install: setupOperation((repo) => install(repo, inspectManaged(repo), packages), '--package'),
    apply: setupOperation(
      (repo) => apply(repo, inspectManaged(repo), feedback),
      '--feedback-command',
    ),
    'apply --update': setupOperation((repo) => {
      reconcileCommands(readConfig(repo), inspectManaged(repo).scripts);
      reportLegacyInstructions(repo);
    }),
    'compare-tests': setupOperation(
      (repo) => compareTests(repo, separator < 0 ? [] : argv.slice(separator + 1)),
      '--',
    ),
    'test-targets': setupOperation(
      (repo) =>
        testTargets(
          repo,
          { tsconfigs, linter, lintPaths },
          commandRunner('rein setup test-targetsを同じ引数で再実行'),
        ),
      '--tsconfig',
      '--linter',
      '--lint-path',
    ),
    tools: setupOperation(() => toolVersions(published, before), '--published', '--before'),
    verify: setupOperation((repo) => verify(repo, values.has('--codex')), '--codex'),
    'unread-inputs': setupOperation(async (repo) => {
      const run = commandRunner('rein setup unread-inputsを同じ引数で再実行');
      console.log(JSON.stringify(await unreadInputs(repo, run), null, 2));
    }),
  };
  const operation = name === 'apply' && values.delete('--update') ? 'apply --update' : name;
  const definition = Object.hasOwn(operations, operation) && operations[operation];
  assert(
    definition !== false && definition !== undefined,
    '操作はinspect・install・apply・compare-tests・test-targets・unread-inputs・verify・toolsです',
  );
  for (const [key, supplied] of values) {
    assert(
      key === '--repo' || definition.options.includes(key),
      `${operation}では${key}を指定できません`,
    );
    assert(
      supplied.every((value) => value.trim()),
      `${key}の値がありません`,
    );
  }
  assert(isAbsolute(root), '--repoにpackage.jsonがあるディレクトリの絶対パスが必要です');
  assert(separator < 0 || definition.options.includes('--'), `${operation}では--を指定できません`);
  gitRoot(root);
  const repo = realpathSync(root);
  assert(
    existsSync(join(repo, 'package.json')),
    '--repoはpackage.jsonがあるディレクトリを指定してください',
  );
  await definition.run(repo);
}

try {
  assert(
    versionAtLeast(process.versions.bun, minimumBun),
    `Bun ${minimumBun}以上で起動してください（現在: ${process.versions.bun ? `Bun ${process.versions.bun}` : `Node.js ${process.version}`}）`,
  );
  await setup();
} catch (error) {
  if (!(error instanceof FailureAlreadyReported)) {
    console.error(`setup-rein未完了: ${errorMessage(error)}`);
  }
  process.exitCode = 1;
}
