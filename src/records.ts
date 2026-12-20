import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { scanPaths } from './classification.ts';
import {
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, posix, resolve } from 'node:path';
import type { AffectedChanges } from './changes.ts';
import type { RecordedInputs } from './record-modules.ts';
import { type FeedbackConfig, pathStat, relativeInside, repoPath } from './config.ts';
import {
  assertObject,
  errorMessage,
  hasErrorCode,
  readObject,
  sha256,
  stringRecord,
  tryRead,
} from './values.ts';
import { changesSince, gitOutput, gitText, untrackedOutsideRoot } from './git.ts';
import { writePlaced } from './installed.ts';
import { lockfileNames } from './lockfiles.ts';

type Entry = { basis: string; inputs: Record<string, string>; failed?: true };
type DependencyRecords =
  | { kind: 'missing' }
  | { kind: 'rejected'; reason: string; error?: unknown }
  | { kind: 'valid'; entries: Map<string, Entry> };

export type FileUpdate = 'keepPrevious' | 'dropRecord' | { inputs: Set<string>; failed: boolean };
type ListingKind = 'list' | 'tree';

export const recordsDirectoryName = '.rein-records';
const recordsVersion = 4;
const unlistedNames = new Set(['.git', recordsDirectoryName]);
const unrecordedSegments = new Set(['node_modules', ...unlistedNames]);

export function verifiedPath(root: string): string {
  return join(root, recordsDirectoryName, 'verified.json');
}

export function recordsDirectory(root: string): string {
  const directory = join(root, recordsDirectoryName);
  const ignore = join(directory, '.gitignore');
  if (tryRead(() => readFileSync(ignore, 'utf8')) !== '*\n') {
    writePlaced(ignore, '*\n');
  }
  return directory;
}

function inputKey(root: string, path: string): string {
  return tryRead(() => repoPath(root, path) || '.') ?? resolve(root, path);
}

function listingKey(path: string, kind?: ListingKind): string {
  return kind === undefined ? path : `${path}\0${kind}`;
}

function parsedKey(key: string): { path: string; kind: ListingKind | undefined } {
  const [path = key, kind] = key.split('\0');
  return { path, kind: kind === 'list' || kind === 'tree' ? kind : undefined };
}

function readDependencyRecords(
  root: string,
  relocate?: (key: string) => string,
): DependencyRecords {
  const path = join(root, recordsDirectoryName, 'records.json');
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) {
      return { kind: 'missing' };
    }
    return {
      kind: 'rejected',
      error,
      reason: `${path} を読めないため、記録なしとして扱います: ${errorMessage(error)}`,
    };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    assertObject(parsed);
    assert(parsed.version === recordsVersion);
    assertObject(parsed.tests);
    const entries = new Map<string, Entry>();
    for (const [file, value] of Object.entries(parsed.tests)) {
      assertObject(value);
      assert(typeof value.basis === 'string');
      assert(value.failed === undefined || value.failed === true);
      let inputs = stringRecord(value.inputs);
      if (relocate) {
        inputs = Object.fromEntries(
          Object.entries(inputs).map(([key, digest]) => [relocate(key), digest]),
        );
      }
      entries.set(file, { basis: value.basis, inputs, ...(value.failed ? { failed: true } : {}) });
    }
    return { kind: 'valid', entries };
  } catch {
    return { kind: 'rejected', reason: `${path} の形が不正なため、記録なしとして扱います` };
  }
}

export function recordedInputs(root: string) {
  const loaded = readDependencyRecords(root);
  return loaded.kind === 'valid'
    ? new Set(loaded.entries.values().flatMap(({ inputs }) => Object.keys(inputs)))
    : undefined;
}

export function localFailedQuality(root: string, quality: string[]) {
  const loaded = readDependencyRecords(root);
  return loaded.kind === 'valid' ? quality.filter((file) => loaded.entries.get(file)?.failed) : [];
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
      return !unlistedNames.has(entry.name) && (local === undefined || !workspace.ignored(local));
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

function worktreeEntries(root: string, top: string): Map<string, Entry>[] {
  const prefix = posix.relative(top, root);
  const common = gitOutput(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const listed = (gitOutput(root, ['worktree', 'list', '--porcelain', '-z']) ?? '')
    .split('\0')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
  const submoduleTop =
    common === undefined ? undefined : gitOutput(common, ['rev-parse', '--show-toplevel']);
  const candidates = [
    ...(common === undefined ? [] : [dirname(common)]),
    ...(submoduleTop === undefined ? [] : [submoduleTop]),
    ...listed,
  ];
  const resolved = candidates.map((candidate) => tryRead(() => realpathSync(candidate)));
  const others = new Set(resolved.filter((path) => path !== undefined));
  others.delete(top);
  return [...others].flatMap((other) => {
    const loaded = readDependencyRecords(join(other, prefix), (key) => {
      const { path, kind } = parsedKey(key);
      const local = isAbsolute(path) ? relativeInside(other, path) : undefined;
      return listingKey(local === undefined ? path : join(top, local), kind);
    });
    return loaded.kind === 'valid' ? [loaded.entries] : [];
  });
}

const noRecords = '依存記録がありません';
const staleRecords = '依存記録が古いため採用しません';

function readInputs(workspace: Workspace, reads: Iterable<string>, kind?: ListingKind): string[] {
  return [...reads].flatMap((path) => {
    const key = inputKey(workspace.root, path);
    const fromTop = relativeInside(workspace.top, resolve(workspace.root, key));
    const recordable =
      fromTop !== undefined &&
      !fromTop.split('/').some((segment) => unrecordedSegments.has(segment)) &&
      (kind === undefined || !workspace.ignored(fromTop));
    return recordable ? [listingKey(key, kind)] : [];
  });
}

function diffHashes(workspace: Workspace, paths: string[], contents = new Map<string, string>()) {
  for (const path of paths) {
    const key = inputKey(workspace.root, path);
    if (!contents.has(key)) {
      contents.set(key, tryRead(() => inputHash(workspace, key)) ?? 'unreadable');
    }
  }
  return contents;
}

function changedDuringRun(
  before: Map<string, string>,
  after: Map<string, string>,
): (key: string) => boolean {
  const changed = new Set<string>();
  before.forEach((hash, path) => {
    if (after.get(path) !== hash) {
      changed.add(path);
    }
  });
  after.forEach((_, path) => {
    if (!before.has(path)) {
      changed.add(path);
    }
  });
  const listings = { list: new Set<string>(), tree: new Set<string>() };
  for (const path of changed) {
    const was = before.get(path);
    const now = after.get(path);
    const contentEditOnly =
      was !== undefined && now !== undefined && was !== 'missing' && now !== 'missing';
    if (contentEditOnly) {
      continue;
    }
    let parent = posix.dirname(path);
    listings.list.add(parent);
    while (!listings.tree.has(parent)) {
      listings.tree.add(parent);
      parent = posix.dirname(parent);
    }
  }
  return (key: string) => {
    const { path, kind } = parsedKey(key);
    return changed.has(path) || (kind !== undefined && listings[kind].has(path));
  };
}

function cachedHash(workspace: Workspace) {
  const cache = new Map<string, string>();
  const hash = (path: string) => inputHash(workspace, path);
  return (path: string) => cache.getOrInsertComputed(path, hash);
}

function snapshot(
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
    '.rein.json',
    'bunfig.toml',
    'package.json',
    ...lockfileNames,
    ...existingAncestorLockfiles,
  ];
  const basis = sha256(JSON.stringify([process.version, process.versions.bun, ...files.map(hash)]));
  return { workspace, contents, hash, basis };
}

export type StartSnapshot = ReturnType<typeof snapshot>;

const verifiedVersion = 1;

export function openVerified(
  root: string,
  runner: FeedbackConfig['runner'],
  changes: AffectedChanges,
) {
  const state = tryRead(() => {
    const paths = changes.changedInRootAndAncestorLockfiles;
    const start = snapshot(root, changes);
    const { contents, basis } = start;
    const readable = paths.flatMap((path) => {
      const hash = contents.get(inputKey(root, path));
      return hash === undefined || hash === 'unreadable' ? [] : [[path, hash] as const];
    });
    if (runner === 'vitest') {
      const nodeVersion = execFileSync('node', ['--version'], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      assert(nodeVersion.length > 0);
      return { start: undefined, readable, basis: sha256(JSON.stringify([basis, nodeVersion])) };
    }
    return { start, readable, basis };
  });
  if (!state) {
    return { start: undefined, unchanged: new Set<string>(), save: () => {} };
  }
  const { readable, basis } = state;
  const recorded = tryRead(() => {
    const data = readObject(verifiedPath(root));
    return data.version === verifiedVersion &&
      data.comparison === changes.mergeBaseCommit &&
      data.basis === basis
      ? stringRecord(data.files)
      : undefined;
  });
  return {
    start: state.start,
    unchanged: new Set(
      readable.filter(([path, hash]) => recorded?.[path] === hash).map(([path]) => path),
    ),
    save() {
      try {
        saveRecordFile(root, 'verified.json', {
          version: verifiedVersion,
          comparison: changes.mergeBaseCommit,
          basis,
          files: Object.fromEntries(readable),
        });
      } catch (error) {
        console.log(
          `全件で確かめた中身を記録できませんでした。次の実行で全件の理由が残ることがあります: ${errorMessage(error)}`,
        );
      }
    },
  };
}

async function changedAfterRun(root: string, { mergeBaseCommit, gitRootPath }: AffectedChanges) {
  try {
    const [{ changedInRoot, changedOutsideRoot }, untracked] = await Promise.all([
      changesSince(root, mergeBaseCommit),
      untrackedOutsideRoot(root, gitRootPath),
    ]);
    return [...changedInRoot, ...changedOutsideRoot, ...untracked];
  } catch {
    return undefined;
  }
}

type Records = {
  previous: Map<string, Set<string>>;
  failing: Set<string>;
  stale: Set<string>;
  fullRunReason: string | undefined;
  inputsOf(batch: Map<string, RecordedInputs>): Map<string, Set<string>>;
  save(updates: ReadonlyMap<string, FileUpdate>, settled: boolean): Promise<void>;
};

export async function openRecords(
  root: string,
  current: AffectedChanges,
  testFiles: string[],
  start: StartSnapshot | undefined,
): Promise<Records> {
  const untracked = await untrackedOutsideRoot(root, current.gitRootPath);
  const loaded = readDependencyRecords(root);
  const { workspace, contents, hash, basis } = start ?? snapshot(root, current);
  diffHashes(workspace, [...current.otherChangedOutsideRoot, ...untracked], contents);
  const seed = loaded.kind === 'valid' ? loaded.entries : new Map<string, Entry>();
  let others: Map<string, Entry>[] | undefined;
  const candidates = (file: string) => {
    const local = seed.get(file);
    const found = local ? [local] : [];
    if (
      loaded.kind === 'missing' ||
      (local !== undefined && !local.failed && local.basis !== basis)
    ) {
      others ??= worktreeEntries(root, workspace.top);
      for (const entries of others) {
        const entry = entries.get(file);
        if (entry) {
          found.push(entry);
        }
      }
    }
    return found;
  };
  const previous = new Map<string, Set<string>>();
  const failing = new Set<string>();
  const inDiff = new Set(current.changedInRootAndAncestorLockfiles);
  const stale = new Set<string>();
  for (const file of new Set(testFiles)) {
    const found = candidates(file);
    const first = found.find(
      ({ basis: recorded, inputs }) =>
        recorded === basis &&
        Object.entries(inputs).every(
          ([path, digest]) => inDiff.has(path) || tryRead(() => hash(path)) === digest,
        ),
    );
    if (first !== undefined) {
      seed.set(file, first);
      previous.set(file, new Set(Object.keys(first.inputs)));
      if (first.failed) {
        failing.add(file);
      }
    } else if (found.length > 0) {
      stale.add(file);
    }
  }
  const missingReason = stale.size > 0 ? staleRecords : noRecords;
  const fallback = previous.size === 0 ? missingReason : undefined;
  const fullRunReason = loaded.kind === 'rejected' ? loaded.reason : fallback;
  const checks = new Map<string, RecordedInputs['checks']>();
  const resolveModule = (path: string) => inputKey(root, path);
  return {
    previous,
    failing,
    stale,
    fullRunReason,
    inputsOf(batch: Map<string, RecordedInputs>) {
      const recorded = new Map<string, Set<string>>();
      const moduleKeys = new Map<string, string>();
      for (const [owner, { modules, reads, lists, trees, checks: observed }] of batch) {
        const file = repoPath(root, owner);
        checks.set(file, observed);
        recorded.set(
          file,
          new Set([
            ...Array.from(modules, (path) => moduleKeys.getOrInsertComputed(path, resolveModule)),
            ...readInputs(workspace, reads),
            ...readInputs(workspace, lists, 'list'),
            ...readInputs(workspace, trees, 'tree'),
          ]),
        );
      }
      return recorded;
    },
    async save(updates: ReadonlyMap<string, FileUpdate>, settled: boolean) {
      const changed = await changedAfterRun(root, current);
      if ('error' in loaded) {
        throw loaded.error;
      }
      const entries = new Map(seed);
      const during =
        changed === undefined
          ? undefined
          : changedDuringRun(contents, diffHashes(workspace, changed));
      const savedHash = cachedHash(workspace);
      const savedEntry = ({
        inputs,
        failed,
      }: Exclude<FileUpdate, 'keepPrevious' | 'dropRecord'>) => {
        const paths = [...inputs].sort();
        if (!settled || during === undefined || paths.some(during)) {
          return undefined;
        }
        const hashed = tryRead(() =>
          Object.fromEntries(paths.map((path) => [path, savedHash(path)])),
        );
        return hashed && { basis, inputs: hashed, ...(failed ? { failed: true as const } : {}) };
      };
      for (const [file, update] of updates) {
        if (update === 'keepPrevious') {
          continue;
        }
        const entry = update === 'dropRecord' ? undefined : savedEntry(update);
        if (entry === undefined || checks.get(file)?.every((check) => check()) === false) {
          entries.delete(file);
        } else {
          entries.set(file, entry);
        }
      }
      saveRecordFile(root, 'records.json', {
        version: recordsVersion,
        tests: Object.fromEntries(entries),
      });
    },
  };
}

function saveRecordFile(
  root: string,
  name: 'verified.json' | 'records.json',
  data: Record<string, unknown>,
): void {
  const path = join(recordsDirectory(root), name);
  const content = JSON.stringify(data, null, 2) + '\n';
  if (tryRead(() => readFileSync(path, 'utf8')) === content) {
    return;
  }
  const temp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, content);
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}
