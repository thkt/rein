import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { gitOutput, gitText } from './git.ts';
import { replace } from './improve-files.ts';
import { assertObject, nonblank, sha256 } from './values.ts';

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
