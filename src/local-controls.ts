import assert from 'node:assert/strict';
import { lstatSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { FailureAlreadyReported } from './command.ts';
import { errorMessage } from './values.ts';
import { matchesAny, readConfig } from './config.ts';
import { gitText } from './git.ts';
import { bunTestCopies } from './mutation-copy.ts';
import { fingerprint } from './verification-versions.ts';

type Snapshot = Record<string, string>;
type Edit = { path: string; before: string | null };
type Observation = { snapshot: unknown; hits: Set<string> };

export function workingPaths(root: string) {
  const changed = gitText(root, [
    'diff',
    '--name-only',
    '--relative',
    '--no-renames',
    '-z',
    'HEAD',
    '--',
    '.',
  ]);
  const other = gitText(root, ['ls-files', '--others', '--exclude-standard', '-z']);
  return (changed + other).split('\0').filter(Boolean).sort();
}

export function controls(
  root: string,
  edits: Edit[],
  final: Snapshot,
  history: Observation[],
  initial: Snapshot,
  required: string[],
  inspect: (cwd: string, env: NodeJS.ProcessEnv, missing: string[]) => Promise<Set<string>>,
) {
  const cache = [...history];
  const before = new Map(edits.map((edit) => [edit.path, edit.before]));
  const pathsAtHead = new Set(
    gitText(root, [
      '--literal-pathspecs',
      'ls-tree',
      '-z',
      '--name-only',
      'HEAD',
      '--',
      ...new Set([...Object.keys(final), ...required]),
    ]).split('\0'),
  );
  const absent = new Set(required.filter((path) => !pathsAtHead.has(path)));
  async function observe(paths: string[], previous: string[], deleted: string[] = []) {
    const snapshot = { ...final };
    const replacements = new Map<string, string>();
    for (const path of paths) {
      const content =
        previous.includes(path) && initial[path] !== undefined ? before.get(path) : undefined;
      if (typeof content === 'string') {
        snapshot[path] = fingerprint(Buffer.from(content));
        replacements.set(path, content);
      } else {
        delete snapshot[path];
      }
    }
    const known = cache.findLast((row) => isDeepStrictEqual(row.snapshot, snapshot));
    if (known && !deleted.length) {
      return known.hits;
    }
    const hits = await bunTestCopies(root)(async (copy) => {
      const restore = [...deleted];
      for (const path of paths) {
        const target = join(copy.root, path);
        assert(fingerprint(readFileSync(target)) === final[path], '対照の入力が変わりました');
        const content = replacements.get(path);
        if (content !== undefined) {
          writeFileSync(target, content);
        } else if (pathsAtHead.has(path)) {
          restore.push(path);
        } else {
          rmSync(target);
        }
      }
      if (restore.length) {
        gitText(copy.root, [
          '--literal-pathspecs',
          'restore',
          '--source=HEAD',
          '--worktree',
          '--',
          ...restore,
        ]);
      }
      return inspect(
        copy.root,
        copy.env,
        paths.filter((path) => absent.has(path) && !replacements.has(path)),
      );
    });
    if (!deleted.length) {
      cache.push({ snapshot, hits });
    }
    return hits;
  }

  async function minimize(id: string, candidates: string[], previous: string[]) {
    if ((await observe(candidates, previous)).has(id)) {
      return [];
    }
    async function reduce(files: string[], removed: string[], index = 0): Promise<string[]> {
      const path = files[index];
      if (files.length === 1 || path === undefined) {
        return files;
      }
      if (!(await observe([...removed, path], previous)).has(id)) {
        return reduce(files, removed, index + 1);
      }
      return reduce(
        files.filter((file) => file !== path),
        [...removed, path],
      );
    }
    return reduce(candidates, []);
  }
  const resolve = async (id: string, candidates: string[], oldSources: string[] = []) => {
    const requiredBefore = id.startsWith('fault:') ? [...absent] : [];
    const destinations = candidates.filter(
      (path) =>
        !oldSources.includes(path) && initial[path] !== undefined && !requiredBefore.includes(path),
    );
    try {
      const files = await minimize(id, candidates, requiredBefore);
      if (files.length && destinations.length) {
        const prior = await minimize(id, candidates, [...requiredBefore, ...destinations]);
        if (!isDeepStrictEqual(files, prior)) {
          return [];
        }
      }
      return files;
    } catch (error) {
      if (error instanceof FailureAlreadyReported) {
        throw error;
      }
      throw new Error(
        '対照を比較できません（' + id + '、' + candidates.join(', ') + '）: ' + errorMessage(error),
        { cause: error },
      );
    }
  };

  async function head() {
    const { testGlobs } = readConfig(root);
    for (const entry of gitText(root, ['ls-files', '-v', '-z']).split('\0')) {
      if (/^[a-zS] /.test(entry)) {
        const path = entry.slice(2);
        const flag = entry.startsWith('S ') ? 'skip-worktree' : 'assume-unchanged';
        assert(
          !matchesAny(path, testGlobs),
          flag + ' により HEAD との差分を確認できません: ' + path,
        );
      }
    }
    const deleted = workingPaths(root).filter(
      (path) => matchesAny(path, testGlobs) && final[path] === undefined,
    );
    for (const path of deleted) {
      assert(
        !lstatSync(join(root, path), { throwIfNoEntry: false }),
        'HEAD 対照で扱えないテストの変更です: ' + path,
      );
    }
    return observe(Object.keys(final), [], deleted);
  }
  return { head, resolve };
}
