import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { configExample, readConfig } from './config.ts';
import { gitRoot, inspect, inspectManaged } from './inspect.ts';
import { executionRuntime } from './installed.ts';
import { commandRunner, handleFailure } from './command.ts';
import { setupReinIgnore } from './installed.ts';
import { testTargets } from './test-targets.ts';
import { unreadInputs } from './unread-inputs.ts';
import { readObject, shellQuote, versionAtLeast } from './values.ts';
import { install, apply, feedbackExample, reconcileCommands } from './setup-apply.ts';
import { verify, compareTests } from './setup-verify.ts';

const minimumBun = '1.5.0';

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

const usage = `使い方: rein setup <操作> --repo <package.jsonがあるディレクトリの絶対パス> [引数]

操作:
  inspect   対象の構成とRein・Bunの実行先をJSONで表示します。ファイルは変更しません
  install   対象側で静的検査ツールの追加を選んだ場合だけ、指定した固定版を導入します
            --package <oxlint|oxfmt|fallow>@<バージョン>（複数指定可）
  apply     .rein/config.jsonを読み、package scriptsを設定します
            mutationを接続するとき、@mizchi/mutatorを固定バージョンで導入します
            --feedback-command <check:feedbackに設定する診断用コマンド>
            ${feedbackExample('bun')}
            --update  scriptsと.rein/.gitignoreの差分を表示します。--feedback-commandとは併用しません

  compare-tests  通常checkのBun実行と分類の一覧を照合します
                -- bun test [通常checkと同じ引数]

  test-targets  testGlobsに当たるファイルのうち、型検査とlintの対象の外のものをJSONで表示します。ファイルは変更しません
                --tsconfig <型検査が使うtsconfigの--repoからの相対パス>（複数指定可）
                --linter <oxlint|biome|eslint|bun>（bunはbun lint）
                --lint-path <lintのコマンドが検査するパスの--repoからの相対パス>（複数指定可、--linterと併用）

  tools  registryの公開日時から採用できる安定版の候補を新しい版から表示します
         --published <版をキー、公開日時を値とするJSONファイル> --before <待機期間を引いた日時。UTCか時差付き、当該日時を含む>

  verify  分類と全qualityの成功を確認し、各scriptで使ったReinとBunをsetupと照合して、実行環境と未観測の入力をJSONで表示します。テストの依存記録を更新します
          --codex  commitHookがfalseでなければreinのcommit前後のhookの有効化と承認も確認します

  unread-inputs  Gitが持つファイルと未追跡のファイルのうち、どのテストも読まず、設定にも当たらないものをJSONで表示します。ファイルは変更しません

導入前にpackage.jsonがあるディレクトリを起点に.rein/config.jsonを作成してください。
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

function applyCommand(root: string, feedback: string) {
  return [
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
      const { pkg: _pkg, manager: _manager, ...report } = inspect(repo, top);
      console.log(JSON.stringify({ ...report, reinRuntime: executionRuntime() }, null, 2));
    }),
    install: setupOperation(
      (repo) => install(repo, inspectManaged(repo, top), packages),
      '--package',
    ),
    apply: setupOperation(
      (repo) => apply(repo, inspectManaged(repo, top), feedback, applyCommand(repo, feedback)),
      '--feedback-command',
    ),
    'apply --update': setupOperation((repo) => {
      reconcileCommands(readConfig(repo), inspectManaged(repo, top).scripts);
      setupReinIgnore(repo, true);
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
    verify: setupOperation((repo) => verify(repo, top, values.has('--codex')), '--codex'),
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
  const top = gitRoot(root);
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
  handleFailure(error, 'setup-rein', 1);
}
