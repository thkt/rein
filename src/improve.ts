import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual, parseArgs, promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { commandRunner } from './command.ts';
import { readConfig, repoPath } from './config.ts';
import { changesWithStatus, gitText } from './git.ts';
import { acceptMutation, withEdits } from './improve-files.ts';
import { pendingPath, preparePullRequest, requireSettled } from './improve-pr.ts';
import { packageScripts } from './inspect.ts';
import type { PackageManager } from './installed.ts';
import { lockfileNames } from './lockfiles.ts';
import { assertNoChangesOutsideImprovement } from './mutation.ts';
import {
  assertRepoRelativePath,
  tryRead,
  assertObject,
  hasErrorCode,
  isRecord,
  isStringArray,
  nonblank,
  readJson,
  readObject,
} from './values.ts';

const forms = {
  start: 'start <tests|lint>',
  findings: 'findings',
  accept: 'accept --key <鍵> --reason <理由>',
  review: 'review <収集結果> --items <起点候補>',
  diagnose: 'diagnose <件数>',
  verify: 'verify <モジュール> --key <鍵> [--items <差分>]',
  apply: 'apply lint --items <差分> -- <検査>',
  scan: 'scan --module <モジュール> [--timeout-ms <ミリ秒>]',
  count: 'count <収集結果> --items <指摘>',
  'ast-grep-init': 'ast-grep-init',
  body: 'body <tests|lint|review|report>',
  pr: 'pr <tests|lint> --title <題> --body-file <本文のファイル> [--path <変えたパス>]...',
  run: 'run <tests|lint> [--module <モジュールのpathspec>]... -- <エージェントのコマンド>',
  finish: 'finish tests --exit <0|1>',
  finishLint: 'finish lint --exit <0|1> --body-file <報告のファイル>',
};
const usage = `improveは${Object.values(forms)
  .map((form) => `「improve ${form}」`)
  .join('か')}の形で呼びます`;

const branchPrefixes = { tests: 'rein/improve-tests-', lint: 'rein/improve-lint-' } as const;

type Kind = keyof typeof branchPrefixes;

const requiredScripts = { tests: 'mutation', lint: 'check:feedback' } as const;

const astGrepPackage = '@ast-grep/cli';

const astGrepConfig = 'sgconfig.yml';

const astGrepDirectories = {
  ruleDirectory: 'ast-grep/rules',
  testDirectory: 'ast-grep/rule-tests',
};

const astGrepScanBeforeFeedback = 'ast-grep scan && ';

const lintCommands = {
  npm: {
    checkFeedback: 'npm run check:feedback',
    astGrep: 'npx ast-grep',
    install: ['install', '--save-dev', '--save-exact', astGrepPackage],
  },
  pnpm: {
    checkFeedback: 'pnpm check:feedback',
    astGrep: 'pnpm exec ast-grep',
    install: [
      'add',
      '--save-dev',
      '--save-exact',
      `--allow-build=${astGrepPackage}`,
      astGrepPackage,
    ],
  },
  bun: {
    checkFeedback: 'bun run check:feedback',
    astGrep: 'bun x ast-grep',
    install: ['add', '--dev', '--exact', '--trust', astGrepPackage],
  },
} satisfies Record<PackageManager, unknown>;

const bodySections = {
  tests: [
    ['埋めた壊し方', '鍵、パスと行、規則、置き換えの前後、足したテスト、--keyで確かめたverdict'],
    ['記録へ足した壊し方', '鍵、パスと行、置き換えの前後、動作が変わらない理由'],
    ['埋めていない壊し方', '鍵、パスと行、置き換えの前後、埋めなかった理由'],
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
    [
      '規則を確かめた結果',
      '規則ごとに、違反の例と許容の例、実行したコマンド、違反の例だけを報告した結果',
    ],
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
    [
      '候補',
      '閾値に届かない指摘の中身と、指摘が出たPRの番号。中身を集める前に終わったら「<理由>のため数えていない」',
    ],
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
  const name = await gh(root, [
    'repo',
    'view',
    '--json',
    'defaultBranchRef',
    '--jq',
    '.defaultBranchRef.name',
  ]);
  return name.trim();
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
  const open = await ghJson(root, [
    'pr',
    'list',
    '--state',
    'open',
    '--limit',
    '1000',
    '--json',
    'headRefName',
  ]);
  const openPullRequests = records(open)
    .map((pullRequest) => text(pullRequest.headRefName))
    .filter((branch) => Object.values(branchPrefixes).some((prefix) => branch.startsWith(prefix)));
  if (openPullRequests.length > 0) {
    return { proceed: false as const, openPullRequests };
  }
  const { checkFeedback, astGrep } = lintCommands[manager];
  const steps = improvementSteps(kind, readConfig(root).runner);
  const path = evidencePath(root, kind);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '');
  return kind === 'lint'
    ? { proceed: true as const, steps, commands: { checkFeedback, astGrep } }
    : { proceed: true as const, steps };
}

function feedbackScript(root: string) {
  const feedback = packageScripts(root)['check:feedback'];
  assert(typeof feedback === 'string', 'package.jsonのscriptsにcheck:feedbackがありません');
  return feedback;
}

function initAstGrep(root: string, manager: PackageManager) {
  if (existsSync(join(root, astGrepConfig))) {
    return { created: false };
  }
  const feedback = feedbackScript(root);
  const installed = spawnSync(manager, lintCommands[manager].install, {
    cwd: root,
    stdio: ['ignore', 2, 2],
  });
  assert(installed.status === 0, `${astGrepPackage}を入れられません。何も足していません`);
  const packagePath = join(root, 'package.json');
  const pkg = readObject(packagePath);
  const scripts = {
    ...packageScripts(root),
    'check:feedback': astGrepScanBeforeFeedback + feedback,
  };
  writeFileSync(packagePath, `${JSON.stringify({ ...pkg, scripts }, null, 2)}\n`);
  const { ruleDirectory, testDirectory } = astGrepDirectories;
  mkdirSync(join(root, ruleDirectory), { recursive: true });
  mkdirSync(join(root, testDirectory), { recursive: true });
  writeFileSync(
    join(root, astGrepConfig),
    `ruleDirs:\n  - ${ruleDirectory}\ntestConfigs:\n  - testDir: ${testDirectory}\n`,
  );
  return { created: true, ...astGrepDirectories };
}

function withoutAstGrepSetup(pkg: Record<string, unknown>, feedbackAtHead: string) {
  const devDependencies = Object.fromEntries(
    Object.entries(isRecord(pkg.devDependencies) ? pkg.devDependencies : {}).filter(
      ([name]) => name !== astGrepPackage,
    ),
  );
  const scripts = isRecord(pkg.scripts) ? pkg.scripts : {};
  const trusted: unknown[] = Array.isArray(pkg.trustedDependencies) ? pkg.trustedDependencies : [];
  return {
    ...pkg,
    devDependencies,
    scripts: {
      ...scripts,
      'check:feedback':
        scripts['check:feedback'] === astGrepScanBeforeFeedback + feedbackAtHead
          ? feedbackAtHead
          : scripts['check:feedback'],
    },
    trustedDependencies: trusted
      .filter((name) => name !== astGrepPackage)
      .map(String)
      .sort(),
  };
}

function lintChangesOutsideDeclared(root: string, changed: string[], paths: string[]) {
  let installedAstGrep = false;
  if (changed.includes('package.json')) {
    const atHead: unknown = JSON.parse(gitText(root, ['show', 'HEAD:./package.json']));
    assertObject(atHead);
    const now = readObject(join(root, 'package.json'));
    const feedbackAtHead = isRecord(atHead.scripts) ? atHead.scripts['check:feedback'] : undefined;
    assert(
      typeof feedbackAtHead === 'string',
      'HEADのpackage.jsonのscriptsにcheck:feedbackがありません',
    );
    assert(
      isDeepStrictEqual(
        withoutAstGrepSetup(atHead, feedbackAtHead),
        withoutAstGrepSetup(now, feedbackAtHead),
      ),
      `package.jsonに、${astGrepPackage}の追加とcheck:feedbackの先頭の「${astGrepScanBeforeFeedback.trim()}」のほかの変更があります`,
    );
    const has = (pkg: Record<string, unknown>) =>
      isRecord(pkg.devDependencies) && astGrepPackage in pkg.devDependencies;
    installedAstGrep = has(now) && !has(atHead);
  }
  const installFiles = new Set([...lockfileNames, 'pnpm-workspace.yaml']);
  const declared = new Set(paths.map((path) => posix.normalize(path)));
  return changed.filter(
    (path) =>
      !declared.has(path) &&
      path !== 'package.json' &&
      path !== astGrepConfig &&
      !path.startsWith('ast-grep/') &&
      !(installedAstGrep && installFiles.has(posix.basename(path))),
  );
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
  return [...origins].map(([rule, origin]) => ({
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
  assert(nonblank(path) && !path.startsWith('-'), usage);
  assertRepoRelativePath(repoPath(root, path));
}

function runMutation(root: string, manager: PackageManager, args: string[], timeoutMs?: number) {
  const run = commandRunner(fileURLToPath(import.meta.url), 'mutationを同じ引数で再実行');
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
  const counted = [...groups].map(([issue, prs]) => ({
    issue,
    prs: [...prs].sort((a, b) => a - b),
  }));
  return {
    rules: counted.filter(({ prs }) => prs.length >= 2),
    candidates: counted.filter(({ prs }) => prs.length === 1),
  };
}

type PullRequest = { title: string; bodyFile: string; paths: string[] };

const codeFile = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const configFile = /(?:^|\/)(?:\.[^/]+|[^/]+\.config\.[^/]+)$/;

function fileOutsideCheckout(root: string, bodyFile: string, option = '--body-file') {
  const top = realpathSync(gitText(root, ['rev-parse', '--show-toplevel']).trim());
  const body = realpathSync(resolve(root, bodyFile));
  assert(
    relative(top, body).startsWith('..' + sep),
    `${option}はcheckoutの外に置いてください: ${bodyFile}`,
  );
  return body;
}

async function checkPullRequest(
  root: string,
  kind: Kind,
  manager: PackageManager,
  paths: string[],
) {
  const feedback = spawnSync(manager, ['run', 'check:feedback'], {
    cwd: root,
    stdio: ['ignore', 2, 2],
  });
  assert(feedback.status === 0, 'check:feedbackが通りません。PRを作りません');
  if (kind === 'tests') {
    await assertNoChangesOutsideImprovement(root, readConfig(root));
  }
  const changed = (await changesWithStatus(root, 'HEAD')).map(({ path }) => path);
  assert(changed.length > 0, '作業ツリーに変更がありません。PRを作りません');
  if (kind === 'lint') {
    const code = paths
      .map((path) => posix.normalize(path))
      .filter((path) => codeFile.test(path) && !configFile.test(path));
    assert(
      code.length === 0,
      `--pathに、linterの設定でないコードのファイルがあります: ${code.join(', ')}`,
    );
    const undeclared = lintChangesOutsideDeclared(root, changed, paths);
    assert(undeclared.length === 0, `--pathに無い変更があります: ${undeclared.join(', ')}`);
  }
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

function improvementSteps(kind: Kind, runner: 'bun' | 'vitest') {
  const steps =
    kind === 'tests'
      ? [
          forms.scan,
          '非ゼロでもresultsを調べ、incomplete・errorsは報告。survived・uncoveredのchildProcessは先に差分なしで再検査。検出済み・観測不能は理由を残す。',
          forms.verify,
          '製品を変えず独立した期待値で境界を検査。未検出の再試行は1回。同等・無価値な変異だけ理由付きで受容。',
          forms.accept,
          '検出・記録を追加した場合のみ: body tests → pr tests --title <題> --body-file <本文>',
          forms.finish,
        ]
      : [
          forms.findings,
          'mergedのrein/improve-lint-*で現役の規則を[{rule,pr}]にし、prsの差分と議論を確認。誤検知は限定、再発は修正か撤回、不明は保留。変更時は診断の前後をbody reviewに記し新規集計を省く。',
          forms.review,
          '採用された機械判定可能な修正依頼だけを[{issue,pr}]にまとめる。revertは元PRへ。未採用・主観・bot・CIは除外。',
          forms.count,
          'rulesのみ。既存lint優先、型依存は型認識lint限定。他は必要ならast-grep-init。違反・許容・既存の診断件数{invalid,valid,existing}からseverityを決める。',
          forms.diagnose,
          forms.apply,
          '提案時のみ: body lintまたはbody review → pr lint --title <題> --body-file <本文> [--path <自分で変えた設定>]...',
          '提案なしでもbody reportを埋める。未集計なら理由を記す。',
          forms.finishLint,
        ];
  return [
    `${runner === 'bun' ? 'bun' : 'node'} scripts/rein/runtime.mjs improve`,
    '作業ファイルはcheckout外。差分は[{path,before,after}]の全文JSON（不在はnull）。本文・報告は雛形を補完。競合は上書きせず、merge禁止。未完了・失敗はexit 1、成功は0。',
    ...steps,
  ];
}

function evidencePath(root: string, kind: Kind) {
  return join(dirname(resultPath(root)), `improve-${kind}.jsonl`);
}

function recordEvidence(root: string, kind: Kind, entry: Record<string, unknown>) {
  const path = tryRead(() => evidencePath(root, kind));
  if (path !== undefined && existsSync(path)) {
    appendFileSync(path, JSON.stringify(entry) + '\n');
  }
}

function reportSections(root: string, kind: BodyKind) {
  if (kind === 'review') {
    return {};
  }
  const path = tryRead(() => evidencePath(root, kind === 'tests' ? 'tests' : 'lint'));
  if (path === undefined || !existsSync(path)) {
    return {};
  }
  const entries = readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const entry: unknown = JSON.parse(line);
      assertObject(entry);
      return entry;
    });
  if (kind !== 'tests') {
    const candidates = text(entries.at(-1)?.candidates);
    return candidates ? { 候補: candidates, 閾値に届かない候補: candidates } : {};
  }
  return verificationSections(entries);
}

function verificationDetails(report: Record<string, unknown>) {
  return mutationItem(report, 'verify')
    ? `${text(report.path)}:${String(report.line)} ${text(report.rule)} ${JSON.stringify(report.original)} → ${JSON.stringify(report.replacement)}`
    : '';
}

type Verification = {
  id: string;
  history: string[];
  details: string;
  existing: boolean;
  missedAt?: number;
  added: boolean;
};

function verificationResult(entry: Record<string, unknown>, item: Verification, edits: string[][]) {
  const { verdict, detected, unobserved } = entry;
  if (unobserved === true) {
    return `${text(verdict)}（観測不能）`;
  }
  if (detected !== true) {
    if (entry.edited !== true && (verdict === 'survived' || verdict === 'uncovered')) {
      item.missedAt = edits.length;
    }
    return verdict === 'killed' ? 'killed（検証失敗）' : text(verdict);
  }
  if (edits.length === 0 || item.existing) {
    item.existing = true;
    return 'killed（既存テストで検出済み）';
  }
  const from = entry.edited === true ? edits.length - 1 : item.missedAt;
  if (from !== undefined && from < edits.length && !item.added) {
    item.added = true;
    const files = [...new Set(edits.slice(from).flat())];
    item.details = [text(entry.details), ...files].filter(Boolean).join('、');
  }
  return item.added ? 'killed' : 'killed（変更前の検出状況は未確認）';
}

function verificationSections(entries: Record<string, unknown>[]) {
  const attempts = new Map<string, Verification>();
  const edits: string[][] = [];
  for (const entry of entries) {
    const { module, key, details, paths } = entry;
    if (entry.detected === true && entry.edited === true) {
      edits.push(isStringArray(paths) ? paths : []);
    }
    const id = JSON.stringify([module, key]);
    const item: Verification = attempts.get(id) ?? {
      id: `${text(module)} ${text(key)}`,
      history: [],
      existing: false,
      added: false,
      details: text(details),
    };
    if (entry.detected !== true) {
      item.added = false;
    }
    item.history.push(verificationResult(entry, item, edits));
    attempts.set(id, item);
  }
  const filled: Record<string, string> = {};
  for (const { id, history, added, details } of attempts.values()) {
    const heading = added ? '埋めた壊し方' : '埋めていない壊し方';
    filled[heading] = [
      filled[heading],
      [`- ${id}: ${history.join(' → ')}`, details].filter(Boolean).join('、'),
    ]
      .filter(Boolean)
      .join('\n');
  }
  return filled;
}

function resultPath(root: string) {
  return resolve(
    root,
    gitText(root, ['rev-parse', '--git-dir']).trim(),
    'rein/improve-result.json',
  );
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

type Call = {
  root: string;
  manager: PackageManager;
  kind: string | undefined;
  options: {
    reason?: string;
    key?: string;
    'timeout-ms'?: string;
    items?: string;
    title?: string;
    'body-file'?: string;
    path?: string[];
    module?: string[];
    exit?: string;
  };
  command: string[] | undefined;
};

const isKind = (kind: string | undefined): kind is Kind => kind === 'tests' || kind === 'lint';

const optionsWithin = ({ options }: Call, allowed: string[]) =>
  Object.keys(options).every((option) => allowed.includes(option));

const actions: Record<string, (call: Call) => unknown> = {
  accept(call) {
    const { key, reason } = call.options;
    assert(
      call.kind === undefined &&
        nonblank(key) &&
        nonblank(reason) &&
        optionsWithin(call, ['key', 'reason']),
      usage,
    );
    return acceptMutation(call.root, key, reason);
  },
  apply(call) {
    const {
      root,
      command,
      options: { items },
    } = call;
    assert(
      call.kind === 'lint' &&
        nonblank(items) &&
        command !== undefined &&
        command.length > 0 &&
        optionsWithin(call, ['items']),
      usage,
    );
    return withEdits(root, 'lint', fileOutsideCheckout(root, items, '--items'), async () => {
      const run = commandRunner(
        fileURLToPath(import.meta.url),
        '差分と検査を確認してimprove apply lintを再実行',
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
      const feedback = [call.manager, 'run', 'check:feedback'];
      if (!isDeepStrictEqual(command, feedback)) {
        await check(feedback, 'check:feedbackが通りません');
      }
      return { applied: true };
    });
  },
  async verify(call) {
    const {
      root,
      manager,
      kind,
      options: { key, items },
    } = call;
    assert(nonblank(kind) && nonblank(key) && optionsWithin(call, ['key', 'items']), usage);
    checkModule(root, kind);
    const verified = await withEdits(
      root,
      'tests',
      items === undefined ? undefined : fileOutsideCheckout(root, items, '--items'),
      async (paths) => {
        const { stdout, code } = await runMutation(root, manager, [kind, '--key', key]);
        const report: unknown = JSON.parse(stdout);
        assertObject(report);
        assert(report.key === key && nonblank(report.verdict), '指定した鍵の判定を読めません');
        const detected =
          code === 0 && report.verdict === 'killed' && report.unobserved === undefined;
        if (!detected) {
          process.exitCode = 1;
        }
        return { report, detected, paths };
      },
    );
    recordEvidence(root, 'tests', {
      module: kind,
      key,
      verdict: verified.report.verdict,
      detected: verified.detected,
      unobserved: verified.report.unobserved !== undefined,
      edited: verified.paths.length > 0,
      paths: verified.detected ? verified.paths : [],
      details: verificationDetails(verified.report),
    });
    return verified.report;
  },
  scan(call) {
    const { module: modules = [], 'timeout-ms': limit } = call.options;
    assert(
      call.kind === undefined &&
        modules.length > 0 &&
        optionsWithin(call, ['module', 'timeout-ms']),
      usage,
    );
    const timeoutMs = limit === undefined ? undefined : Number(limit);
    assert(
      timeoutMs === undefined ||
        (Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2147483647),
      usage,
    );
    return scanModules(call.root, call.manager, modules, timeoutMs);
  },
  diagnose(call) {
    assert(nonblank(call.kind) && optionsWithin(call, []), usage);
    const { invalid, valid, existing } = readObject(call.kind);
    for (const count of [invalid, valid, existing]) {
      assert(
        typeof count === 'number' && Number.isSafeInteger(count) && count >= 0,
        '診断の件数には0以上の整数が必要です',
      );
    }
    assert(invalid !== 0 && valid === 0, '違反の例だけを報告する規則にしてください');
    return { severity: existing === 0 ? 'error' : 'warning' };
  },
  review(call) {
    const {
      kind,
      options: { items },
    } = call;
    assert(nonblank(kind) && nonblank(items) && optionsWithin(call, ['items']), usage);
    return reviewOrigins(readObject(kind), readJson(items));
  },
  count(call) {
    const {
      kind,
      options: { items },
    } = call;
    assert(nonblank(kind) && nonblank(items) && optionsWithin(call, ['items']), usage);
    const counted = countFindings(readObject(kind), readJson(items));
    const candidates =
      counted.candidates
        .map(
          ({ issue, prs }) =>
            `- 閾値未満: ${issue} (#${prs.join(', #')}、重複を除き${prs.length} PR)`,
        )
        .join('\n') || 'なし';
    recordEvidence(call.root, 'lint', { candidates });
    return counted;
  },
  findings(call) {
    assert(call.kind === undefined && optionsWithin(call, []), usage);
    return findings(call.root);
  },
  'ast-grep-init'(call) {
    assert(call.kind === undefined && optionsWithin(call, []), usage);
    return initAstGrep(call.root, call.manager);
  },
  body(call) {
    const { kind } = call;
    assert(
      (kind === 'review' || kind === 'report' || isKind(kind)) && optionsWithin(call, []),
      usage,
    );
    return bodyTemplate(kind, reportSections(call.root, kind));
  },
  start(call) {
    const { kind } = call;
    assert(isKind(kind) && optionsWithin(call, []), usage);
    return start(call.root, kind, call.manager);
  },
  pr(call) {
    const { kind } = call;
    const { title, 'body-file': bodyFile, path: paths = [] } = call.options;
    assert(
      isKind(kind) &&
        title !== undefined &&
        title !== '' &&
        bodyFile !== undefined &&
        bodyFile !== '' &&
        optionsWithin(call, ['title', 'body-file', ...(kind === 'lint' ? ['path'] : [])]),
      usage,
    );
    return openPullRequest(call.root, kind, call.manager, { title, bodyFile, paths });
  },
  run(call) {
    const { kind, command = [] } = call;
    const { module: modules = [] } = call.options;
    assert(
      isKind(kind) &&
        command.length > 0 &&
        optionsWithin(call, ['module']) &&
        (kind === 'tests' ? modules.length > 0 : modules.length === 0),
      usage,
    );
    return runAgent(call.root, call.manager, kind, modules, command);
  },
  finish(call) {
    const { kind } = call;
    const { exit, 'body-file': bodyFile } = call.options;
    assert(
      isKind(kind) &&
        (exit === '0' || exit === '1') &&
        (kind === 'tests' || (bodyFile !== undefined && bodyFile !== '')) &&
        optionsWithin(call, ['exit', ...(kind === 'lint' ? ['body-file'] : [])]),
      usage,
    );
    return finish(call.root, kind, exit === '0' ? 0 : 1, bodyFile);
  },
};

export function improve(root: string, args: string[], manager: PackageManager) {
  const separator = args.indexOf('--');
  const command = separator === -1 ? undefined : args.slice(separator + 1);
  const { values: options, positionals } = parseArgs({
    args: separator === -1 ? args : args.slice(0, separator),
    allowPositionals: true,
    options: {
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
  const handler = Object.hasOwn(actions, action) ? actions[action] : undefined;
  assert(
    handler !== undefined &&
      rest.length === 0 &&
      (command === undefined || action === 'run' || action === 'apply'),
    usage,
  );
  return handler({ root, manager, kind, options, command });
}
