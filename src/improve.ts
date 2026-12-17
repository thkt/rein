import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual, parseArgs, promisify } from 'node:util';
import { commandRunner } from './command.ts';
import { matchesAny, readConfig, repoPath } from './config.ts';
import { gitDirectory, gitText } from './git.ts';
import { diagnose } from './improve-diagnose.ts';
import { acceptMutation, withEdits } from './improve-files.ts';
import {
  checkPullRequest,
  initAstGrep,
  lintCommands,
  pendingPath,
  preparePullRequest,
  requireSettled,
} from './improve-pr.ts';
import { checkFaults } from './faults.ts';
import { measure } from './measure.ts';
import { probe } from './probe.ts';
import { packageScripts } from './inspect.ts';
import type { PackageManager } from './installed.ts';
import {
  assertRepoRelativePath,
  tryRead,
  assertObject,
  errorMessage,
  hasErrorCode,
  isRecord,
  isStringArray,
  sha256,
  nonblank,
  readJson,
  readObject,
} from './values.ts';

const forms = {
  start: 'start <tests|lint>',
  local: 'local <tests|lint>',
  measure: 'measure <テスト> --before <退避したテスト>',
  faults: 'faults <定義.json> [--inspect | [--review] [--compare <比較元>]]',
  probe:
    'probe <テスト> [--fault <repeat|copy|output|value> [--at <行番号>]] [--filter <正規表現>] [--compare <比較元>] -- <子スクリプト> [引数...]',
  startSpeed: 'start speed',
  findings: 'findings',
  accept: 'accept --key <鍵> --reason <理由>',
  review: 'review <収集結果> --items <起点候補>',
  diagnose: 'diagnose <countの出力> --items <例ごとの結果>',
  verify: 'verify <モジュール> --key <鍵> [--items <差分>]',
  apply: 'apply lint --items <差分> -- <検査>',
  scan: 'scan --module <モジュール> [--timeout-ms <ミリ秒>]',
  count: 'count <収集結果> --items <指摘>',
  'ast-grep-init': 'ast-grep-init',
  body: 'body <tests|lint|review|report>',
  prTests: 'pr tests --title <題> --body-file <本文のファイル>',
  prLint: 'pr lint --title <題> --body-file <本文のファイル> [--path <自分で変えた設定>]...',
  runTests: 'run tests --module <pathspec> [--module <pathspec>]... -- <エージェントのコマンド>',
  runLint: 'run lint -- <エージェントのコマンド>',
  finish: 'finish tests --exit <0|1>',
  finishLint: 'finish lint --exit <0|1> --body-file <報告のファイル>',
};
function usage(action: string, kind: string | undefined) {
  const all = Object.values(forms);
  const matches = all.filter((form) => form.split(' ')[0] === action);
  const exact = matches.find((form) => form.split(' ')[1] === kind);
  const choices = matches.length ? matches : all;
  return `improveは${(exact === undefined ? choices : [exact]).map((form) => `「improve ${form}」`).join('か')}の形で呼びます`;
}

const branchPrefixes = { tests: 'rein/improve-tests-', lint: 'rein/improve-lint-' } as const;

type Kind = keyof typeof branchPrefixes;

const requiredScripts = { tests: 'mutation', lint: 'check:feedback' } as const;

const diagnosisGuide =
  '候補ごとに提案・保留の理由を記し、各PRの修正前後と各許容例の出典、版、ファイルと位置の範囲、コマンド、期待と実際の結果を示す。取得・特定・実行できなかった項目は理由を記す';

const bodySections = {
  tests: [
    [
      '埋めた壊し方',
      '鍵、パスと行、規則、置き換えの前後、足したテスト、--keyで確かめたverdict。Bunの追加故障は鍵なしでテストの位置・期待と根拠・置換・確認範囲・改善前後の正常版と故障版の結果',
    ],
    ['記録へ足した壊し方', '鍵、パスと行、置き換えの前後、動作が変わらない理由'],
    [
      '埋めていない壊し方',
      '鍵、パスと行、置き換えの前後、埋めなかった理由。Bunの追加故障は鍵なしでテストの位置・期待と根拠・置換・確認範囲・検出したテスト名か未確認の理由',
    ],
    [
      '飛ばしたモジュール',
      '未完了に数えたモジュールのパスと、mutationが非ゼロで終わった理由か、時間の上限で止めたこと。一覧のJSONのerrorsがあれば、各壊し方の鍵、パスと行、reason',
    ],
  ],
  lint: [
    [
      '足した規則',
      '規則の名前、表した道具（既存のlinterかast-grep）、強さ、既存のコードで当たった件数',
    ],
    ['元になった指摘', '規則ごとに、指摘が出たPRの番号と、コメントのURLか、revertのcommit'],
    ['規則を確かめた結果', diagnosisGuide],
    ['閾値に届かない候補', '指摘の中身と、指摘が出たPRの番号'],
    ['表せなかった指摘', '指摘の中身、指摘が出たPRの番号、規則にしなかった理由'],
  ],
  review: [
    ['見直した規則', '規則の名前と、規則を足したPRの番号'],
    [
      '判断と理由',
      '規則ごとの判断（維持、対象の限定、書き方の修正、撤回、保留）と理由。読んだPRの番号、同じ指摘、抑える指示とその理由',
    ],
    [
      '変える前と後の診断の件数',
      '限定、書き方の修正、撤回を提案する規則ごとに、違反の例、許容の例、既存のコードの診断の件数を、変える前と後で並べる',
    ],
    ['利用者に尋ねたいこと', '保留にした規則で、確かめたい点'],
  ],
  report: [
    [
      '見直した規則',
      '規則ごとに、規則の名前、判断、理由。保留では確かめたい点。中身を集める前に終わったら「<理由>のため数えていない」',
    ],
    ['候補', '閾値に届かない指摘の中身とPR番号。' + diagnosisGuide + '。未集計ならその理由'],
    [
      '採らなかった指摘',
      'PRの本文が直さなかった、または採らなかったと書いた指摘の中身と、指摘が出たPRの番号。規則にするかは利用者が決める。中身を集める前に終わったら「<理由>のため数えていない」',
    ],
  ],
} as const;

type BodyKind = keyof typeof bodySections;

const unfilledSection = (guide: string) => `<${guide}。該当がなければ「なし」>`;

function bodyTemplate(kind: BodyKind, filled: Record<string, string> = {}) {
  return bodySections[kind]
    .map(([heading, guide]) => `## ${heading}\n\n${filled[heading] ?? unfilledSection(guide)}`)
    .join('\n\n');
}

function bodyProblems(body: string, kind: BodyKind) {
  const lines = new Set(body.split(/\r?\n/).map((line) => line.trim()));
  return bodySections[kind].flatMap(([heading, guide]) => {
    if (!lines.has(`## ${heading}`)) {
      return [`「## ${heading}」の節がありません`];
    }
    return lines.has(unfilledSection(guide)) ? [`「## ${heading}」の節を埋めていません`] : [];
  });
}

function assertBodyFilled(body: string, kind: Kind) {
  const candidates: BodyKind[] = kind === 'tests' ? ['tests'] : ['lint', 'review'];
  const problems = candidates.map((candidate) => ({
    candidate,
    found: bodyProblems(body, candidate),
  }));
  assert(
    problems.some(({ found }) => found.length === 0),
    `PRの本文が「improve body」の雛形の節を持っていません\n${problems
      .map(({ candidate, found }) => `improve body ${candidate}: ${found.join('、')}`)
      .join('\n')}`,
  );
}

const outputLimit = 64 * 1024 * 1024;

const readPullRequestsAtOnce = 10;

const pullRequestsReadForFindings = 100;

const execute = promisify(execFile);

async function gh(root: string, args: string[]) {
  const { stdout } = await execute('gh', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: outputLimit,
  });
  return stdout;
}

async function ghJson(root: string, args: string[]): Promise<unknown> {
  return JSON.parse(await gh(root, args));
}

function records(value: unknown, message = 'ghの出力が配列ではありません') {
  assert(Array.isArray(value), message);
  return value.map((entry: unknown) => {
    assertObject(entry);
    return entry;
  });
}

const text = (value: unknown) => (typeof value === 'string' ? value : '');

const login = (value: unknown) => (isRecord(value) ? text(value.login) : '');

async function defaultBranch(root: string) {
  const args = ['repo', 'view', '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name'];
  return (await gh(root, args)).trim();
}

function speedPlan(root: string) {
  const { runner, mutation } = readConfig(root);
  assert(runner === 'bun', 'テストの高速化にはBunの--explainと--auditが必要です');
  const scripts = packageScripts(root);
  assert(
    mutation && typeof scripts.mutation === 'string',
    '検出力を比較するにはmutationを接続してください',
  );
  assert(typeof scripts['check:affected'] === 'string', 'check:affectedを接続してください');
  return {
    proceed: true,
    steps: [
      'ローカルでテストの重複した準備を減らすか、独立したケースを並列に実行する。既存の差分を保ち、commit・PRは作らない。編集前に失敗したら変更せず原因を報告する。',
      '差分があれば bun run check:affected --explain --audit。差分がなければ REIN_FULL=1 bun run check:affected --explain。指定範囲で時間のかかる1ファイルを読み、重複する準備、独立したケース、検査対象の実装を特定する。複数のテストで同じCLI起動が遅い場合は、起動時の処理を単独で測る。本体に原因があれば本体を編集せず、根拠と改善案を報告して止める。根拠がなければ変更しない。',
      '対象テストを単独で実行して成功を確認し、編集前の作業ファイルをcheckout外に退避する。テスト対象の本体ごとに bun run mutation <モジュール> が成功した直後に .rein-records/mutator/report/mutation.json を別々に退避する。子プロセス内の本体で全件が未到達なら、導入先の故障定義がある場合だけ rein improve faults <定義.json> の標準出力をcheckout外に保存して代用する。検出済みの故障が0件なら編集しない。',
      'Bun の子プロセスをまとめる前に rein improve probe <テスト> -- <子スクリプト> [引数の先頭...] の標準出力をcheckout外に保存する。編集後は -- の前に --compare <保存先> を追加して失敗するテスト名を照合する。追えない条件は一時コピーで比べる。',
      '実装・選択設定・検査内容を変えず、共有するのは不変の準備結果だけにする。並列数を増やす前に負荷と上限を示して利用者に確認する。許可を得たら、まず独立した2組を別々の一時領域で実行し、片方が失敗しても両方の後片付けを待って失敗を伝える。',
      '編集後は rein improve measure <テスト> --before <退避したテスト> の各回を確認し、bun run check:affected --explain --audit、本体ごとの bun run mutation <モジュール> --compare <退避したファイル> を行う。代用した本体は improve faults <定義.json> --compare <保存先> で照合し、標準検査の未到達件数と分けて報告する。',
      '編集後の通常検査の失敗、テスト名や結果の不一致、見逃し、判定不能、必要な検査の未実施があれば自分の変更だけを戻す。中央値に加えて各組の差を見る。短縮が不明確なら同条件でもう一度だけ交互に測り、全計測を含めて判断する。それでもばらつきに埋もれる場合は戻す。前後の中央値、実行件数、再検出・見逃し・判定不能の件数と未確認範囲を報告する。',
    ],
  };
}

async function start(root: string, kind: Kind, manager: PackageManager) {
  requireSettled(root);
  const script = requiredScripts[kind];
  assert(
    typeof packageScripts(root)[script] === 'string',
    `package.jsonのscriptsに${script}がありません`,
  );
  const changed = gitText(root, ['status', '--porcelain']);
  assert(changed === '', `作業ツリーに変更があります\n${changed}`);
  await gh(root, ['auth', 'status']);
  const args = ['pr', 'list', '--state', 'open', '--limit', '1000', '--json', 'headRefName'];
  const open = await ghJson(root, args);
  const openPullRequests = records(open)
    .map((pullRequest) => text(pullRequest.headRefName))
    .filter((branch) => Object.values(branchPrefixes).some((prefix) => branch.startsWith(prefix)));
  if (openPullRequests.length > 0) {
    return { proceed: false as const, openPullRequests };
  }
  const { checkFeedback, astGrep } = lintCommands[manager];
  const steps = improvementSteps(kind, readConfig(root).runner === 'bun');
  const path = evidencePath(root, kind);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '');
  return kind === 'lint'
    ? { proceed: true as const, steps, commands: { checkFeedback, astGrep } }
    : { proceed: true as const, steps };
}

async function pullRequestDetails(root: string, number: number) {
  const [viewed, reviewComments] = await Promise.all([
    ghJson(root, ['pr', 'view', String(number), '--json', 'body,reviews,comments,files']),
    gh(root, [
      'api',
      '--paginate',
      `repos/{owner}/{repo}/pulls/${number}/comments`,
      '--jq',
      '.[] | {author: .user.login, body, path, line, url: .html_url}',
    ]),
  ]);
  assertObject(viewed);
  return {
    body: text(viewed.body),
    reviews: records(viewed.reviews).map((review) => ({
      author: login(review.author),
      state: text(review.state),
      body: text(review.body),
    })),
    comments: records(viewed.comments).map((comment) => ({
      author: login(comment.author),
      body: text(comment.body),
      url: text(comment.url),
    })),
    reviewComments: reviewComments
      .split('\n')
      .filter(Boolean)
      .map((line): unknown => JSON.parse(line)),
    files: records(viewed.files).map((file) => text(file.path)),
  };
}

async function inBatches<Item, Result>(
  items: Item[],
  read: (item: Item) => Promise<Result>,
): Promise<Result[]> {
  function* batches() {
    for (let index = 0; index < items.length; index += readPullRequestsAtOnce) {
      yield items.slice(index, index + readPullRequestsAtOnce);
    }
  }
  const results = await Array.fromAsync(batches(), (batch) => Promise.all(batch.map(read)));
  return results.flat();
}

function revertsSince(root: string, since: string) {
  return gitText(root, [
    'log',
    `--since=${since}`,
    '--format=%H%x00%s%x00%b%x01',
    '--grep=^Revert "',
    'HEAD',
  ])
    .split('\u0001')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [commit = '', subject = '', body = ''] = entry.split('\0');
      return {
        commit,
        subject,
        reverted: /This reverts commit ([0-9a-f]{7,64})/.exec(body)?.[1],
        body: body.trim(),
      };
    });
}

async function findings(root: string) {
  const base = await defaultBranch(root);
  const listed = await ghJson(root, [
    'pr',
    'list',
    '--state',
    'merged',
    '--base',
    base,
    '--limit',
    '1000',
    '--json',
    'number,mergedAt,headRefName',
  ]);
  const merged = records(listed)
    .map((pullRequest) => ({
      number: Number(pullRequest.number),
      mergedAt: text(pullRequest.mergedAt),
      headRefName: text(pullRequest.headRefName),
    }))
    .sort((a, b) => b.mergedAt.localeCompare(a.mergedAt));
  const read = merged.slice(0, pullRequestsReadForFindings);
  const pullRequests = await inBatches(read, async (pullRequest) => ({
    ...pullRequest,
    ...(await pullRequestDetails(root, pullRequest.number)),
  }));
  const oldest = read.at(-1);
  const reverts = await inBatches(
    oldest ? revertsSince(root, oldest.mergedAt) : [],
    async (revert) => {
      const found =
        revert.reverted === undefined
          ? []
          : await ghJson(root, [
              'pr',
              'list',
              '--state',
              'merged',
              '--search',
              revert.reverted,
              '--json',
              'number',
            ]);
      return {
        ...revert,
        pullRequests: records(found).map((pullRequest) => Number(pullRequest.number)),
      };
    },
  );
  return { merged, pullRequests, reverts };
}

function reviewOrigins(source: Record<string, unknown>, items: unknown) {
  const merged = records(source.merged).map(({ number, headRefName, mergedAt }) => {
    assert(
      nonblank(headRefName) && nonblank(mergedAt) && Number.isFinite(Date.parse(mergedAt)),
      'mergeしたPRの情報が不足しています',
    );
    return { number: prNumber(number), headRefName, time: Date.parse(mergedAt) };
  });
  const origins = new Map<string, (typeof merged)[number]>();
  for (const { rule, pr } of records(items, '起点候補の配列が必要です')) {
    assert(nonblank(rule), '規則名が必要です');
    const candidate = merged.find((entry) => entry.number === pr);
    assert(
      candidate !== undefined && candidate.headRefName.startsWith(branchPrefixes.lint),
      `改善のPRを確認できません: ${String(pr)}`,
    );
    const previous = origins.get(rule);
    if (!previous || previous.time < candidate.time) {
      origins.set(rule, candidate);
    }
  }
  return Array.from(origins, ([rule, origin]) => ({
    rule,
    origin: origin.number,
    prs: merged.filter((entry) => entry.time > origin.time).map((entry) => entry.number),
  }));
}

function mutationItem(item: unknown, name: string) {
  return (
    isRecord(item) &&
    nonblank(item.key) &&
    nonblank(item.path) &&
    Number.isSafeInteger(item.line) &&
    nonblank(item.rule) &&
    typeof item.original === 'string' &&
    typeof item.replacement === 'string' &&
    (name !== 'errors' || nonblank(item.reason))
  );
}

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

function runMutation(root: string, manager: PackageManager, args: string[], timeoutMs?: number) {
  const run = commandRunner('mutationを同じ引数で再実行');
  const prefix =
    manager === 'bun'
      ? ['bun', 'run', 'mutation']
      : [manager, '-s', 'run', 'mutation', ...(manager === 'npm' ? ['--'] : [])];
  return run([...prefix, ...args], { cwd: root, stdout: 'capture', allowFailure: true, timeoutMs });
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
  assert(
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0,
    'PR番号は正の整数で指定してください',
  );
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
    const prs = groups.get(issue) ?? new Set<number>();
    prs.add(number);
    groups.set(issue, prs);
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

type PullRequest = { title: string; bodyFile: string; paths: string[] };

function fileOutsideCheckout(root: string, bodyFile: string, option = '--body-file') {
  const top = realpathSync(gitText(root, ['rev-parse', '--show-toplevel']).replace(/\n$/, ''));
  const body = realpathSync(resolve(root, bodyFile));
  assert(
    relative(top, body).startsWith('..' + sep),
    `${option}はcheckoutの外に置いてください: ${bodyFile}`,
  );
  return body;
}

async function existingDraft(root: string, branch: string, base: string, commit: string) {
  const matches = records(
    await ghJson(root, [
      'pr',
      'list',
      '--head',
      branch,
      '--state',
      'all',
      '--json',
      'headRefName,headRefOid,baseRefName,isDraft,isCrossRepository,state,url',
    ]),
  );
  if (matches.length === 0) {
    return undefined;
  }
  const [pr] = matches;
  assert(
    matches.length === 1 &&
      pr &&
      pr.headRefName === branch &&
      pr.headRefOid === commit &&
      pr.baseRefName === base &&
      pr.isDraft === true &&
      pr.isCrossRepository === false &&
      pr.state === 'OPEN' &&
      nonblank(pr.url),
    '既存PRが再開するdraft PRと一致しません',
  );
  return pr.url;
}

async function openPullRequest(
  root: string,
  kind: Kind,
  manager: PackageManager,
  { title, bodyFile, paths }: PullRequest,
) {
  const body = fileOutsideCheckout(root, bodyFile);
  const bodyText = readFileSync(body, 'utf8');
  assertBodyFilled(bodyText, kind);
  if (!existsSync(pendingPath(root))) {
    await checkPullRequest(root, kind, manager, paths);
  }
  const base = await defaultBranch(root);
  const { path, branch, commit, resuming, needsPush } = preparePullRequest(
    root,
    branchPrefixes[kind],
    title,
    [base, bodyText, ...paths],
  );
  const existing = resuming ? await existingDraft(root, branch, base, commit) : undefined;
  if (needsPush) {
    assert(existing === undefined, '既存PRのbranchがoriginにありません');
    gitText(root, ['push', '--set-upstream', 'origin', branch]);
  }
  assert(readFileSync(body, 'utf8') === bodyText, 'PRの本文が変わりました');
  const url =
    existing ??
    (await gh(root, [
      'pr',
      'create',
      '--draft',
      '--base',
      base,
      '--head',
      branch,
      '--title',
      title,
      '--body-file',
      body,
    ]));
  assert(nonblank(url), 'PRのURLを取得できません');
  rmSync(path);
  return { branch, url: url.trim() };
}

const additionalFaultSteps = [
  'scanで生き残りが0件でも指定モジュールごとに関連テストを読む。収集一覧、依存設定、間接利用や子プロセスも調べる。例外時のreturnや条件付き検証がどんな故障を見逃し得るか、テストの位置と仕様上の期待を根拠に示す。期待未定や選択用fixtureは変更しない。通常の変異で再現できれば上の手順を使う。',
  'それ以外は故障ごとに {test, module, faults:[{from,to}]} を用意。製品を直接変えず、testだけを替えて全関連ファイルで faults <定義.json> --inspect を実行。requestとresultsを保存し、失敗ログも読む。',
  '別ファイルを含め一つでも意図した故障で落ちれば検出済み。ファイルとテスト名を示し変更しない。実測だけで見逃しとしない。モックや生成物で置換が効いたか不明、CIによる挙動の違い、範囲不足、通常版の失敗、注入不能、実行エラー、失敗理由不明なら未確認として理由を示し変更しない。',
  '全範囲で正常版と故障版が通った場合だけ見逃し。対象テストを改善し、最終版で全範囲を同じ定義で再検査。requestの一致、正常版の成功と同じ故障による失敗を確認できなければ自分の変更を戻す。',
  '追加故障のために編集したテストが検出していた通常変異も、最終版で鍵ごとにverifyを--itemsなしで再実行。検出を失ったら今回の編集を戻して再検査。body testsで最終版の根拠を確認し、特定できないものは埋めた扱いにしない。',
  '追加故障に鍵や受容記録は作らない。位置・期待と根拠・置換・確認範囲・判定・改善前後の両版の結果を報告。body testsでは改善を「埋めた壊し方」、見送りを「埋めていない壊し方」に追記。',
];

const diagnosisSteps = [
  '原典で各PRの採用された指摘と修正、前後の版と対応箇所を確認する。修正前後は別の版を指定し、移動先も確認。修正前後を流用せず似ているが正しい許容例を1件以上用意。',
  '診断前に対象の構文全体を囲む範囲を指定し、診断に合わせて狭めない。全例と既存コードに同じ規則・設定を適用し、実測した既存件数を渡す。',
  '--itemsは{issue,rule,existing,prs:[{pr,before,after}],valid:[許容例]}。issueは指摘名、ruleは規則ID、existingは既存の診断件数。prsは根拠PR番号ごとに1組。',
  '各例は{source,revision,path,start,end,rule,command,status:"ok",diagnostics:[{rule,path,line,column}]}。sourceは出典、revisionは完全なコミットSHA（40桁。自作の許容例はsourceを「自作」、revisionを入力コードのSHA-256）。',
  'pathはリポジトリ相対。startとendは{line,column}で開始を含み終了を含まない。診断は開始位置を記す。行と列は1始まり、列はUTF-16コード単位。同じ版・同じファイルの範囲を重ねない。',
  '実行完了時だけstatusをokとし、診断なしならdiagnosticsは[]。版の取得不能・対応箇所不明・未実行・実行失敗はstatusをfailedとしreasonに理由を記す。仕様判断や実行時確認が必要なら結果があってもreasonを付けて保留。',
  forms.diagnose,
  '候補や規則を変えたら再検証し、最新の判定が終了0でseverityを返した候補だけを提案。採用は利用者が決める。',
];

function localPlan(root: string, kind: Kind, manager: PackageManager) {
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
          ' --local。資料不足なら補作せず不足を報告して保留。rulesだけを対象にする。',
        '既存のlintを使い、規則案はcheckout外で試す。候補ごとに最新のcountの出力全体を加工せずに渡す。',
        ...diagnosisSteps,
        '誤検出・見逃し・未確認は保留。提案があり利用者が適用を希望するときだけ、検証した設定を次で適用。検査には規則の検査コマンドを指定。失敗した案は採用しない。',
        forms.apply,
        'diagnoseのreportと適用・検査の成否を報告。' + diagnosisGuide,
      ],
    };
  }
  const { runner, mutation } = readConfig(root);
  assert(mutation && typeof scripts.mutation === 'string', 'mutationを接続してください');
  const session = crypto.randomUUID();
  const path = evidencePath(root, kind, session);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '', { flag: 'wx' });
  return {
    proceed: true,
    session,
    steps: [
      ...common,
      forms.scan,
      '非ゼロでもresultsを読み、incomplete・errors・timedOut・観測不能は未確認として理由を報告。survived・uncoveredは編集前に必ず--itemsなしで次を実行し、見逃しを記録。検出済みなら変更しない。',
      forms.verify + ' --session ' + session,
      'すべてのverifyに同じ--sessionを付ける。仕様が明確な見逃しだけ、製品を変えず独立した期待値のテストを--itemsで渡す。テスト変更後や差分が自動で戻った後の再試行でも、先に--itemsなしで見逃しを再確認する。',
      ...(runner === 'bun' ? additionalFaultSteps : []),
      '最終版と取り消し後に影響する鍵を--itemsなしで再検査。以前の検出を失うか ' +
        lintCommands[manager].checkFeedback +
        ' が失敗したら今回の編集を戻して再確認する。',
      'body tests --session ' + session,
      '上の報告を補完し、最終差分に残る編集と有効な再検出だけを改善の根拠にする。取り消し・未確認・検査結果も報告する。',
    ],
  };
}

function improvementSteps(kind: Kind, bun: boolean) {
  const steps =
    kind === 'tests'
      ? [
          forms.scan,
          '非ゼロでもresultsを調べ、incomplete・errorsは報告。survived・uncoveredのchildProcessは先に差分なしで再検査。検出済み・観測不能は理由を残す。',
          forms.verify,
          '製品を変えず独立した期待値で境界を検査。未検出の再試行は1回。同等・無価値な変異だけ理由付きで受容。',
          forms.accept,
          ...(bun ? additionalFaultSteps : []),
          '追加故障を含め検出・記録を追加した場合のみ: body tests → ' + forms.prTests,
          forms.finish,
        ]
      : [
          forms.findings,
          'mergedのrein/improve-lint-*で現役の規則を[{rule,pr}]にし、prsの差分と議論を確認。誤検知は限定、再発は修正か撤回、不明は保留。変更時は診断の前後をbody reviewに記し新規集計を省く。',
          forms.review,
          '採用された機械判定可能な修正依頼だけを[{issue,pr}]にまとめる。revertは元PRへ。未採用・主観・bot・CIは除外。',
          forms.count,
          'rulesのみ。既存lint優先、型依存は型認識lint限定。他は必要ならast-grep-init。最新のcountの出力全体を加工せず、rulesの候補ごとに1回ずつdiagnoseに渡す。',
          ...diagnosisSteps,
          'body lintとbody reportにはdiagnoseのreportを転記。' +
            diagnosisGuide +
            '。全候補を保留したら提案PRを作らず見送り報告にまとめる。',
          forms.apply,
          '提案時のみ: body lintまたはbody review → ' + forms.prLint,
          '提案なしでもbody reportを埋める。未集計なら理由を記す。',
          forms.finishLint,
        ];
  return [
    'rein improve',
    '作業ファイルはcheckout外。差分は[{path,before,after}]の全文JSON（不在はnull）。本文・報告は雛形を補完。競合は上書きせず、merge禁止。未完了・失敗はexit 1、成功は0。',
    ...steps,
  ];
}

function evidencePath(root: string, kind: Kind, session?: string) {
  if (session !== undefined) {
    assert(/^[a-f0-9-]{36}$/.test(session), 'sessionが不正です');
    return join(dirname(resultPath(root)), 'local-' + session + '.jsonl');
  }
  return join(dirname(resultPath(root)), `improve-${kind}.jsonl`);
}

function recordEvidence(
  root: string,
  kind: Kind,
  entry: Record<string, unknown>,
  session?: string,
) {
  const path = tryRead(() => evidencePath(root, kind, session));
  if (path !== undefined && existsSync(path)) {
    appendFileSync(path, JSON.stringify(entry) + '\n');
  }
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

function reportSections(root: string, kind: BodyKind, session?: string) {
  if (kind === 'review') {
    return {};
  }
  const path = tryRead(() => evidencePath(root, kind === 'tests' ? 'tests' : 'lint', session));
  if (path === undefined || !existsSync(path)) {
    return {};
  }
  const entries = evidenceEntries(path);
  if (kind !== 'tests') {
    const candidates = text(entries.at(-1)?.candidates);
    return candidates
      ? {
          候補: candidates + '\n\n' + unfilledSection(bodySections.report[1][1]),
          閾値に届かない候補: candidates,
        }
      : {};
  }
  return verificationSections(entries, changedTests(root));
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

function fingerprint(contents: Buffer) {
  return `${contents.length}:${sha256(contents)}`;
}

function testSnapshot(root: string) {
  return Object.fromEntries(
    Array.from(changedTests(root), ([path, contents]) => [path, fingerprint(contents)]),
  );
}

function verificationDetails(report: Record<string, unknown>) {
  return mutationItem(report, 'verify')
    ? `${text(report.path)}:${String(report.line)} ${text(report.rule)} ${JSON.stringify(report.original)} → ${JSON.stringify(report.replacement)}`
    : '';
}

type Evidence = [string, string][];
type Verification = {
  id: string;
  history: string[];
  details: string;
  existing: boolean;
  missed?: Record<string, unknown>;
  evidence: Evidence;
};

function versionKey(path: string, version: string) {
  return JSON.stringify([path, version]);
}

function detectionEvidence(
  entry: Record<string, unknown>,
  item: Verification,
  known: Map<string, Set<string>>,
): Evidence {
  const { snapshot, paths, digests } = entry;
  if (entry.edited === true && isStringArray(paths)) {
    return paths.map((path, i) => [
      path,
      isRecord(snapshot)
        ? text(snapshot[path])
        : text(Array.isArray(digests) ? digests[i] : undefined),
    ]);
  }
  if (!isRecord(snapshot)) {
    return [];
  }
  const preserved: Evidence = [];
  for (const [path, version] of item.evidence) {
    const current = text(snapshot[path]);
    if (version && known.get(versionKey(path, current))?.has(version) === true) {
      preserved.push([path, current]);
    }
  }
  if (preserved.length && preserved.length === item.evidence.length) {
    return preserved;
  }
  return recheckedEvidence(snapshot, item, known);
}

function recheckedEvidence(
  snapshot: Record<string, unknown>,
  item: Verification,
  known: Map<string, Set<string>>,
): Evidence {
  const candidates = Object.entries(snapshot).filter(([path, version]) =>
    item.missed ? item.missed[path] !== version : item.evidence.some(([file]) => file === path),
  );
  const [candidate] = candidates;
  if (!candidate || candidates.length !== 1) {
    return [];
  }
  const [path, version] = candidate;
  if (typeof version !== 'string') {
    return [];
  }
  if (known.has(versionKey(path, version))) {
    return [[path, version]];
  }
  const previous = item.evidence[0];
  const baseline = item.missed ?? {};
  const sameOthers = Object.keys({ ...baseline, ...snapshot }).every(
    (file) => file === path || baseline[file] === snapshot[file],
  );
  return sameOthers && item.evidence.length === 1 && previous?.[0] === path && nonblank(previous[1])
    ? [[path, version]]
    : [];
}

function failedVerdict({ verdict, unobserved }: Record<string, unknown>) {
  if (unobserved === true) {
    return `${text(verdict)}（観測不能）`;
  }
  return verdict === 'killed' ? 'killed（検証失敗）' : text(verdict);
}

function rememberVersions(known: Map<string, Set<string>>, evidence: Evidence, previous: unknown) {
  const preserved = isRecord(previous) ? previous : {};
  for (const [path, version] of evidence) {
    const key = versionKey(path, version);
    const prior = known.get(versionKey(path, text(preserved[path])));
    const versions = known.get(key) ?? new Set([version]);
    known.set(key, prior ? versions.union(prior) : versions);
  }
}

function verificationResult(
  entry: Record<string, unknown>,
  item: Verification,
  known: Map<string, Set<string>>,
) {
  if (entry.detected !== true) {
    item.evidence = [];
    if (
      entry.edited !== true &&
      entry.unobserved !== true &&
      ['survived', 'uncovered'].includes(text(entry.verdict))
    ) {
      item.missed = isRecord(entry.snapshot) ? entry.snapshot : {};
    }
    return failedVerdict(entry);
  }
  const evidence = detectionEvidence(entry, item, known);
  if (entry.edited === true) {
    rememberVersions(known, evidence, entry.preserved);
  }
  if (item.existing || (known.size === 0 && !item.missed)) {
    item.existing = true;
    return 'killed（既存テストで検出済み）';
  }
  item.evidence = evidence;
  item.details = text(entry.details) || item.details;
  return evidence.length ? 'killed' : 'killed（変更前の検出状況は未確認）';
}

function retainedEvidence(tests: Map<string, Buffer>, [path, version]: [string, string]) {
  const contents = tests.get(path);
  if (!contents) {
    return false;
  }
  const [length, digest] = version.split(':');
  return digest === undefined
    ? sha256(contents) === version
    : fingerprint(contents.subarray(0, Number(length))) === version;
}

function verificationSections(entries: Record<string, unknown>[], tests: Map<string, Buffer>) {
  const attempts = new Map<string, Verification>();
  const known = new Map<string, Set<string>>();
  for (const entry of entries) {
    const { module, key, details } = entry;
    const id = JSON.stringify([module, key]);
    const item: Verification = attempts.get(id) ?? {
      id: `${text(module)} ${text(key)}`,
      history: [],
      evidence: [],
      existing: false,
      details: text(details),
    };
    item.history.push(verificationResult(entry, item, known));
    attempts.set(id, item);
  }
  const filled: Record<string, string> = {};
  for (const { id, history, evidence, details } of attempts.values()) {
    const valid = evidence.every((edit) => retainedEvidence(tests, edit));
    const files = valid ? evidence.map(([path]) => path) : [];
    const heading = files.length ? '埋めた壊し方' : '埋めていない壊し方';
    filled[heading] = [
      filled[heading],
      [`- ${id}: ${history.join(' → ')}`, details, ...files, valid ? '' : '編集の再確認が必要']
        .filter(Boolean)
        .join('、'),
    ]
      .filter(Boolean)
      .join('\n');
  }
  return filled;
}

function resultPath(root: string) {
  return join(gitDirectory(root), 'rein/improve-result.json');
}

function finish(root: string, kind: Kind, exit: 0 | 1, bodyFile: string | undefined) {
  let report: string | undefined;
  if (bodyFile !== undefined) {
    report = readFileSync(fileOutsideCheckout(root, bodyFile), 'utf8');
    const problems = bodyProblems(report, 'report');
    assert(
      problems.length === 0,
      `報告が「improve body report」の雛形の節を持っていません: ${problems.join('、')}`,
    );
  }
  const path = resultPath(root);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ kind, exit, report })}\n`);
  rmSync(evidencePath(root, kind), { force: true });
  return report;
}

function readResult(path: string, kind: Kind) {
  let result: unknown;
  try {
    result = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    assert(
      !hasErrorCode(error, 'ENOENT'),
      `エージェントが「improve finish ${kind}」を呼ばずに終わりました`,
    );
    throw new Error(`improve finishの結果を読めません: ${path}`, { cause: error });
  }
  assert(
    isRecord(result) && (result.exit === 0 || result.exit === 1),
    `improve finishの結果を読めません: ${path}`,
  );
  assert(
    result.kind === kind,
    `エージェントが「improve finish ${String(result.kind)}」を呼びました。「improve finish ${kind}」ではありません`,
  );
  assert(
    kind === 'tests' || typeof result.report === 'string',
    `improve finishの結果に報告がありません: ${path}`,
  );
  return { exit: result.exit, report: kind === 'lint' ? String(result.report) : undefined };
}

async function runAgent(
  root: string,
  manager: PackageManager,
  kind: Kind,
  modulePathspecs: string[],
  command: string[],
) {
  requireSettled(root);
  const result = resultPath(root);
  rmSync(result, { force: true });
  gitText(root, ['fetch', 'origin']);
  gitText(root, ['checkout', '--detach', `origin/${await defaultBranch(root)}`]);
  const prompt: string[] = [];
  if (kind === 'tests') {
    const since = gitText(root, ['rev-list', '-1', '--before=7 days ago', 'HEAD']).trim();
    const modules = gitText(
      root,
      since === ''
        ? ['ls-files', '-z', '--', ...modulePathspecs]
        : [
            'diff',
            '--name-only',
            '--relative',
            '--diff-filter=AM',
            '-z',
            since,
            'HEAD',
            '--',
            ...modulePathspecs,
          ],
    )
      .split('\0')
      .filter(Boolean);
    if (modules.length === 0) {
      console.error('直近7日に追加・変更したモジュールがありません。エージェントを起動しません');
      return;
    }
    prompt.push(`モジュール: ${modules.join(' ')}`);
  }
  const plan = await start(root, kind, manager);
  if (!plan.proceed) {
    const reason = `改善PRが開いているため数えていない: ${plan.openPullRequests.join('、')}`;
    console.error(reason);
    if (kind === 'lint') {
      console.log(
        bodyTemplate(
          'report',
          Object.fromEntries(bodySections.report.map(([heading]) => [heading, reason])),
        ),
      );
    }
    return;
  }
  prompt.unshift(...plan.steps);
  if (plan.commands) {
    prompt.push(JSON.stringify(plan.commands));
  }
  const [file = '', ...leading] = command;
  try {
    const agent = spawn(file, [...leading, prompt.join('\n')], { cwd: root, stdio: 'inherit' });
    await once(agent, 'close');
    const { exit, report } = readResult(result, kind);
    if (report !== undefined) {
      console.log(report);
    }
    process.exitCode = exit;
  } finally {
    rmSync(evidencePath(root, kind), { force: true });
    rmSync(result, { force: true });
  }
}

function applyLint(root: string, manager: PackageManager, items: string, command: string[]) {
  return withEdits(root, 'lint', fileOutsideCheckout(root, items, '--items'), async () => {
    const run = commandRunner('差分と検査を確認してimprove apply lintを再実行');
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
    const prior = evidenceEntries(evidencePath(root, 'tests', session)).findLast(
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
        edits.flatMap(({ path, before, after }) =>
          nonblank(before) && after?.includes(before) === true
            ? [[path, fingerprint(Buffer.from(before))]]
            : [],
        ),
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
  recordEvidence(
    root,
    'tests',
    {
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
    },
    session,
  );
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
      items: { type: 'string' },
      title: { type: 'string' },
      'body-file': { type: 'string' },
      path: { type: 'string', multiple: true },
      module: { type: 'string', multiple: true },
      exit: { type: 'string' },
    },
  });
  const [action = '', kind, ...rest] = positionals;
  const help = usage(action, kind);
  const takesCommand = action === 'run' || action === 'apply' || action === 'probe';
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
  if (session !== undefined) {
    assert(action === 'verify' || (action === 'body' && kind === 'tests'), help);
    assert(existsSync(evidencePath(root, 'tests', session)), 'local testsの記録がありません');
  }
  const manager = targetManager();

  function findingInputs() {
    const { items } = options;
    assert(
      nonblank(kind) &&
        nonblank(items) &&
        (action === 'count' ? only('items', 'local') : only('items')),
      help,
    );
    return { source: readObject(kind), items: readJson(items) };
  }

  const actions: Record<string, () => unknown> = {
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
        timeoutMs === undefined ||
          (Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2147483647),
        help,
      );
      return scanModules(root, manager, modules, timeoutMs);
    },
    review() {
      const { source, items } = findingInputs();
      return reviewOrigins(source, items);
    },
    count() {
      const { source, items } = findingInputs();
      const counted = countFindings(source, items);
      if (options.local === true) {
        return counted;
      }
      const candidates =
        counted.candidates
          .map(
            ({ issue, prs }) =>
              `- 閾値未満: ${issue} (#${prs.join(', #')}、重複を除き${prs.length} PR)`,
          )
          .join('\n') || 'なし';
      recordEvidence(root, 'lint', { candidates });
      return counted;
    },
    findings() {
      assert(kind === undefined && only(), help);
      return findings(root);
    },
    'ast-grep-init'() {
      assert(kind === undefined && only(), help);
      return initAstGrep(root, manager);
    },
    body() {
      assert((kind === 'review' || kind === 'report' || isKind(kind)) && only('session'), help);
      return bodyTemplate(kind, reportSections(root, kind, session));
    },
    local() {
      assert(isKind(kind) && only(), help);
      return localPlan(root, kind, manager);
    },
    start() {
      if (kind === 'speed' && only()) {
        return speedPlan(root);
      }
      assert(isKind(kind) && only(), help);
      return start(root, kind, manager);
    },
    pr() {
      const { title, 'body-file': bodyFile, path: paths = [] } = options;
      assert(
        isKind(kind) &&
          title !== undefined &&
          title !== '' &&
          bodyFile !== undefined &&
          bodyFile !== '' &&
          only('title', 'body-file', 'path') &&
          (kind === 'lint' || paths.length === 0),
        help,
      );
      return openPullRequest(root, kind, manager, { title, bodyFile, paths });
    },
    run() {
      const { module: modules = [] } = options;
      assert(
        isKind(kind) &&
          only('module') &&
          (kind === 'tests' ? modules.length > 0 : modules.length === 0),
        help,
      );
      return runAgent(root, manager, kind, modules, command);
    },
    finish() {
      const { exit, 'body-file': bodyFile } = options;
      assert(
        isKind(kind) &&
          (exit === '0' || exit === '1') &&
          only('exit', 'body-file') &&
          (kind === 'tests' ? bodyFile === undefined : bodyFile !== undefined && bodyFile !== ''),
        help,
      );
      return finish(root, kind, exit === '0' ? 0 : 1, bodyFile);
    },
  };

  const handler = Object.hasOwn(actions, action) ? actions[action] : undefined;
  assert(handler, help);
  return handler();
}
