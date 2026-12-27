import { withoutGitLocation, withTemporaryDirectory } from './process-environment.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  constants,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { copyFile, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { gitOutput } from './git.ts';
import { errorMessage, tryRead } from './values.ts';

type Head = { top: string; commit: string; branch: string | undefined };
export type Copy = { root: string; report: string; env: NodeJS.ProcessEnv };

export class Unobserved extends Error {}

function git(cwd: string, env: NodeJS.ProcessEnv, args: string[]) {
  const result = spawnSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(' ')}が${result.signal ?? result.status}で終わりました: ${result.stderr.trim()}`,
    );
  }
  return result.stdout;
}

function exists(path: string) {
  return tryRead(() => lstatSync(path)) !== undefined;
}

const copyConcurrency = 8;
const copyOptions = {
  recursive: true,
  verbatimSymlinks: true,
  force: true,
  mode: constants.COPYFILE_FICLONE,
};

function copyEntry(from: string, to: string) {
  mkdirSync(dirname(to), { recursive: true });
  cpSync(from, to, copyOptions);
}

async function copyModules(from: string, to: string) {
  const stat = lstatSync(from);
  if (!stat.isDirectory()) {
    copyEntry(from, to);
    return;
  }
  const entries = readdirSync(from);
  const cache = '.vitest-cache';
  const skipCache = entries.includes(cache) && lstatSync(join(from, cache)).isDirectory();
  const names = skipCache ? entries.filter((name) => name !== cache) : entries;
  const parallel =
    process.platform === 'darwin' &&
    process.versions.bun !== undefined &&
    names.length >= copyConcurrency &&
    !names.includes('.bun') &&
    !names.includes('.pnpm');
  if (!parallel && !skipCache) {
    copyEntry(from, to);
    return;
  }
  mkdirSync(to, { recursive: true });
  if (parallel) {
    await copyInParallel(names, (name) => cp(join(from, name), join(to, name), copyOptions));
  } else {
    for (const name of names) {
      cpSync(join(from, name), join(to, name), copyOptions);
    }
  }
  chmodSync(to, stat.mode & 0o777);
}

async function copyInParallel(
  entries: string[] | Set<string>,
  copy: (name: string) => Promise<void>,
) {
  const pending = entries.values();
  const worker = () => Array.fromAsync(pending, copy);
  const results = await Promise.allSettled(Array.from({ length: copyConcurrency }, worker));
  for (const result of results) {
    if (result.status === 'rejected') {
      throw result.reason;
    }
  }
}

function readHead(root: string, env: NodeJS.ProcessEnv): Head {
  const info = gitOutput(
    root,
    ['rev-parse', '--show-toplevel', 'HEAD^{commit}', '--symbolic-full-name', 'HEAD'],
    env,
  );
  const [, directory, oid, ref] =
    info?.match(/^(.+)\n([0-9a-f]{40}|[0-9a-f]{64})\n(HEAD|refs\/heads\/[^\n]+)$/s) ?? [];
  if (directory !== undefined && oid !== undefined && ref !== undefined) {
    return { top: realpathSync(directory), commit: oid, branch: ref === 'HEAD' ? undefined : ref };
  }
  const top = gitOutput(root, ['rev-parse', '--show-toplevel'], env);
  if (top === undefined || top === '') {
    throw new Unobserved('導入先のGitのrepoを読めないため、写しを作れません');
  }
  const commit = tryRead(() =>
    git(root, env, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']),
  );
  if (commit === undefined || commit.trim() === '') {
    throw new Unobserved('導入先のHEADにcommitがないため、写しを作れません');
  }
  const branch = tryRead(() => git(root, env, ['symbolic-ref', '--quiet', 'HEAD']))?.trim();
  return {
    top: realpathSync(top),
    commit: commit.trim(),
    branch: branch === '' ? undefined : branch,
  };
}

function overlappingPaths(paths: Set<string>) {
  const names = new Set(paths.values().map((path) => path.normalize().toLowerCase()));
  return (
    names.size !== paths.size ||
    names.values().some((path) => {
      for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) {
        if (names.has(path.slice(0, i))) {
          return true;
        }
      }
      return false;
    })
  );
}

async function copyWorktree(top: string, copyTop: string, paths: Set<string>) {
  if (overlappingPaths(paths)) {
    for (const path of paths) {
      const from = join(top, path);
      if (exists(from)) {
        copyEntry(from, join(copyTop, path));
      }
    }
    return;
  }
  await copyInParallel(paths, async (path) => {
    const from = join(top, path);
    const stat = tryRead(() => lstatSync(from));
    if (!stat) {
      return;
    }
    const to = join(copyTop, path);
    if (stat.isFile()) {
      mkdirSync(dirname(to), { recursive: true });
      await copyFile(from, to, copyOptions.mode);
    } else {
      copyEntry(from, to);
    }
  });
}

async function makeCopy(head: Head, copyTop: string, env: NodeJS.ProcessEnv) {
  const { top, commit, branch } = head;
  git(top, env, ['clone', '--shared', '--no-checkout', '--quiet', top, copyTop]);
  git(copyTop, env, ['remote', 'remove', 'origin']);
  if (branch === undefined) {
    git(copyTop, env, ['update-ref', '--no-deref', 'HEAD', commit]);
  } else {
    git(copyTop, env, ['update-ref', branch, commit]);
    git(copyTop, env, ['symbolic-ref', 'HEAD', branch]);
  }
  for (const ref of git(copyTop, env, ['for-each-ref', '--format=%(refname)', 'refs/heads'])
    .split('\n')
    .filter((name) => name !== '' && name !== branch)) {
    git(copyTop, env, ['update-ref', '-d', ref]);
  }
  const entries = git(top, env, ['ls-files', '-z', '-t', '-co', '--exclude-standard']);
  const paths = new Set<string>();
  const manifests = new Set<string>();
  for (const entry of entries.split('\0').filter(Boolean)) {
    assert(entry[1] === ' ');
    const path = entry.slice(2);
    paths.add(path);
    if (!entry.startsWith('? ') && basename(path) === 'package.json') {
      manifests.add(path);
    }
  }
  await copyWorktree(top, copyTop, paths);
  git(copyTop, env, ['reset', '--quiet']);
  await Array.fromAsync(manifests, async (manifest) => {
    const modules = join(dirname(manifest), 'node_modules');
    if (exists(join(top, modules)) && !exists(join(copyTop, modules))) {
      await copyModules(join(top, modules), join(copyTop, modules));
    }
  });
}

export function projectCopies(
  root: string,
  environment: NodeJS.ProcessEnv,
  report: string,
  assertNotCancelled?: () => void,
) {
  const env = withoutGitLocation(environment);
  const head = readHead(root, env);
  const relativeRoot = relative(head.top, realpathSync(root));
  async function withCopy<T>(body: (copy: Copy) => Promise<T>) {
    using directory = mkdtempDisposableSync(join(tmpdir(), 'rein-mutation-'));
    const temp = realpathSync(directory.path);
    const copyTop = join(temp, 'repo');
    try {
      await makeCopy(head, copyTop, env);
    } catch (error) {
      assertNotCancelled?.();
      throw new Unobserved(`写しを作れません（${errorMessage(error)}）`);
    }
    assertNotCancelled?.();
    const temporary = join(temp, 'tmp');
    mkdirSync(temporary);
    return await body({
      root: join(copyTop, relativeRoot),
      report: join(temp, report),
      env: withTemporaryDirectory(env, temporary),
    });
  }

  return { withCopy, commit: head.commit };
}
