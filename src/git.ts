import { isUtf8 } from 'node:buffer';
import type { ComparisonBase } from './changes.ts';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { posix, resolve } from 'node:path';
import { errorMessage } from './values.ts';

const bufferLimit = 64 * 1024 * 1024;
const gitError = (args: string[], stderr: string) =>
  new Error(`git ${args.join(' ')} failed: ${stderr}`);

export function gitPathList(top: string, args: string[]) {
  const { status, error, stdout } = spawnSync('git', args, { cwd: top, maxBuffer: bufferLimit });
  if (status !== 0 || error || !isUtf8(stdout)) {
    return undefined;
  }
  if (!stdout.length) {
    return [];
  }
  return stdout.at(-1) === 0
    ? stdout.toString('utf8', 0, stdout.length - 1).split('\0')
    : undefined;
}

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
  const simpleRefName = /^[A-Za-z_][A-Za-z0-9_/-]*$/.test(ref) && !/^[0-9a-f]+$/i.test(ref);
  return objectIdOf(`${simpleRefName ? ref : objectIdOf(ref)}^{commit}`);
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

function mergeBase(root: string, commit: string) {
  return git(root, ['merge-base', commit, 'HEAD']).then((output) => output.trim());
}

function nulSeparated(text: string): string[] {
  return text.split('\0').filter((path) => path !== '');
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

function diffPaths(root: string, revisions: string[], existingOnly = false) {
  return git(root, [
    'diff',
    '--name-only',
    '--no-renames',
    '--no-relative',
    ...(existingOnly ? ['--diff-filter=d'] : []),
    '-z',
    ...revisions,
  ]).then(nulSeparated);
}

function readPrefix(root: string) {
  return git(root, ['rev-parse', '--show-prefix']).then((output) => output.trimEnd());
}

export async function changesSince(root: string, base: ComparisonBase, existingOnly = false) {
  const merged = mergeBase(root, base.commit).catch((error: unknown) => {
    assert.fail(
      `${base.diagnosticSubject}とHEADの分岐点を求められません: ${base.ref}（${errorMessage(error)}）`,
    );
  });
  const [fields, untracked, prefix] = await Promise.all([
    merged.then((commit) => diffPaths(root, [commit], existingOnly)),
    untrackedPaths(root, ['-z']),
    readPrefix(root),
  ]);
  const up = '../'.repeat(prefix.split('/').filter(Boolean).length);
  const inside = fields
    .filter((path) => path.startsWith(prefix))
    .map((path) => path.slice(prefix.length));
  return {
    mergeBaseCommit: await merged,
    changedInRoot: [...new Set([...inside, ...untracked])],
    untracked,
    changedOutsideRoot: outsideRoot(prefix, fields),
    prefix,
    gitRootPath: resolve(root, up),
  };
}

export async function changesSinceMergeBase(root: string, commit: string, expectTracked: boolean) {
  const tracked = diffPaths(root, ['--merge-base', commit]).catch(async () =>
    diffPaths(root, [await mergeBase(root, commit)]),
  );
  const [fields, untracked, prefix] = await Promise.all([
    tracked,
    untrackedPaths(root, ['-z']),
    expectTracked
      ? readPrefix(root)
      : tracked.then((paths) => (paths.length === 0 ? '' : readPrefix(root))),
  ]);
  const paths = prefix === '' ? fields : fields.map((path) => posix.relative(prefix, path));
  return [...paths, ...untracked];
}

export async function untrackedOutsideRoot(root: string, top: string): Promise<string[]> {
  if (root === top) {
    return [];
  }
  return outsideRoot(posix.relative(top, root) + '/', await untrackedPaths(root, wholeTree));
}
