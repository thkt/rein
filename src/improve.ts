import { initAstGrep } from './ast-grep.ts';
import assert from 'node:assert/strict';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { commandRunner } from './command.ts';
import { matchesAny, readConfig, repoPath } from './config.ts';
import { gitDirectory, gitText } from './git.ts';
import { localLint } from './local-lint.ts';
import { localTests, mutationItem } from './local-tests.ts';
import { diagnose } from './improve-diagnose.ts';
import { acceptMutation, withEdits } from './improve-files.ts';
import { checkFaults } from './faults.ts';
import { evaluateVerifications } from './verification.ts';
import { fingerprint, preservedVersion, retainedEvidence } from './verification-versions.ts';
import { speed } from './speed.ts';
import { measure } from './measure.ts';
import { probe } from './probe.ts';
import { packageScripts } from './inspect.ts';
import type { PackageManager } from './installed.ts';
import {
  hasKey,
  isPositiveInteger,
  assertRepoRelativePath,
  tryRead,
  assertObject,
  errorMessage,
  isRecord,
  nonblank,
  readJson,
  readObject,
} from './values.ts';

type Kind = 'tests' | 'lint';

const lintForm = 'local lint --count <集計> --items <例> --edits <差分> [--approve <approval>]';
const forms = {
  local:
    'local <tests|lint>（tests は --module <モジュール>... [--fault <定義>] または --session <ID> [--items <差分>]）',
  measure: 'measure <テスト> --before <退避したテスト>',
  faults: 'faults <定義.json> [--inspect | [--review] [--compare <比較元>]]',
  probe:
    'probe <テスト> [--fault <repeat|copy|output|value> [--at <行番号>]] [--filter <正規表現>] [--compare <比較元>] -- <子スクリプト> [引数...]',
  speed: 'speed <計画.json>',
  start: 'start speed',
  accept: 'accept --key <鍵> --reason <理由>',
  diagnose: 'diagnose <countの出力> --items <例ごとの結果>',
  verify: 'verify <モジュール> --key <鍵> [--items <差分>] [--session <ID>]',
  apply: 'apply lint --items <差分> -- <検査>',
  scan: 'scan --module <モジュール> [--timeout-ms <ミリ秒>]',
  count: 'count <収集結果> --items <指摘>',
  'ast-grep-init': 'ast-grep-init',
  body: 'body <tests|lint|review|report>（tests は --session <ID> も可）',
};

function usage(choices: string[]) {
  return `improveは${choices.map((form) => `「improve ${form}」`).join('か')}の形で呼びます`;
}

const allUsage = usage(Object.values(forms));

const diagnosisGuide =
  '候補ごとに提案・保留の理由を記し、各PRの修正前後と各許容例の出典、版、ファイルと位置の範囲、コマンド、期待と実際の結果を示す。取得・特定・実行できなかった項目は理由を記す';

const bodySections = {
  tests: {
    埋めた壊し方:
      '鍵、パスと行、規則、置換前後、追加テスト、--keyのverdict。Bunの追加故障は鍵なしでテスト位置、期待の根拠、置換、確認範囲、改善前後の正常版と故障版の結果',
    記録へ足した壊し方: '鍵、パスと行、置換前後、動作が変わらない理由',
    埋めていない壊し方:
      '鍵、パスと行、置換前後、見送った理由。Bunの追加故障は鍵なしでテスト位置、期待の根拠、置換、確認範囲、検出したテスト名か未確認の理由',
    飛ばしたモジュール: 'パス、失敗または時間切れの理由。errorsは鍵、パスと行、reason',
  },
  lint: {
    足した規則: '規則名、linterかast-grep、強さ、既存コードでの件数',
    元になった指摘: '規則ごとのPR番号、コメントURLかrevertのcommit',
    規則を確かめた結果: diagnosisGuide,
    閾値に届かない候補: '指摘とPR番号',
    表せなかった指摘: '指摘、PR番号、規則にしなかった理由',
  },
  review: {
    見直した規則: '規則名と追加したPR番号',
    判断と理由: '規則ごとの維持・限定・修正・撤回・保留の理由、参照PR、同じ指摘、抑制理由',
    変える前と後の診断の件数: '規則ごとに違反例、許容例、既存コードを比較',
    利用者に尋ねたいこと: '保留した規則の確認事項',
  },
  report: {
    見直した規則: '規則名、判断、理由、保留時の確認事項。未集計ならその理由',
    候補: '閾値に届かない指摘とPR番号。' + diagnosisGuide + '。未集計ならその理由',
    採らなかった指摘:
      'PR本文で未修正・不採用とされた指摘とPR番号。採用は利用者が判断。未集計ならその理由',
  },
};

function bodyTemplate(kind: keyof typeof bodySections, filled = new Map<string, string[]>()) {
  return Object.entries(bodySections[kind])
    .map(([heading, guide]) => {
      const content = filled.get(heading)?.join('\n') ?? `<${guide}。該当がなければ「なし」>`;
      return `## ${heading}\n\n${content}`;
    })
    .join('\n\n');
}

function records(value: unknown, message = '収集結果が配列ではありません') {
  assert(Array.isArray(value), message);
  return value.map((entry: unknown) => {
    assertObject(entry);
    return entry;
  });
}

function checkSpeedSetup(root: string) {
  const { runner, mutation } = readConfig(root);
  assert(runner === 'bun', 'テストの高速化にはBunの--explainと--auditが必要です');
  const scripts = packageScripts(root);
  assert(
    mutation && typeof scripts.mutation === 'string',
    '検出力を比較するにはmutationを接続してください',
  );
  assert(typeof scripts['check:affected'] === 'string', 'check:affectedを接続してください');
}

const speedSteps = [
  '手元の差分を保ち、外部投稿・commit・再委譲はしない。編集前の検査に失敗したら変更せず原因を報告する。',
  '差分があれば bun run check:affected --explain --audit。差分がなければ REIN_FULL=1 bun run check:affected --explain。指定範囲内の遅い1ファイルで重複する準備と並列化できるケースを調べる。共通のCLI起動が遅ければ単独計測し、本体が原因か根拠不足なら編集せず報告する。',
  '直接編集せず、checkout外の計画.jsonに {path,before,after,modules,probes,faults,heldOut} を書く。pathは対象テスト、beforeとafterは未コミット分を含む現状と提案の全文。modulesは対象本体パスの配列。probesはまとめるBun子プロセスごとの [子スクリプト, ...引数の先頭] の配列。',
  'faults と heldOut は各々 {module,from,to} の配列。候補を決めてから、選定に使わなかった故障を heldOut に用意する。既存入力の期待値だけで区別できる境界も試す。用意できない配列は [] として理由を報告する。',
  '実装・選択設定・検査内容を変えず、共有するのは不変の準備結果だけにする。並列数を増やす前に負荷と上限を示して利用者に確認する。許可を得たら、まず独立した2組を別々の一時領域で実行し、片方が失敗しても両方の後片付けを待って失敗を伝える。',
  'rein improve speed <計画.json> を実行し、全計測、標準変異、追加・選定外故障、子プロセスの前後結果と未確認範囲を報告する。失敗時は自動復元の結果を確認し、競合を上書きしない。',
];

function mutationList(stdout: string) {
  const report: unknown = tryRead((): unknown => JSON.parse(stdout));
  if (!isRecord(report)) {
    return undefined;
  }
  for (const name of ['survived', 'uncovered', 'timedOut', 'errors']) {
    const items = report[name];
    if (!Array.isArray(items) || !items.every((item: unknown) => mutationItem(item, name))) {
      return undefined;
    }
  }
  return report;
}

function checkModule(root: string, path: string) {
  assert(nonblank(path) && !path.startsWith('-'), 'モジュールのパスが不正です');
  assertRepoRelativePath(repoPath(root, path));
}

function runMutation(
  root: string,
  manager: PackageManager,
  args: string[],
  timeoutMs?: number,
  local = false,
  env = process.env,
) {
  const run = commandRunner('mutationを同じ引数で再実行');
  const prefix =
    manager === 'bun'
      ? ['bun', 'run', 'mutation']
      : [manager, '-s', 'run', 'mutation', ...(manager === 'npm' ? ['--'] : [])];
  return run([...prefix, ...args], {
    cwd: root,
    stdout: 'capture',
    allowFailure: true,
    timeoutMs,
    env: local ? { ...env, REIN_LOCAL_DETECTIONS: '1' } : env,
  });
}

async function scanModules(
  root: string,
  manager: PackageManager,
  modules: string[],
  timeoutMs: number | undefined,
) {
  for (const path of modules) {
    checkModule(root, path);
  }
  const results: { module: string; report: Record<string, unknown> }[] = [];
  const incomplete: { module: string; reason: string }[] = [];
  await Array.fromAsync(modules, async (module) => {
    const { stdout, code, signal, timedOut } = await runMutation(
      root,
      manager,
      [module],
      timeoutMs,
    );
    const report = mutationList(stdout);
    if (report) {
      results.push({ module, report });
    }
    if (timedOut) {
      incomplete.push({ module, reason: '時間切れ' });
    } else if (code !== 0) {
      incomplete.push({ module, reason: `終了${signal ?? code}` });
    } else if (!report) {
      incomplete.push({ module, reason: '一覧のJSONを読めません' });
    }
  });
  if (incomplete.length > 0) {
    process.exitCode = 1;
  }
  return { results, incomplete };
}

function prNumber(value: unknown) {
  assert(isPositiveInteger(value), 'PR番号は正の整数で指定してください');
  return value;
}

function diagnosisValue(_key: string, value: unknown, context?: { source?: string }) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    return value;
  }
  const source = context?.source;
  assert(source !== undefined, '診断入力の数値の原文が必要です');
  const [mantissa = '', exponent = '0'] = source.split(/e/i);
  const [whole = '', fraction = ''] = mantissa.split('.');
  const scale = fraction.length - Number(exponent);
  if (scale > 0 && /[1-9]/.test((whole + fraction).slice(-scale))) {
    return Number.NaN;
  }
  return value;
}

function readDiagnosisInput(label: 'count' | '--items', path: string) {
  try {
    const data: unknown = JSON.parse(readFileSync(path, 'utf8'), diagnosisValue);
    assertObject(data);
    return data;
  } catch (error) {
    throw new Error(`${label}（${path}）を読み込めないため保留します: ${errorMessage(error)}`, {
      cause: error,
    });
  }
}

function countFindings(source: Record<string, unknown>, items: unknown) {
  const known = new Set(records(source.pullRequests).map((pr) => prNumber(pr.number)));
  for (const revert of records(source.reverts)) {
    assert(Array.isArray(revert.pullRequests), 'revertのPR番号の配列が必要です');
    for (const number of revert.pullRequests) {
      known.add(prNumber(number));
    }
  }
  const groups = new Map<string, Set<number>>();
  for (const item of records(items, '指摘の配列が必要です')) {
    const { issue, pr } = item;
    assert(nonblank(issue), '指摘の名前が必要です');
    const number = prNumber(pr);
    assert(known.has(number), `収集結果にないPRです: ${number}`);
    groups.getOrInsertComputed(issue, () => new Set<number>()).add(number);
  }
  const counted = Array.from(groups, ([issue, prs]) => ({
    issue,
    prs: [...prs].sort((a, b) => a - b),
  }));
  return {
    rules: counted.filter(({ prs }) => prs.length >= 2),
    candidates: counted.filter(({ prs }) => prs.length === 1),
  };
}

function fileOutsideCheckout(root: string, bodyFile: string, option: string) {
  const top = realpathSync(gitText(root, ['rev-parse', '--show-toplevel']).replace(/\n$/, ''));
  const body = realpathSync(resolve(root, bodyFile));
  assert(
    relative(top, body).startsWith('..' + sep),
    `${option}はcheckoutの外に置いてください: ${bodyFile}`,
  );
  return body;
}

function localPlan(root: string, kind: Kind) {
  const scripts = packageScripts(root);
  assert(typeof scripts['check:feedback'] === 'string', 'check:feedbackを接続してください');
  const common = [
    'この担当だけで手元で完結する。外部取得・投稿・commit・別エージェント起動は禁止。以下のサブコマンドの先頭に rein improve を付ける。',
    '作業ファイルはcheckout外。差分は[{path,before,after}]の全文JSON（不在はnull）。着手時の差分を記録し、戻すときは今回の編集だけを取り除く。競合時は上書きせず報告。',
  ];
  if (kind === 'lint') {
    return {
      proceed: true,
      steps: [
        ...common,
        '提供されたcountの出力と原典を使う。収集結果と採用済みの修正依頼が提供された場合は[{issue,pr}]を作り ' +
          forms.count +
          '。資料不足なら補作せず不足を報告して保留。rulesだけを対象にする。',
        '原典で採用された指摘、修正前後の異なる版と移動先を確認し、修正前後を流用せず、似ているが正しい許容例を1件以上用意する。',
        '導入済みのast-grepで、sgconfig.ymlのast-grep/rules直下の単一yml規則（language: TypeScript、files/ignoresなし、severity: errorから開始）の差分を作る。他の検査は未対応のため保留。',
        lintForm +
          '。初回は--approveなし。例は{issue,rule,prs:[{pr,before,after}],valid:[許容例]}。ruleは規則ID。各例は{source,revision,path,start,end}。sourceは出典、revisionはローカルの完全なコミットSHA、自作の許容例はsourceを「自作」としrevisionの代わりにcodeに全文を書く。判断できない例はreasonを付けて保留。',
        '診断前に構文全体を囲む範囲を指定。pathはpackage相対の.ts、startとendは1始まりの{line,column}（UTF-16、終了を含まない）。',
        'reportとevidenceを報告。既存件数に応じてseverityの変更を求められたら差分を直して再検証。終了0でapprovalがあり、利用者が採用を希望するときだけ同じコマンドに --approve <approval> を追加。再検証とfeedbackの成否を報告する。',
      ],
    };
  }
  const { runner, mutation } = readConfig(root);
  assert(mutation && typeof scripts.mutation === 'string', 'mutationを接続してください');
  const session = crypto.randomUUID();
  const path = evidencePath(root, session);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '', { flag: 'wx' });
  return {
    proceed: true,
    session,
    complete: false,
    missing: ['module'],
    decisions: ['仕様と期待値の根拠', '関連テストの範囲と追加故障案'],
    steps: [
      ...common,
      '指定モジュールごとに仕様と関連テストを調べる。間接利用、子プロセス、検証を飛ばす条件も確認する。',
      ...(runner === 'bun'
        ? [
            '通常変異以外の故障案があれば {module,test:[関連テストのパス...],faults:[{from,to}]} を作る。置換が効くか分からない場合は未確認として報告する。',
          ]
        : []),
      'local tests --module <モジュール>（複数指定可）' +
        (runner === 'bun' ? '[--fault <定義.json>]' : ''),
      '--module 実行時のsessionを使う。手順表示時のIDは個別のverify・body tests用。見逃しのうち期待値が明確なものだけ local tests --session <ID> --items <差分> で試す。取り消し後は同じコマンドから--itemsを外す。',
      'resultとdelta、evidence、失敗時はreasonと復元結果を報告する。故障時の失敗名とログを読み、意図した理由で落ちたかを確認する。範囲や理由が不明なら改善に数えない。',
    ],
  };
}

function evidencePath(root: string, session: string) {
  assert(/^[a-f0-9-]{36}$/.test(session), 'sessionが不正です');
  return join(gitDirectory(root), 'rein', 'local-' + session + '.jsonl');
}

function evidenceEntries(path: string) {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const entry: unknown = JSON.parse(line);
      assertObject(entry);
      return entry;
    });
}

function changedTests(root: string) {
  const changed = gitText(root, [
    'diff',
    '--name-only',
    '--relative',
    '-z',
    '--no-renames',
    '--diff-filter=AM',
    'HEAD',
    '--',
    '.',
  ]);
  const added = gitText(root, ['ls-files', '--others', '--exclude-standard', '-z']);
  const { testGlobs } = readConfig(root);
  const tests = new Map<string, Buffer>();
  for (const path of (changed + added).split('\0')) {
    if (path && matchesAny(path, testGlobs) && lstatSync(join(root, path)).isFile()) {
      tests.set(path, readFileSync(join(root, path)));
    }
  }
  return tests;
}

function testSnapshot(root: string) {
  return Object.fromEntries(
    Array.from(changedTests(root), ([path, contents]) => [path, fingerprint(contents)]),
  );
}

function verificationDetails(report: Record<string, unknown>) {
  return mutationItem(report, 'verify')
    ? `${report.path}:${String(report.line)} ${report.rule} ${JSON.stringify(report.original)} → ${JSON.stringify(report.replacement)}`
    : '';
}

const reasons = {
  unobserved: '観測不能',
  failed: '検証失敗',
  existing: '既存テストで検出済み',
  unknown: '変更前の検出状況は未確認',
};

function verificationSections(entries: Record<string, unknown>[], tests: Map<string, Buffer>) {
  const filled = new Map<string, string[]>();
  const results = evaluateVerifications(entries, (path, version) =>
    retainedEvidence(tests.get(path), version),
  );
  for (const { module, key, history, files, valid, details } of results) {
    const id = `${module} ${key}`;
    const labels = history.map(({ verdict, reason }) =>
      reason ? `${verdict}（${reasons[reason]}）` : verdict,
    );
    const heading = files.length ? '埋めた壊し方' : '埋めていない壊し方';
    const line = [
      `- ${id}: ${labels.join(' → ')}`,
      details,
      ...files,
      valid ? '' : '編集の再確認が必要',
    ];
    filled.getOrInsertComputed(heading, () => []).push(line.filter(Boolean).join('、'));
  }
  return filled;
}

function applyLint(
  root: string,
  manager: PackageManager,
  items: string,
  command: string[],
  change?: unknown,
) {
  return withEdits(root, 'lint', fileOutsideCheckout(root, items, '--items'), async (edits) => {
    if (change !== undefined) {
      assert(
        isDeepStrictEqual(
          change,
          edits.map(({ path, before, after }) => ({ path, before, after })),
        ),
        '検証済みの差分と不一致',
      );
    }
    const run = commandRunner(
      change === undefined
        ? '差分と検査を確認してimprove apply lintを再実行'
        : '差分と検査を確認してimprove local lintを再実行',
    );
    async function check(argv: string[], message: string) {
      const { code, stdout } = await run(argv, {
        cwd: root,
        stdout: 'capture',
        allowFailure: true,
      });
      process.stderr.write(stdout);
      assert(code === 0, message);
    }
    await check(command, '規則の検査に失敗しました');
    const feedback = [manager, 'run', 'check:feedback'];
    if (!isDeepStrictEqual(command, feedback)) {
      await check(feedback, 'check:feedbackが通りません');
    }
    return { applied: true };
  });
}

async function verifyMutation(
  root: string,
  manager: PackageManager,
  module: string,
  key: string,
  items?: string,
  session?: string,
) {
  checkModule(root, module);
  if (session !== undefined && items !== undefined) {
    const prior = evidenceEntries(evidencePath(root, session)).findLast(
      (entry) => entry.module === module && entry.key === key,
    );
    assert(
      prior?.edited === false &&
        prior.unobserved === false &&
        (prior.verdict === 'survived' || prior.verdict === 'uncovered') &&
        isDeepStrictEqual(prior.snapshot, testSnapshot(root)),
      '同じsession・モジュール・鍵で、現在のテストの見逃しを--itemsなしで再確認してください',
    );
  }
  const verified = await withEdits(
    root,
    'tests',
    items === undefined ? undefined : fileOutsideCheckout(root, items, '--items'),
    async (edits) => {
      const paths = edits.map(({ path }) => path);
      const preserved = Object.fromEntries(
        edits.flatMap(({ path, before, after }) => {
          const version = preservedVersion(before, after);
          return version === undefined ? [] : [[path, version]];
        }),
      );
      const snapshot = testSnapshot(root);
      const { stdout, code } = await runMutation(root, manager, [module, '--key', key]);
      const report: unknown = JSON.parse(stdout);
      assertObject(report);
      assert(report.key === key && nonblank(report.verdict), '指定した鍵の判定を読めません');
      const detected = code === 0 && report.verdict === 'killed' && report.unobserved === undefined;
      if (!detected) {
        process.exitCode = 1;
      }
      return { report, detected, paths, snapshot, preserved };
    },
  );
  const { report, detected, paths } = verified;
  if (session !== undefined) {
    const entry = {
      module,
      key,
      verdict: report.verdict,
      detected,
      unobserved: report.unobserved !== undefined,
      edited: paths.length > 0,
      paths: detected ? paths : [],
      snapshot: verified.snapshot,
      preserved: verified.preserved,
      details: verificationDetails(report),
    };
    appendFileSync(evidencePath(root, session), JSON.stringify(entry) + '\n');
  }
  return report;
}

const isKind = (kind: string | undefined): kind is Kind => kind === 'tests' || kind === 'lint';

export function improve(root: string, args: string[], targetManager: () => PackageManager) {
  const separator = args.indexOf('--');
  const command = separator === -1 ? [] : args.slice(separator + 1);
  const { values: options, positionals } = parseArgs({
    args: separator === -1 ? args : args.slice(0, separator),
    allowPositionals: true,
    options: {
      local: { type: 'boolean' },
      session: { type: 'string' },
      at: { type: 'string' },
      filter: { type: 'string' },
      fault: { type: 'string' },
      before: { type: 'string' },
      compare: { type: 'string' },
      inspect: { type: 'boolean' },
      review: { type: 'boolean' },
      reason: { type: 'string' },
      key: { type: 'string' },
      'timeout-ms': { type: 'string' },
      count: { type: 'string' },
      edits: { type: 'string' },
      approve: { type: 'string' },
      items: { type: 'string' },
      module: { type: 'string', multiple: true },
    },
  });
  const [action = '', kind, ...rest] = positionals;
  assert(hasKey(forms, action), allUsage);
  const help = usage([forms[action]]);
  const takesCommand = action === 'apply' || action === 'probe';
  assert(rest.length === 0 && (takesCommand ? command.length > 0 : separator === -1), help);
  const only = (...allowed: (keyof typeof options)[]) =>
    Object.keys(options).every((option) => allowed.some((key) => key === option));

  if (action === 'diagnose') {
    const { items } = options;
    assert(only('items'), help);
    assert(nonblank(kind), 'countのパスが未指定または空のため保留します');
    assert(
      items !== undefined,
      `${help}。--itemsがないため保留します。合計件数だけでは各PRを検証できません`,
    );
    assert(nonblank(items), '--itemsのパスが空のため保留します');
    const result = diagnose(
      readDiagnosisInput('count', kind),
      readDiagnosisInput('--items', items),
    );
    if (result.severity === undefined) {
      process.exitCode = 1;
    }
    return result;
  }

  const { session } = options;
  if (session !== undefined && action !== 'local') {
    assert(action === 'verify' || (action === 'body' && kind === 'tests'), help);
    assert(existsSync(evidencePath(root, session)), 'local testsの記録がありません');
  }
  const manager = targetManager();

  const actions = {
    speed() {
      assert(nonblank(kind) && only(), help);
      checkSpeedSetup(root);
      return speed(root, fileOutsideCheckout(root, kind, '計画'), (argv) =>
        runMutation(root, manager, argv, undefined, true),
      );
    },
    measure() {
      assert(nonblank(kind) && nonblank(options.before) && only('before'), help);
      return measure(root, kind, fileOutsideCheckout(root, options.before, '--before'));
    },
    faults() {
      assert(nonblank(kind) && (only('compare', 'review') || only('inspect')), help);
      const mode = options.inspect === true ? 'inspect' : 'probe';
      return checkFaults(root, kind, options.compare, options.review === true ? 'review' : mode);
    },
    probe() {
      const { fault, compare } = options;
      assert(
        nonblank(kind) &&
          (fault === undefined ||
            fault === 'repeat' ||
            fault === 'copy' ||
            fault === 'output' ||
            fault === 'value') &&
          (options.at === undefined || (fault !== undefined && /^[1-9]\d*$/.test(options.at))) &&
          only('fault', 'compare', 'filter', 'at'),
        help,
      );
      return probe(root, kind, command, fault, compare, options.filter, options.at);
    },
    accept() {
      const { key, reason } = options;
      assert(
        kind === undefined && nonblank(key) && nonblank(reason) && only('key', 'reason'),
        help,
      );
      return acceptMutation(root, key, reason);
    },
    apply() {
      const { items } = options;
      assert(kind === 'lint' && nonblank(items) && only('items'), help);
      return applyLint(root, manager, items, command);
    },
    verify() {
      const { key, items } = options;
      assert(nonblank(kind) && nonblank(key) && only('key', 'items', 'session'), help);
      return verifyMutation(root, manager, kind, key, items, session);
    },
    scan() {
      const { module: modules = [], 'timeout-ms': limit } = options;
      assert(kind === undefined && modules.length > 0 && only('module', 'timeout-ms'), help);
      const timeoutMs = limit === undefined ? undefined : Number(limit);
      assert(
        timeoutMs === undefined || (isPositiveInteger(timeoutMs) && timeoutMs <= 2147483647),
        help,
      );
      return scanModules(root, manager, modules, timeoutMs);
    },
    count() {
      assert(nonblank(kind) && nonblank(options.items) && only('items', 'local'), help);
      return countFindings(readObject(kind), readJson(options.items));
    },
    'ast-grep-init'() {
      assert(kind === undefined && only(), help);
      return initAstGrep(root, manager);
    },
    body() {
      assert(hasKey(bodySections, kind) && only('session'), help);
      if (session === undefined) {
        return bodyTemplate(kind);
      }
      const entries = evidenceEntries(evidencePath(root, session));
      return bodyTemplate(kind, verificationSections(entries, changedTests(root)));
    },
    local() {
      assert(isKind(kind), help);
      if (only()) {
        return localPlan(root, kind);
      }
      if (kind === 'tests') {
        assert(session === undefined ? only('module', 'fault') : only('session', 'items'), help);
        const modules = options.module ?? [];
        for (const module of modules) {
          checkModule(root, module);
        }
        const id = session ?? crypto.randomUUID();
        return localTests(root, manager, {
          id,
          start: session === undefined,
          modules,
          file: evidencePath(root, id) + '.state',
          fault:
            options.fault === undefined
              ? undefined
              : fileOutsideCheckout(root, options.fault, '--fault'),
          items:
            options.items === undefined
              ? undefined
              : fileOutsideCheckout(root, options.items, '--items'),
          mutation: (argv, cwd = root, env) =>
            runMutation(cwd, manager, argv, undefined, true, env),
          snapshot: (cwd = root) => testSnapshot(cwd),
        });
      }

      const { count, items, edits, approve } = options;
      assert(
        only('count', 'items', 'edits', 'approve') &&
          nonblank(count) &&
          nonblank(items) &&
          nonblank(edits),
        lintForm,
      );
      const file = fileOutsideCheckout(root, edits, '--edits');
      const result = localLint(
        root,
        fileOutsideCheckout(root, count, '--count'),
        fileOutsideCheckout(root, items, '--items'),
        file,
      );
      if (result.approval === undefined) {
        process.exitCode = 1;
        return result;
      }
      if (approve === undefined) {
        return result;
      }
      assert(approve === result.approval, '検証結果が変わりました。適用を保留します');
      return applyLint(
        root,
        manager,
        file,
        [
          join(root, 'node_modules', '.bin', 'ast-grep'),
          'scan',
          '--filter',
          '^' + result.evidence.rule + '$',
        ],
        result.change,
      ).then(() => ({ ...result, applied: true }));
    },
    start() {
      assert(kind === 'speed' && only(), help);
      checkSpeedSetup(root);
      return { proceed: true, steps: speedSteps };
    },
  };

  return actions[action]();
}
