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
type Reach =
  | { kind: 'skipped' }
  | {
      kind: 'queried';
      reached: Map<string, string[]>;
      alwaysSelected: string[];
      unrecorded: string[];
      reachingOnlyAssurance: Set<string>;
    };
type Source = {
  fullRunReason: string | undefined;
  failing: Set<string>;
  reach: (changes: Change[], fullRunKnown: boolean) => Promise<Reach>;
};
type Reasons = Record<'inputs' | 'deleted' | 'unreached' | 'untracked', string[]> & {
  record: string | undefined;
  reachConfirmed: boolean;
};
type Details = Record<'files' | 'assuranceReach' | 'verified' | 'ignoredButUsed', string[]>;
type Ready = ({ kind: 'all'; reasons: Reasons } | { kind: 'some' }) & Details;
type Exemption = 'ignored' | 'mutantsRecord' | 'assurance' | 'assuranceReach' | 'verified';
type Selection = Ready | ({ kind: 'exempt' } & Record<Exemption, string[]>) | { kind: 'none' };
type Cause = 'input' | 'deleted' | 'declared' | 'none';
type Reason = Cause | Exemption | 'unreached' | 'untracked';

function causeOf(path: string, targets: string[], ctx: QualityRunInput): Cause {
  const { root, config, changes, verified } = ctx;
  if (isFullRunInput(path, changes, config)) {
    return verified.has(path) ? 'none' : 'input';
  }
  if (
    targets.length === 0 &&
    (matchesAny(path, config.ignoredChanges) || path === mutantsRecordFile)
  ) {
    return 'declared';
  }
  return config.runner === 'vitest' && !existsSync(join(root, path)) && !verified.has(path)
    ? 'deleted'
    : 'none';
}

function reasonOf(
  path: string,
  cause: Cause,
  files: string[],
  reach: Reach,
  { config, changes, verified }: QualityRunInput,
): Reason {
  if (cause === 'input' || cause === 'deleted' || files.length > 0 || reach.kind === 'skipped') {
    return cause;
  }
  const mapped = mappedTests(path, config).length > 0;
  if (!mapped && isAssurance(path, config)) {
    return 'assurance';
  }
  if (cause === 'declared') {
    return path === mutantsRecordFile ? 'mutantsRecord' : 'ignored';
  }
  if (!mapped && reach.reachingOnlyAssurance.has(path)) {
    return 'assuranceReach';
  }
  if (verified.has(path)) {
    return 'verified';
  }
  return changes.untracked.includes(path) ? 'untracked' : 'unreached';
}

export async function selectQuality(ctx: QualityRunInput, source: Source): Promise<Selection> {
  const { config, quality, changes } = ctx;
  const requests = (ctx.fullRunRequested ? [] : changes.changedInRootAndAncestorLockfiles).map(
    (path) => {
      const targets = [...(quality.includes(path) ? [path] : []), ...mappedTests(path, config)];
      const cause = causeOf(path, targets, ctx);
      return { path, cause, targets: targets.filter((test) => quality.includes(test)) };
    },
  );
  const [only, ...rest] = requests;
  const outsideMayReach = config.runner === 'vitest' && changes.otherChangedOutsideRoot.length > 0;
  if (
    only?.path === mutantsRecordFile &&
    only.cause === 'declared' &&
    rest.length === 0 &&
    !outsideMayReach &&
    source.failing.size === 0
  ) {
    return {
      kind: 'exempt',
      ignored: [],
      mutantsRecord: [mutantsRecordFile],
      assurance: [],
      assuranceReach: [],
      verified: [],
    };
  }
  const fullRunKnown = requests.some(({ cause }) => cause === 'input' || cause === 'deleted');
  const reach: Reach = ctx.fullRunRequested
    ? { kind: 'skipped' }
    : await source.reach(requests, fullRunKnown);
  const reasons = requests.map(({ path, cause, targets }) => {
    const reached = reach.kind === 'queried' ? (reach.reached.get(path) ?? []) : [];
    const files = [...targets, ...reached];
    return { path, cause, files, reason: reasonOf(path, cause, files, reach, ctx) };
  });
  const pathsWith = (reason: Reason) =>
    reasons.filter((request) => request.reason === reason).map(({ path }) => path);
  const ignoredButUsed = reasons.filter(
    ({ path, cause, files }) =>
      matchesAny(path, config.ignoredChanges) &&
      (files.length > 0 ||
        (cause !== 'declared' &&
          (!isFullRunInput(path, changes, config) || matchesAny(path, config.globalChanges)))),
  );
  const selected = new Set([
    ...(reach.kind === 'queried' ? reach.alwaysSelected : []),
    ...source.failing,
    ...reasons.flatMap(({ files }) => files),
  ]);
  const details = {
    files: quality.filter((file) => selected.has(file)),
    assuranceReach: pathsWith('assuranceReach'),
    verified: pathsWith('verified'),
    ignoredButUsed: ignoredButUsed.map(({ path }) => path),
  };
  const record = ctx.fullRunRequested ? `${fullVariable}の指定` : source.fullRunReason;
  const reachConfirmed =
    record === undefined && reach.kind === 'queried' && reach.unrecorded.length === 0;
  const fullRun = {
    inputs: pathsWith('input'),
    deleted: pathsWith('deleted'),
    unreached: pathsWith('unreached'),
    untracked: pathsWith('untracked'),
  };
  if (record !== undefined || Object.values(fullRun).flat().length > 0) {
    return {
      kind: 'all',
      reasons: { ...fullRun, record, reachConfirmed },
      ...details,
      files: quality,
    };
  }
  if (details.files.length > 0) {
    return { kind: 'some', ...details };
  }
  const { assuranceReach, verified } = details;
  const exempt = {
    ignored: pathsWith('ignored'),
    mutantsRecord: pathsWith('mutantsRecord'),
    assurance: pathsWith('assurance'),
    assuranceReach,
    verified,
  };
  return Object.values(exempt).flat().length > 0 ? { kind: 'exempt', ...exempt } : { kind: 'none' };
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
  if (paths.length > 0) {
    console.log(message + ': ' + paths.join(', '));
  }
}

export async function runSelection(
  selected: Selection,
  execute: (ready: Ready) => Promise<void>,
): Promise<Extract<Selection, { kind: 'exempt' | 'none' }> | { kind: 'ran'; full: boolean }> {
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
      paths.length > 0 ? [`${reason}: ${paths.map(shownPath).join(', ')}`] : [],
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
  return { kind: 'ran', full: selected.kind === 'all' };
}
