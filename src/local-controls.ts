import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { gitText } from './git.ts';
import { bunTestCopies } from './mutation-copy.ts';
import { fingerprint } from './verification-versions.ts';

type Snapshot = Record<string, string>;
type Edit = { path: string; before: string | null };
type Observation = { snapshot: unknown; hits: Set<string> };

export function controls(
  root: string,
  edits: Edit[],
  final: Snapshot,
  history: Observation[],
  initial: Snapshot,
  inspect: (cwd: string, env: NodeJS.ProcessEnv) => Promise<Set<string>>,
) {
  const cache = [...history];
  const before = new Map(edits.map((edit) => [edit.path, edit.before]));
  async function observe(paths: string[], previous: boolean) {
    const snapshot = { ...final };
    const replacements = new Map<string, string>();
    for (const path of paths) {
      const content = previous && initial[path] !== undefined ? before.get(path) : undefined;
      if (typeof content === 'string') {
        snapshot[path] = fingerprint(Buffer.from(content));
        replacements.set(path, content);
      } else {
        delete snapshot[path];
      }
    }
    const known = cache.findLast((row) => isDeepStrictEqual(row.snapshot, snapshot));
    if (known) {
      return known.hits;
    }
    const hits = await bunTestCopies(root)(async (copy) => {
      for (const path of paths) {
        const target = join(copy.root, path);
        assert(fingerprint(readFileSync(target)) === final[path], '対照の入力が変わりました');
        const content = replacements.get(path);
        if (content !== undefined) {
          writeFileSync(target, content);
        } else if (gitText(copy.root, ['ls-tree', '-z', 'HEAD', '--', ':(literal)' + path])) {
          gitText(copy.root, ['restore', '--source=HEAD', '--worktree', '--', ':(literal)' + path]);
        } else {
          rmSync(target);
        }
      }
      return inspect(copy.root, copy.env);
    });
    cache.push({ snapshot, hits });
    return hits;
  }

  async function minimize(id: string, candidates: string[], previous: boolean) {
    if ((await observe(candidates, previous)).has(id)) {
      return [];
    }
    async function reduce(files: string[], removed: string[]): Promise<string[]> {
      if (files.length === 1) {
        return files;
      }
      const redundant = await Array.fromAsync(files, async (path) =>
        (await observe([...removed, path], previous)).has(id),
      );
      const index = redundant.indexOf(true);
      const path = files[index];
      if (path === undefined) {
        return files;
      }
      return reduce(
        files.filter((file) => file !== path),
        [...removed, path],
      );
    }
    return reduce(candidates, []);
  }
  return async (id: string, candidates: string[], checkPrevious = true) => {
    const files = await minimize(id, candidates, false);
    if (checkPrevious && files.length && candidates.some((path) => initial[path] !== undefined)) {
      const prior = await minimize(id, candidates, true);
      if (!isDeepStrictEqual(files, prior)) {
        return [];
      }
    }
    return files;
  };
}
