import type { ComparisonBase } from './changes.ts';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { posix, resolve } from 'node:path';
import { errorMessage } from './values.ts';

const bufferLimit = 64 * 1024 * 1024;
const gitError = (args: string[], stderr: string) =>
  new Error(`git ${args.join(' ')} failed: ${stderr}`);

function gitSync(cwd: string, args: string[], env?: NodeJS.ProcessEnv) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', env, maxBuffer: bufferLimit });
}

export function gitText(cwd: string, args: string[]) {
  const result = gitSync(cwd, args);
  if (result.error !== undefined) {
    throw gitError(args, result.error.message);
  }
  if (result.status !== 0) {
    throw gitError(args, result.stderr);
  }
  return result.stdout;
}

export function gitOutput(root: string, args: string[], env?: NodeJS.ProcessEnv) {
  const result = gitSync(root, args, env);
  return result.status === 0 && result.error === undefined ? result.stdout.trim() : undefined;
}

/**
 * 参照をcommitのobject idへ解決する。subjectは、診断に書く参照の出どころである。
 * 解決できなければ、gitの示す理由を付けて失敗する。
 */
export function resolveCommit(root: string, ref: string, subject: string): string {
  const unreadable = `${subject}をGitのcommitとして読めません: ${ref}`;
  // -で始まる名前は、gitがオプションとして読む。
  assert(!ref.startsWith('-'), unreadable);
  // :/<文>のような参照は、^{commit}を続けて書けない。object idへ解決してから、commitへたどる。
  let commit = ref;
  for (const suffix of ['', '^{commit}']) {
    const result = gitSync(root, ['rev-parse', '--verify', commit + suffix]);
    commit = result.status === 0 ? result.stdout.trim() : '';
    // ^HEADのような除外の指定は、検証を通って^付きのidになる。object idだけを受け取る。
    if (!/^[0-9a-f]{40,64}$/.test(commit)) {
      const reason = result.error?.message ?? result.stderr.trim();
      assert.fail(reason ? `${unreadable}（${reason}）` : unreadable);
    }
  }
  return commit;
}

/** baseは比較元の候補で、commitはその指すcommit。決められない場合はnullで、reasonがその理由である。 */
type DefaultBase = { base: string; commit: string } | { base: null; reason: string };

/** origin/HEADの指す先を優先し、なければmainとmasterのうち1つだけある方を比較元の候補にする。 */
export function defaultBase(root: string): DefaultBase {
  const verified = (ref: string) => gitOutput(root, ['rev-parse', '--verify', '--quiet', ref]);
  const remoteHead = gitOutput(root, [
    'symbolic-ref',
    '--quiet',
    '--short',
    'refs/remotes/origin/HEAD',
  ]);
  if (remoteHead) {
    // リモートで既定のブランチを改名した後にfetch --pruneすると、指す先のないorigin/HEADが残る。
    const commit = verified(`refs/remotes/${remoteHead}`);
    return commit
      ? { base: remoteHead, commit }
      : { base: null, reason: `origin/HEADの指す先の${remoteHead}がありません` };
  }
  for (const [prefix, label] of [
    ['refs/remotes/origin/', 'origin/'],
    ['refs/heads/', ''],
  ]) {
    const found = ['main', 'master'].flatMap((name) => {
      const commit = verified(`${prefix}${name}`);
      return commit ? [{ base: `${label}${name}`, commit }] : [];
    });
    if (found.length === 1 && found[0]) {
      return found[0];
    }
    if (found.length > 1) {
      return { base: null, reason: `${label}mainと${label}masterの両方があります` };
    }
  }
  return { base: null, reason: 'origin/HEADがなく、mainもmasterもありません' };
}

/** 比較元とHEADに分岐点がない。浅いcloneや、履歴を共有しないbranchがこれに当たる。 */
class NoMergeBase extends Error {}

function git(root: string, args: string[]): Promise<string> {
  const options = { cwd: root, encoding: 'utf8', maxBuffer: bufferLimit } as const;
  return new Promise((done, fail) => {
    execFile('git', args, options, (error, stdout, stderr) => {
      if (error) {
        fail(gitError(args, stderr));
      } else {
        done(stdout);
      }
    });
  });
}

type DiffBase = string | ComparisonBase;

function mergeBase(root: string, base: DiffBase) {
  const commit = typeof base === 'string' ? base : base.commit;
  return git(root, ['merge-base', commit, 'HEAD']).catch((error: unknown) => {
    if (typeof base !== 'string') {
      assert.fail(
        `${base.subject}とHEADの分岐点を求められません: ${base.ref}（${errorMessage(error)}）`,
      );
    }
    throw new NoMergeBase(errorMessage(error));
  });
}

function nulSeparated(text: string): string[] {
  return text.split('\0').filter((path) => path !== '');
}

function prefixOf(root: string) {
  return git(root, ['rev-parse', '--show-prefix']).then((prefix) => prefix.trim());
}

const wholeTree = ['--full-name', '-z', '--', ':/'];

function untrackedPaths(root: string, scope: string[]) {
  return git(root, ['ls-files', '--others', '--exclude-standard', ...scope]).then(nulSeparated);
}

/** An empty requested selection must not turn into the Git command for listing every path. */
export async function untrackedAmong(root: string, paths: string[]) {
  return paths.length ? untrackedPaths(root, ['-z', '--', ...paths]) : [];
}

function outsideRoot(prefix: string, paths: string[]) {
  return paths
    .filter((path) => !path.startsWith(prefix))
    .map((path) => posix.relative(prefix, path));
}

async function trackedChanges(root: string, base: DiffBase, mode: 'all' | 'existing' | 'status') {
  const [merged, untracked, prefix] = await Promise.all([
    mergeBase(root, base),
    untrackedPaths(root, mode === 'status' ? wholeTree : ['-z']),
    prefixOf(root),
  ]);
  const comparison = merged.trim();
  const fields = await git(root, [
    'diff',
    mode === 'status' ? '--name-status' : '--name-only',
    '--no-renames',
    '--no-relative',
    ...(mode === 'existing' ? ['--diff-filter=d'] : []),
    '-z',
    comparison,
  ]).then(nulSeparated);
  return { fields, untracked, prefix, comparison };
}

/**
 * baseとの分岐点と、そこからの変更を返す。
 * changedはrootの中の変更、outsideはrootの外にある追跡済みファイルの変更で、どちらもrootからの相対パスである。
 * topはGitのルートの絶対パスである。
 * --no-renames により rename は旧パスと新パスの両方を数える。
 * existingOnlyなら、削除したパスと改名前のパスを含めない。
 */
export async function changesSince(root: string, base: DiffBase, existingOnly = false) {
  const mode = existingOnly ? 'existing' : 'all';
  const { fields, untracked, prefix, comparison } = await trackedChanges(root, base, mode);
  const up = '../'.repeat(prefix.split('/').filter(Boolean).length);
  const inside = fields
    .filter((path) => path.startsWith(prefix))
    .map((path) => path.slice(prefix.length));
  return {
    comparison,
    changed: [...new Set([...inside, ...untracked])],
    untracked,
    outside: outsideRoot(prefix, fields),
    prefix,
    top: resolve(root, up),
  };
}

export async function untrackedOutsideRoot(root: string): Promise<string[]> {
  const [prefix, untracked] = await Promise.all([prefixOf(root), untrackedPaths(root, wholeTree)]);
  return outsideRoot(prefix, untracked);
}

export async function changesWithStatus(root: string, base: DiffBase) {
  const { fields, untracked, prefix } = await trackedChanges(root, base, 'status');
  const fromRoot = (path: string) => posix.relative(prefix, path);
  return [
    ...fields.flatMap((status, index) =>
      index % 2 === 0 ? [{ status, path: fromRoot(fields[index + 1] ?? '') }] : [],
    ),
    ...untracked.map((path) => ({ status: 'A', path: fromRoot(path) })),
  ];
}
