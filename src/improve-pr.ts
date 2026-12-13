import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { changesWithStatus, gitOutput, gitText } from './git.ts';
import { replace } from './improve-files.ts';
import { assertObject, isRecord, nonblank, readObject, sha256 } from './values.ts';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { matchesAny, mutantsRecordFile, readConfig } from './config.ts';
import { comparisonBase } from './changes.ts';
import { packageScripts } from './inspect.ts';
import type { PackageManager } from './installed.ts';
import { lockfileNames } from './lockfiles.ts';

const astGrepPackage = '@ast-grep/cli';

const astGrepConfig = 'sgconfig.yml';

const astGrepDirectories = {
  ruleDirectory: 'ast-grep/rules',
  testDirectory: 'ast-grep/rule-tests',
};

const astGrepScanBeforeFeedback = 'ast-grep scan && ';

export const lintCommands = {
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

export function initAstGrep(root: string, manager: PackageManager) {
  if (existsSync(join(root, astGrepConfig))) {
    return { created: false };
  }
  const feedback = packageScripts(root)['check:feedback'];
  assert(typeof feedback === 'string', 'package.jsonのscriptsにcheck:feedbackがありません');
  const installed = spawnSync(manager, lintCommands[manager].install, {
    cwd: root,
    stdio: ['ignore', 2, 2],
  });
  assert(installed.status === 0, `${astGrepPackage}を入れられません。何も足していません`);
  const packagePath = join(root, 'package.json');
  const pkg = readObject(packagePath);
  const scripts = {
    ...(isRecord(pkg.scripts) ? pkg.scripts : {}),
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
  const declared = new Set(paths);
  return changed.filter(
    (path) =>
      !declared.has(path) &&
      path !== 'package.json' &&
      path !== astGrepConfig &&
      !path.startsWith('ast-grep/') &&
      !(installedAstGrep && installFiles.has(posix.basename(path))),
  );
}

async function checkTestChanges(root: string) {
  const config = readConfig(root);
  const changes = await changesWithStatus(root, comparisonBase(root, config));
  const outside = changes.flatMap(({ status, path }) => {
    if (path.startsWith('../')) {
      return [`${path}（package.jsonのディレクトリの外の変更）`];
    }
    if (path.startsWith('.github/')) {
      return [`${path}（.github/の下の変更）`];
    }
    if (status === 'A') {
      return [];
    }
    if (status === 'D') {
      return [`${path}（比較元にあるファイルの削除）`];
    }
    const editable =
      status === 'M' && (path === mutantsRecordFile || matchesAny(path, config.testGlobs));
    return editable ? [] : [`${path}（テストのファイルと${mutantsRecordFile}の外の変更）`];
  });
  assert(
    outside.length === 0,
    `改善の処理が変えてよいファイルの外の変更があります: ${outside.join(', ')}`,
  );
}

const codeFile = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const configFile = /(?:^|\/)(?:\.[^/]+|[^/]+\.config\.[^/]+)$/;

export async function checkPullRequest(
  root: string,
  kind: 'tests' | 'lint',
  manager: PackageManager,
  paths: string[],
) {
  const feedback = spawnSync(manager, ['run', 'check:feedback'], {
    cwd: root,
    stdio: ['ignore', 2, 2],
  });
  assert(feedback.status === 0, 'check:feedbackが通りません。PRを作りません');
  if (kind === 'tests') {
    await checkTestChanges(root);
  }
  const changed = (await changesWithStatus(root, 'HEAD')).map(({ path }) => path);
  assert(changed.length > 0, '作業ツリーに変更がありません。PRを作りません');
  if (kind === 'lint') {
    const normalized = paths.map((path) => posix.normalize(path));
    const code = normalized.filter((path) => codeFile.test(path) && !configFile.test(path));
    assert(
      code.length === 0,
      `--pathに、linterの設定でないコードのファイルがあります: ${code.join(', ')}`,
    );
    const undeclared = lintChangesOutsideDeclared(root, changed, normalized);
    assert(undeclared.length === 0, `--pathに無い変更があります: ${undeclared.join(', ')}`);
  }
}

export function pendingPath(root: string) {
  return resolve(root, gitText(root, ['rev-parse', '--git-dir']).trim(), 'rein/pending-pr.json');
}

export function requireSettled(root: string) {
  const path = pendingPath(root);
  assert(!existsSync(path), `PR作成が未完了です。同じimprove prを再実行してください: ${path}`);
}

function worktreeTree(root: string, dir: string) {
  const tmp = mkdtempSync(join(dir, 'pr-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(tmp, 'index') };
    assert(gitOutput(root, ['read-tree', 'HEAD'], env) !== undefined, 'HEADを読めません');
    assert(gitOutput(root, ['add', '--all', '--', ':/'], env) !== undefined, '変更を読めません');
    const tree = gitOutput(root, ['write-tree'], env);
    assert(nonblank(tree), '変更の内容を記録できません');
    return tree;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

type Pending = {
  branch: string;
  original: string;
  parent: string;
  tree: string;
  index: string;
  request: string;
  commit?: string;
};

function resume(text: string, request: string, prefix: string): Pending {
  const saved: unknown = JSON.parse(text);
  assertObject(saved);
  const { branch, original, parent, tree, index, commit } = saved;
  assert(saved.request === request, '未完了のPRと引数・本文・取り込み先・originが一致しません');
  assert(
    nonblank(branch) &&
      branch.startsWith(prefix) &&
      /^\d{14}$/.test(branch.slice(prefix.length)) &&
      typeof original === 'string' &&
      nonblank(parent) &&
      nonblank(tree) &&
      nonblank(index) &&
      (commit === undefined || nonblank(commit)),
    'PRの再開記録を読めません',
  );
  return { branch, original, parent, tree, index, request, commit };
}

function commitChanges(root: string, saved: Pending, title: string) {
  const { branch, parent, tree } = saved;
  const current = gitText(root, ['branch', '--show-current']).trim();
  const head = gitText(root, ['rev-parse', 'HEAD']).trim();
  if (current !== branch) {
    assert(
      saved.commit === undefined && current === saved.original && head === parent,
      '再開するbranchと一致しません',
    );
    gitText(root, ['switch', '--create', branch]);
  }
  if (head === parent && saved.commit === undefined) {
    gitText(root, ['add', '--all', '--', ':/']);
    assert(gitText(root, ['write-tree']).trim() === tree, 'commit前に差分が変わりました');
    gitText(root, ['commit', '--message', title]);
  }
  const commit = gitText(root, ['rev-parse', 'HEAD']).trim();
  assert(saved.commit === undefined || saved.commit === commit, '再開するcommitと一致しません');
  assert(
    gitText(root, ['log', '-1', '--format=%P%n%T%n%B']).trim() ===
      `${parent}\n${tree}\n${title.trim()}`,
    'commitの親・内容・題が変わっています',
  );
  assert(!gitText(root, ['status', '--porcelain']), 'commit後に新しい変更があります');
  return commit;
}

export function preparePullRequest(
  root: string,
  prefix: string,
  title: string,
  requestData: string[],
) {
  const path = pendingPath(root);
  mkdirSync(dirname(path), { recursive: true });
  const request = sha256(
    JSON.stringify([
      root,
      prefix,
      title,
      gitText(root, ['remote', 'get-url', 'origin']),
      gitText(root, ['remote', 'get-url', '--push', 'origin']),
      ...requestData,
    ]),
  );
  const previous = existsSync(path) ? readFileSync(path, 'utf8') : null;
  const tree = worktreeTree(root, dirname(path));
  const saved: Pending =
    previous === null
      ? {
          branch: prefix + new Date().toISOString().replaceAll(/\D/g, '').slice(0, 14),
          index: gitText(root, ['write-tree']).trim(),
          original: gitText(root, ['branch', '--show-current']).trim(),
          parent: gitText(root, ['rev-parse', 'HEAD']).trim(),
          tree,
          request,
        }
      : resume(previous, request, prefix);
  assert(saved.tree === tree, '未完了のPRと作業ツリーの内容が一致しません');
  const index = gitText(root, ['write-tree']).trim();
  assert(index === saved.index || index === tree, 'ステージ済みの内容が変わったため再開しません');
  if (previous === null) {
    replace(path, null, JSON.stringify(saved));
  }
  const commit = commitChanges(root, saved, title);
  if (saved.commit === undefined) {
    replace(path, previous ?? JSON.stringify(saved), JSON.stringify({ ...saved, commit }));
  }
  const branch = saved.branch;
  const remote = gitText(root, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`]).trim();
  assert(
    remote === '' || remote === `${commit}\trefs/heads/${branch}`,
    'originのbranchが別のcommitを指しています',
  );
  return { path, branch, commit, resuming: previous !== null, needsPush: remote === '' };
}
