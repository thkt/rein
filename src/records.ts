export { recordsDirectoryName } from './record-changes.ts';
import { publishVerification, verificationTicket, withRecordLock } from './record-lock.ts';
import { mergeRecords, replaceRecord, type RecordSnapshot } from './record-publication.ts';
import { checkedEntry, type FileUpdate, retryFiles } from './record-update.ts';
import { recordsDirectoryName, changedDuringRun, listingKey, parsedKey } from './record-changes.ts';
import { chooseRecord, type Entry } from './record-reuse.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, posix } from 'node:path';
import { matchesVerification, verifiedVersion, readableFiles, unchangedFiles } from './verified.ts';
import type { AffectedChanges } from './changes.ts';
import type { RecordedInputs } from './record-modules.ts';
import { type FeedbackConfig, relativeInside, repoPath } from './config.ts';
import {
  assertObject,
  errorMessage,
  hasErrorCode,
  readObject,
  sha256,
  stringRecord,
  tryRead,
} from './values.ts';
import { changesSinceMergeBase, gitOutput, untrackedOutsideRoot } from './git.ts';
import { writeWithParents } from './installed.ts';
import {
  inputKey,
  readInputs,
  diffHashes,
  cachedHash,
  snapshot,
  type StartSnapshot,
} from './record-inputs.ts';

type DependencyRecords =
  | { kind: 'missing' }
  | { kind: 'rejected'; reason: string; error?: unknown }
  | ({ kind: 'valid' } & RecordSnapshot);

const recordsVersion = 4;

export function verifiedPath(root: string): string {
  return join(root, recordsDirectoryName, 'verified.json');
}

export function recordsDirectory(root: string): string {
  const directory = join(root, recordsDirectoryName);
  const ignore = join(directory, '.gitignore');
  if (tryRead(() => readFileSync(ignore, 'utf8')) !== '*\n') {
    writeWithParents(ignore, '*\n');
  }
  return directory;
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
      entries.set(file, {
        basis: value.basis,
        inputs,
        ...(value.failed ? { failed: true } : {}),
        ...(typeof value.failureId === 'string' ? { failureId: value.failureId } : {}),
      });
    }
    const invalidated =
      parsed.invalidated === undefined
        ? new Map<string, string>()
        : new Map(Object.entries(stringRecord(parsed.invalidated)));
    assert(invalidated.keys().every((file) => !entries.has(file)));
    return { kind: 'valid', entries, invalidated };
  } catch {
    return { kind: 'rejected', reason: `${path} の形が不正なため、記録なしとして扱います` };
  }
}

function localSnapshot(data: DependencyRecords): RecordSnapshot {
  return data.kind === 'valid' ? data : { entries: new Map(), invalidated: new Map() };
}

export function recordedInputs(root: string) {
  const loaded = readDependencyRecords(root);
  return loaded.kind === 'valid'
    ? new Set(loaded.entries.values().flatMap(({ inputs }) => Object.keys(inputs)))
    : undefined;
}

export function localFailedQuality(root: string, quality: string[]) {
  const loaded = readDependencyRecords(root);
  return loaded.kind === 'valid' ? retryFiles(quality, loaded.entries) : [];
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

export function openVerified(
  root: string,
  runner: FeedbackConfig['runner'],
  changes: AffectedChanges,
  audit = false,
) {
  let ticket: number | undefined;
  let ticketError = '全件確認の保存順を取得できません';
  if (!audit) {
    try {
      ticket = verificationTicket(recordsDirectory(root));
    } catch (error) {
      ticketError = errorMessage(error);
    }
  }
  const state = tryRead(() => {
    const paths = changes.changedInRootAndAncestorLockfiles;
    const start = snapshot(root, changes);
    const { contents, basis } = start;
    const readable = readableFiles(paths, (path) => contents.get(inputKey(root, path)));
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
    return matchesVerification(
      data.version,
      data.comparison,
      data.basis,
      changes.mergeBaseCommit,
      basis,
    )
      ? stringRecord(data.files)
      : undefined;
  });
  return {
    start: state.start,
    unchanged: unchangedFiles(readable, recorded),
    save() {
      try {
        assert(ticket !== undefined, ticketError);
        publishVerification(recordsDirectory(root), ticket, () =>
          saveRecordFile(root, 'verified.json', {
            version: verifiedVersion,
            comparison: changes.mergeBaseCommit,
            basis,
            files: Object.fromEntries(readable),
          }),
        );
      } catch (error) {
        console.log(
          `全件で確かめた中身を記録できませんでした。次の実行で全件の理由が残ることがあります: ${errorMessage(error)}`,
        );
      }
    },
  };
}

async function changedAfterRun(root: string, current: AffectedChanges) {
  const expectTracked =
    current.changedInRootAndAncestorLockfiles.length > current.untracked.length ||
    current.otherChangedOutsideRoot.length > 0;
  try {
    const [changed, untracked] = await Promise.all([
      changesSinceMergeBase(root, current.mergeBaseCommit, expectTracked),
      untrackedOutsideRoot(root, current.gitRootPath),
    ]);
    return [...changed, ...untracked];
  } catch {
    return undefined;
  }
}

export async function openRecords(
  root: string,
  current: AffectedChanges,
  testFiles: string[],
  start: StartSnapshot | undefined,
) {
  const untracked = await untrackedOutsideRoot(root, current.gitRootPath);
  const loaded = readDependencyRecords(root);
  const { workspace, contents, hash, basis } = start ?? snapshot(root, current);
  diffHashes(workspace, [...current.otherChangedOutsideRoot, ...untracked], contents);
  const initial = localSnapshot(loaded);
  const borrowed = new Map<string, Entry>();
  let others: Map<string, Entry>[] | undefined;
  const worktrees = () => (others ??= worktreeEntries(root, workspace.top));
  const previous = new Map<string, Set<string>>();
  const failing = new Set<string>();
  const inDiff = new Set(current.changedInRootAndAncestorLockfiles);
  const stale = new Set<string>();
  for (const file of new Set(testFiles)) {
    const { first, stale: outdated } = chooseRecord(
      file,
      loaded.kind,
      initial.entries.get(file),
      basis,
      worktrees,
      (path) => inDiff.has(path),
      (path) => tryRead(() => hash(path)),
    );
    if (first !== undefined) {
      if (first !== initial.entries.get(file)) {
        borrowed.set(file, first);
      }
      previous.set(file, new Set(Object.keys(first.inputs)));
      if (first.failed) {
        failing.add(file);
      }
    } else if (outdated) {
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
      const pending = new Map<string, Entry | undefined>(borrowed);
      const during =
        changed === undefined
          ? undefined
          : changedDuringRun(contents, diffHashes(workspace, changed), (path) =>
              path === '.' && root !== workspace.top ? posix.dirname(root) : posix.dirname(path),
            );
      const savedHash = cachedHash(workspace);
      const savedEntry = (
        file: string,
        { inputs, failed }: Exclude<FileUpdate, 'keepPrevious' | 'dropRecord'>,
      ) => {
        const paths = [...inputs].sort();
        return checkedEntry(
          paths,
          settled,
          during,
          () => {
            const hashed = tryRead(() =>
              Object.fromEntries(paths.map((path) => [path, savedHash(path)])),
            );
            return (
              hashed && {
                basis,
                inputs: hashed,
                ...(failed ? { failed: true as const, failureId: crypto.randomUUID() } : {}),
              }
            );
          },
          () => checks.get(file)?.every((check) => check()) !== false,
        );
      };
      for (const [file, update] of updates) {
        if (update !== 'keepPrevious') {
          pending.set(file, update === 'dropRecord' ? undefined : savedEntry(file, update));
        }
      }
      withRecordLock(recordsDirectory(root), () => {
        const latest = readDependencyRecords(root);
        if ('error' in latest) {
          throw latest.error;
        }
        const { entries, invalidated } = mergeRecords(
          initial,
          localSnapshot(latest),
          pending,
          crypto.randomUUID(),
          borrowed,
        );
        saveRecordFile(root, 'records.json', {
          version: recordsVersion,
          tests: Object.fromEntries(entries),
          ...(invalidated.size > 0 ? { invalidated: Object.fromEntries(invalidated) } : {}),
        });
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
  replaceRecord(path, content, {
    read: (file) => tryRead(() => readFileSync(file, 'utf8')),
    remove: (file) => rmSync(file, { force: true }),
    write: (file, value) => writeFileSync(file, value, { flag: 'wx' }),
    rename: renameSync,
  });
}
