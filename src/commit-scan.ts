import { type Entry, entriesAfter, isCommitEntry, sameEntry } from './reflog.ts';
import { existsSync, rmSync } from 'node:fs';
import { gitOutput, gitPathList } from './git.ts';
import { isRecord, optionalObject } from './values.ts';
import { targets } from './commit-feedback.ts';
import { guarded, writeState, type stateFiles } from './commit-state.ts';

function reflogEntries(top: string, latestOnly = false) {
  const listed = gitOutput(top, [
    'reflog',
    'show',
    ...(latestOnly ? ['-1'] : []),
    '--date=raw',
    '--format=%H%x00%gd%x00%gs',
    'HEAD',
    '--',
  ]);
  if (listed === '') {
    return [];
  }
  if (listed === undefined) {
    return gitOutput(top, ['rev-parse', '--verify', 'HEAD']) === undefined &&
      gitOutput(top, ['symbolic-ref', '-q', 'HEAD']) !== undefined
      ? []
      : undefined;
  }
  return listed
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const [sha = '', selector = '', action = ''] = line.split('\0');
      return { sha, selector, action };
    })
    .toReversed();
}

function writeCursor(path: string, entries: Entry[], replace = true) {
  return writeState(path, { entry: entries.at(-1) ?? null }, replace);
}

function readCursor(path: string): Entry | null | undefined {
  const entry = optionalObject(path)?.entry;
  if (entry === null) {
    return null;
  }
  if (
    isRecord(entry) &&
    typeof entry.sha === 'string' &&
    typeof entry.selector === 'string' &&
    typeof entry.action === 'string'
  ) {
    return { sha: entry.sha, selector: entry.selector, action: entry.action };
  }
  return undefined;
}

export function prepareCursor(path: string, top: string, exists: boolean) {
  const latest = reflogEntries(top, true);
  if (!latest) {
    return false;
  }
  if (!exists) {
    return writeCursor(path, latest, false) && latest.length === 1;
  }
  const cursor = readCursor(path);
  return cursor && latest[0] && sameEntry(cursor, latest[0]);
}

function followsSavedCommit(top: string, saved: Entry, entries: Entry[]) {
  const [only] = entries;
  return (
    entries.length === 1 &&
    only !== undefined &&
    isCommitEntry(only) &&
    gitOutput(top, ['rev-parse', '--verify', 'HEAD']) === only.sha &&
    gitOutput(top, ['rev-parse', '--verify', 'HEAD^1']) === saved.sha
  );
}

function comparisonNotice(top: string) {
  return `rein commit hook: ${top} のreflogを比較できず、commitの有無を判定できません。対象のパッケージでcheck:feedbackを手動で実行してください`;
}

function initializeScan(
  top: string,
  state: { cursor: string; unavailable: string },
  entries: Entry[] | undefined,
  missingCursor: boolean,
  notices: string[],
) {
  const { directories } = targets(top);
  if (!directories.length) {
    return undefined;
  }
  const head =
    entries?.length === 0 || !entries
      ? gitOutput(top, ['rev-parse', '--verify', 'HEAD'])
      : undefined;
  const recover = missingCursor && existsSync(state.cursor);
  if (entries && (missingCursor || head !== undefined)) {
    guarded(notices, () => writeCursor(state.cursor, entries, !missingCursor || recover));
  }
  if (recover) {
    return {
      directories,
      commits: entries?.filter(isCommitEntry) ?? [],
      recover,
      files: undefined,
    };
  }
  if (head !== undefined) {
    if (optionalObject(state.unavailable)?.head === head) {
      return undefined;
    }
    writeState(state.unavailable, { head });
  } else if (entries) {
    rmSync(state.unavailable, { force: true });
    if (!missingCursor) {
      return undefined;
    }
  }
  notices.push(comparisonNotice(top));
  return undefined;
}

export function newCommits(
  state: NonNullable<ReturnType<typeof stateFiles>>,
  top: string,
  notices: string[],
  hasSuccess: boolean,
) {
  const { cursor: path, unavailable } = state;
  const cursor = readCursor(path);
  const entries = reflogEntries(top, cursor === undefined);
  if (cursor === undefined || !entries || entries.length === 0) {
    return initializeScan(top, state, entries, cursor === undefined, notices);
  }
  rmSync(unavailable, { force: true });
  const added = entriesAfter(cursor, entries);
  if (!added.length) {
    return undefined;
  }
  const commits = added.filter(isCommitEntry);
  const { directories, files } = targets(
    top,
    hasSuccess && commits.length === 1 && commits[0]?.action.startsWith('commit:') === true
      ? 'commit'
      : undefined,
  );
  if (!directories.length) {
    return undefined;
  }
  writeCursor(path, entries);
  if (
    cursor !== null &&
    added.length === entries.length &&
    !followsSavedCommit(top, cursor, entries)
  ) {
    notices.push(comparisonNotice(top));
    return undefined;
  }
  return commits.length ? { directories, commits, recover: false, files } : undefined;
}

export function changedPaths(top: string, commits: Entry[]) {
  const paths = new Set<string>();
  for (const sha of new Set(commits.map((commit) => commit.sha))) {
    const listed = gitPathList(top, [
      'diff-tree',
      '-r',
      '--root',
      '--diff-merges=first-parent',
      '--no-commit-id',
      '--name-only',
      '--no-renames',
      '--no-relative',
      '-z',
      sha,
      '--',
    ]);
    if (!listed) {
      return undefined;
    }
    for (const path of listed) {
      paths.add(path);
    }
  }
  return paths;
}
