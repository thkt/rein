import {
  generatedPath,
  recordablePath,
  listingKey,
  parsedKey,
  type ListingKind,
} from './record-changes.ts';
import { scanPaths } from './classification.ts';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { AffectedChanges } from './changes.ts';
import { pathStat, relativeInside, repoPath } from './config.ts';
import { bunfigBasis } from './bunfig.ts';
import { sha256, tryRead } from './values.ts';
import { gitText } from './git.ts';
import { lockfileNames } from './lockfiles.ts';

export function inputKey(root: string, path: string): string {
  return tryRead(() => repoPath(root, path) || '.') ?? resolve(root, path);
}

function ignoredPaths(top: string): (fromTop: string) => boolean {
  let ignored: Set<string> | undefined;
  return (fromTop) => {
    ignored ??= new Set(
      gitText(top, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'])
        .split('\0')
        .filter((path) => path !== '')
        .map((path) => path.replace(/\/$/, '')),
    );
    const segments = fromTop.split('/');
    return segments.some(
      (_, index) => ignored?.has(segments.slice(0, index + 1).join('/')) === true,
    );
  };
}

type Workspace = { root: string; top: string; ignored: (fromTop: string) => boolean };

function listedPaths(workspace: Workspace, absolute: string, kind: ListingKind) {
  return scanPaths(
    '',
    (prefix) => readdirSync(resolve(absolute, prefix), { withFileTypes: true }),
    (entry, path) => {
      const local = relativeInside(workspace.top, join(absolute, path));
      return (
        entry.name !== '.git' &&
        (local === undefined || (!generatedPath(local) && !workspace.ignored(local)))
      );
    },
    kind,
  );
}

function inputHash(workspace: Workspace, key: string): string {
  const { path, kind } = parsedKey(key);
  const absolute = resolve(workspace.root, path);
  const stats = pathStat(absolute, 'record');
  if (stats === undefined) {
    return 'missing';
  }
  if (kind !== undefined && stats.isDirectory()) {
    const listed = listedPaths(workspace, absolute, kind);
    return `${kind}:${sha256(JSON.stringify(listed.sort()))}`;
  }
  return stats.isFile() ? sha256(readFileSync(absolute)) : 'type:other';
}

export function readInputs(
  workspace: Workspace,
  reads: Iterable<string>,
  kind?: ListingKind,
): string[] {
  return [...reads].flatMap((path) => {
    const key = inputKey(workspace.root, path);
    const fromTop = relativeInside(workspace.top, resolve(workspace.root, key));
    const recordable =
      fromTop !== undefined &&
      recordablePath(fromTop, '/') &&
      (kind === undefined || !workspace.ignored(fromTop));
    return recordable ? [listingKey(key, kind)] : [];
  });
}

export function diffHashes(
  workspace: Workspace,
  paths: string[],
  contents = new Map<string, string>(),
) {
  for (const path of paths) {
    const key = inputKey(workspace.root, path);
    if (!contents.has(key)) {
      contents.set(key, tryRead(() => inputHash(workspace, key)) ?? 'unreadable');
    }
  }
  return contents;
}

export function cachedHash(workspace: Workspace) {
  const cache = new Map<string, string>();
  const hash = (path: string) => inputHash(workspace, path);
  return (path: string) => cache.getOrInsertComputed(path, hash);
}

export function snapshot(
  root: string,
  {
    gitRootPath: top,
    existingAncestorLockfiles,
    changedInRootAndAncestorLockfiles,
  }: AffectedChanges,
) {
  const workspace = { root, top, ignored: ignoredPaths(top) };
  const hash = cachedHash(workspace);
  const contents = diffHashes(workspace, changedInRootAndAncestorLockfiles);
  const files = [
    ...readdirSync(import.meta.dir)
      .filter((path) => path.endsWith('.ts'))
      .sort()
      .map((path) => join(import.meta.dir, path)),
    '.rein/config.json',
    'package.json',
    ...lockfileNames,
    ...existingAncestorLockfiles,
  ];
  const basis = sha256(
    JSON.stringify([process.version, process.versions.bun, bunfigBasis(root), ...files.map(hash)]),
  );
  return { workspace, contents, hash, basis };
}

export type StartSnapshot = ReturnType<typeof snapshot>;
