import { installedDirectory } from './installed.ts';
import { lockfileNames } from './lockfiles.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fullVariable, type AffectedChanges } from './changes.ts';
import type { Run } from './command.ts';
import { matchesAny, isAssurance, mappedTests, mutantsRecordFile } from './config.ts';
import type { FeedbackConfig } from './config.ts';

export type QualityRunInput = {
  root: string;
  config: FeedbackConfig;
  quality: string[];
  changes: AffectedChanges;
  run: Run;
  verified: Set<string>;
  fullRunRequested: boolean;
};

type Change = { path: string; targets: string[] };
type Reachability = {
  reached?: Map<string, string[]>;
  alwaysSelected?: string[];
  unrecorded?: string[];
  reachingOnlyAssurance?: Set<string>;
};
type Source = {
  fullRunReason?: string;
  failing?: Set<string>;
  reach: (changes: Change[], fullRunKnown: boolean) => Promise<Reachability | undefined>;
};

type Selection = Awaited<ReturnType<typeof selectQuality>>;

async function classifyInputs(ctx: QualityRunInput, source: Source) {
  const { root, quality, changes, config, verified, fullRunRequested } = ctx;
  const declared = new Set<string>();
  const inputs: string[] = [];
  const deleted: string[] = [];
  const paths = fullRunRequested ? [] : changes.changedInRootAndAncestorLockfiles;
  const requests = paths.map((path) => {
    const mapped = mappedTests(path, config);
    const ignored = matchesAny(path, config.ignoredChanges);
    const targets = quality.includes(path) ? [path, ...mapped] : mapped;
    if (isFullRunInput(path, changes, config)) {
      if (!verified.has(path)) {
        inputs.push(path);
      }
    } else if (!targets.length && (ignored || path === mutantsRecordFile)) {
      declared.add(path);
    } else if (config.runner === 'vitest' && !existsSync(join(root, path)) && !verified.has(path)) {
      deleted.push(path);
    }
    return {
      path,
      ignored,
      mapped: mapped.length > 0,
      targets: targets.filter((test) => quality.includes(test)),
    };
  });
  const fullRun = new Set([...inputs, ...deleted]);
  const reach = fullRunRequested ? undefined : await source.reach(requests, fullRun.size > 0);
  const record = fullRunRequested ? `${fullVariable}の指定` : source.fullRunReason;
  const reasons = {
    inputs,
    deleted,
    unreached: new Array<string>(),
    untracked: new Array<string>(),
    ...(record === undefined ? {} : { record }),
    reachConfirmed:
      record === undefined && reach !== undefined && (reach.unrecorded?.length ?? 0) === 0,
  };
  return { requests, reasons, declared, fullRun, reach };
}

export async function selectQuality(ctx: QualityRunInput, source: Source) {
  const { config, quality, changes: affected, verified } = ctx;
  const { requests, reasons, declared, fullRun, reach } = await classifyInputs(ctx, source);
  const exemptWhenUnreached = {
    ignored: new Array<string>(),
    mutantsRecord: new Array<string>(),
    assurance: new Array<string>(),
    assuranceReach: new Array<string>(),
    verified: new Array<string>(),
  };
  const {
    unrecorded = [],
    alwaysSelected = unrecorded,
    reached,
    reachingOnlyAssurance,
  } = reach ?? {};
  const selected = new Set([...alwaysSelected, ...(source.failing ?? [])]);
  const ignoredButUsed: string[] = [];
  const untracked = new Set(affected.untracked);
  const reasonOf = (path: string, mapped: boolean) => {
    if (!mapped && isAssurance(path, config)) {
      return exemptWhenUnreached.assurance;
    }
    if (declared.has(path)) {
      return path === mutantsRecordFile
        ? exemptWhenUnreached.mutantsRecord
        : exemptWhenUnreached.ignored;
    }
    if (!mapped && reachingOnlyAssurance?.has(path) === true) {
      return exemptWhenUnreached.assuranceReach;
    }
    if (verified.has(path)) {
      return exemptWhenUnreached.verified;
    }
    return untracked.has(path) ? reasons.untracked : reasons.unreached;
  };
  for (const { path, targets, mapped, ignored } of requests) {
    const files = [...targets, ...(reached?.get(path) ?? [])];
    if (files.length === 0 && reach !== undefined && !fullRun.has(path)) {
      reasonOf(path, mapped).push(path);
    }
    if (ignored && files.length > 0) {
      ignoredButUsed.push(path);
    }
    files.forEach((file) => selected.add(file));
  }
  const { assuranceReach, verified: unchanged } = exemptWhenUnreached;
  const details = { assuranceReach, verified: unchanged, ignoredButUsed };
  if (
    fullRun.size + reasons.unreached.length + reasons.untracked.length > 0 ||
    reasons.record !== undefined
  ) {
    return { kind: 'all' as const, reasons, files: quality, ...details };
  }
  const files = quality.filter((file) => selected.has(file));
  if (files.length > 0) {
    return { kind: 'some' as const, files, ...details };
  }
  return Object.values(exemptWhenUnreached).some((paths) => paths.length > 0)
    ? { kind: 'exempt' as const, ...exemptWhenUnreached }
    : { kind: 'none' as const };
}

const fullRunGlobs = [
  'package.json',
  ...lockfileNames,
  'tsconfig.json',
  '.rein.json',
  `${installedDirectory}/**`,
];

export function isFullRunInput(
  path: string,
  { changedAncestorLockfiles }: AffectedChanges,
  config: FeedbackConfig,
) {
  return (
    changedAncestorLockfiles.includes(path) ||
    matchesAny(path, [...fullRunGlobs, ...config.globalChanges])
  );
}

function shownPath(path: string) {
  return /[,;"\p{Cc}]|^\s|\s$/u.test(path) ? JSON.stringify(path) : path;
}

function notice(paths: string[], message: string) {
  if (paths.length) {
    console.log(message + ': ' + paths.join(', '));
  }
}

export async function runSelection(
  selected: Selection,
  execute: (ready: Extract<Selection, { files: string[] }>) => Promise<void>,
) {
  if (selected.kind === 'none') {
    return selected;
  }
  notice(
    selected.assuranceReach,
    'assuranceのテストにしか届かない変更は、このコマンドでは確かめません。全体checkとCIで実行します',
  );
  notice(
    selected.verified.map(shownPath),
    '全件で確かめた中身のままのため、全件の理由にしません。テストが子プロセスやファイル読込みで使うファイルなら、dependenciesで対応を指定してください',
  );
  if (selected.kind === 'exempt') {
    return selected;
  }
  notice(
    selected.ignoredButUsed.map(shownPath),
    'ignoredChangesに当たりますが、テストに届くため選択に使いました。ignoredChangesの指定を見直してください',
  );
  if (selected.kind === 'all') {
    const { inputs, deleted, unreached, untracked, record, reachConfirmed } = selected.reasons;
    const groups = { 全件の入力: inputs, 削除: deleted, 依存先不明: unreached, 未追跡: untracked };
    const parts = Object.entries(groups).flatMap(([reason, paths]) =>
      paths.length ? [`${reason}: ${paths.map(shownPath).join(', ')}`] : [],
    );
    if (record !== undefined) {
      parts.push(record);
    }
    console.log(`quality全件の理由: ${parts.join('; ')}`);
    if (untracked.length > 0 && reachConfirmed) {
      console.log(
        '未追跡のファイルがどのテストにも届きません。テストが読まないファイルなら.gitignoreかignoredChangesに、テストが読むファイルならdependenciesに足してください',
      );
    }
  }
  await execute(selected);
  return { kind: 'ran' as const, full: selected.kind === 'all' };
}
