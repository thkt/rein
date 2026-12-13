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

export function gitDirectory(root: string) {
  return resolve(root, gitText(root, ['rev-parse', '--git-dir']).replace(/\n$/, ''));
}

export function gitOutput(root: string, args: string[], env?: NodeJS.ProcessEnv) {
  const result = gitSync(root, args, env);
  return result.status === 0 && result.error === undefined
    ? result.stdout.replace(/\n$/, '')
    : undefined;
}

export function resolveCommit(root: string, ref: string, diagnosticSubject: string): string {
  const unreadable = `${diagnosticSubject}をGitのcommitとして読めません: ${ref}`;
  const gitReadsAsOption = ref.startsWith('-');
  assert(!gitReadsAsOption, unreadable);
  const objectIdOf = (revision: string) => {
    const result = gitSync(root, ['rev-parse', '--verify', revision]);
    const objectId = result.status === 0 ? result.stdout.trim() : '';
    const isObjectIdAlone = /^[0-9a-f]{40,64}$/.test(objectId);
    if (!isObjectIdAlone) {
      const reason = result.error?.message ?? result.stderr.trim();
      assert.fail(reason ? `${unreadable}（${reason}）` : unreadable);
    }
    return objectId;
  };
  return objectIdOf(`${objectIdOf(ref)}^{commit}`);
}

type DefaultBase = { base: string; commit: string } | { base: null; reason: string };

export function defaultBase(root: string): DefaultBase {
  const remoteHead = gitOutput(root, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  if (remoteHead !== undefined && remoteHead !== '') {
    const base = remoteHead.replace(/^refs\/remotes\//, '');
    const commit = gitOutput(root, ['rev-parse', '--verify', '--quiet', remoteHead]);
    return commit !== undefined && commit !== ''
      ? { base, commit }
      : { base: null, reason: `origin/HEADの指す先の${base}がありません` };
  }
  const names = ['main', 'master'];
  const groups = [
    ['refs/remotes/origin/', 'origin/'],
    ['refs/heads/', ''],
  ] as const;
  const refs = gitText(root, [
    'for-each-ref',
    '--format=%(refname) %(objectname)',
    ...groups.flatMap(([prefix]) => names.map((name) => prefix + name)),
  ]).split('\n');
  for (const [prefix, label] of groups) {
    const found = names.flatMap((name) => {
      const ref = prefix + name + ' ';
      const commit = refs.find((line) => line.startsWith(ref))?.slice(ref.length);
      return commit === undefined ? [] : [{ base: label + name, commit }];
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
        `${base.diagnosticSubject}とHEADの分岐点を求められません: ${base.ref}（${errorMessage(error)}）`,
      );
    }
    throw new NoMergeBase(errorMessage(error));
  });
}

function nulSeparated(text: string): string[] {
  return text.split('\0').filter((path) => path !== '');
}

function prefixOf(root: string) {
  return git(root, ['rev-parse', '--show-prefix']).then((prefix) => prefix.trimEnd());
}

const wholeTree = ['--full-name', '-z', '--', ':/'];

function untrackedPaths(root: string, scope: string[]) {
  return git(root, ['ls-files', '--others', '--exclude-standard', ...scope]).then(nulSeparated);
}

export async function isUntracked(root: string, path: string) {
  return (await untrackedPaths(root, ['-z', '--', path])).length > 0;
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
  const mergeBaseCommit = merged.trim();
  const fields = await git(root, [
    'diff',
    mode === 'status' ? '--name-status' : '--name-only',
    '--no-renames',
    '--no-relative',
    ...(mode === 'existing' ? ['--diff-filter=d'] : []),
    '-z',
    mergeBaseCommit,
  ]).then(nulSeparated);
  return { fields, untracked, prefix, mergeBaseCommit };
}

export async function changesSince(root: string, base: DiffBase, existingOnly = false) {
  const mode = existingOnly ? 'existing' : 'all';
  const { fields, untracked, prefix, mergeBaseCommit } = await trackedChanges(root, base, mode);
  const up = '../'.repeat(prefix.split('/').filter(Boolean).length);
  const inside = fields
    .filter((path) => path.startsWith(prefix))
    .map((path) => path.slice(prefix.length));
  return {
    mergeBaseCommit,
    changedInRoot: [...new Set([...inside, ...untracked])],
    untracked,
    changedOutsideRoot: outsideRoot(prefix, fields),
    prefix,
    gitRootPath: resolve(root, up),
  };
}

export async function untrackedOutsideRoot(root: string, top: string): Promise<string[]> {
  if (root === top) {
    return [];
  }
  return outsideRoot(posix.relative(top, root) + '/', await untrackedPaths(root, wholeTree));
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
