import { forcesFullRun, needsAll, unreachedReason } from './selection-policy.ts';
import { lockfileNames } from './lockfiles.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fullVariable, type AffectedChanges } from './changes.ts';
import type { Run } from './command.ts';
import { matchesAny, isAssurance, mutantsRecordFile } from './config.ts';
import type { FeedbackConfig } from './config.ts';

export type SelectionInput = {
  root: string;
  config: FeedbackConfig;
  quality: string[];
  changes: AffectedChanges;
  verified: Set<string>;
  fullRunRequested: boolean;
};

export interface QualityRunInput extends SelectionInput {
  run: Run;
}

export type Change = {
  path: string;
  targets: string[];
  traceImports: boolean;
  rules: FeedbackConfig['dependencies'];
};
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

type Reasons = {
  inputs: string[];
  deleted: string[];
  unreached: string[];
  untracked: string[];
  record?: string;
  reachConfirmed: boolean;
};
type SelectedFiles = {
  files: string[];
  assuranceReach: string[];
  verified: string[];
  ignoredButUsed: string[];
};
interface AllFiles extends SelectedFiles {
  kind: 'all';
  reasons: Reasons;
}
interface SomeFiles extends SelectedFiles {
  kind: 'some';
}
type Skipped =
  | { kind: 'none' }
  | {
      kind: 'exempt';
      ignored: string[];
      mutantsRecord: string[];
      assurance: string[];
      assuranceReach: string[];
      verified: string[];
    };
export type Selection = AllFiles | SomeFiles | Skipped;

async function classifyInputs(ctx: SelectionInput, source: Source) {
  const { root, quality, changes, config, verified, fullRunRequested } = ctx;
  const tests = new Set(quality);
  const declaredChange = declaredChanges(config);
  const inputs: string[] = [];
  const deleted: string[] = [];
  const paths = fullRunRequested ? [] : changes.changedInRootAndAncestorLockfiles;
  const requests = paths.map((path) => {
    const { rules, mapped, global: configuredGlobal } = declaredChange(path);
    const ignored = matchesAny(path, config.ignoredChanges);
    const test = tests.has(path);
    const global = changes.changedAncestorLockfiles.includes(path) || configuredGlobal;
    const declared = !global && !test && !mapped.length && (ignored || path === mutantsRecordFile);
    const full = forcesFullRun(
      verified.has(path),
      global,
      declared,
      config.runner === 'vitest',
      () => existsSync(join(root, path)),
    );
    if (full) {
      (global ? inputs : deleted).push(path);
    }
    return {
      path,
      ignored,
      declared,
      full,
      traceImports: !test && !global,
      rules,
      targets: (test ? [path, ...mapped] : mapped).filter((file) => tests.has(file)),
    };
  });
  const fullRun = inputs.length + deleted.length > 0;
  const reach = fullRunRequested ? undefined : await source.reach(requests, fullRun);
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
  return { requests, reasons, fullRun, reach };
}

export async function selectQuality(ctx: SelectionInput, source: Source): Promise<Selection> {
  const { config, quality, changes: affected, verified } = ctx;
  const { requests, reasons, fullRun, reach } = await classifyInputs(ctx, source);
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
  const reasonOf = ({ path, rules, declared }: (typeof requests)[number]) => {
    const reason = unreachedReason({
      mapped: rules.length > 0,
      assurance: !rules.length && isAssurance(path, config),
      declared,
      mutantsRecord: path === mutantsRecordFile,
      onlyAssurance: reachingOnlyAssurance?.has(path) === true,
      verified: verified.has(path),
      untracked: untracked.has(path),
    });
    return reason === 'untracked' || reason === 'unreached'
      ? reasons[reason]
      : exemptWhenUnreached[reason];
  };
  for (const request of requests) {
    const { path, targets, ignored, full } = request;
    const files = [...targets, ...(reached?.get(path) ?? [])];
    if (files.length === 0 && reach !== undefined && !full) {
      reasonOf(request).push(path);
    }
    if (ignored && files.length > 0) {
      ignoredButUsed.push(path);
    }
    files.forEach((file) => selected.add(file));
  }
  const { assuranceReach, verified: unchanged } = exemptWhenUnreached;
  const details = { assuranceReach, verified: unchanged, ignoredButUsed };
  if (
    needsAll(
      fullRun,
      reasons.unreached.length,
      reasons.untracked.length,
      reasons.record !== undefined,
    )
  ) {
    return { kind: 'all', reasons, files: quality, ...details };
  }
  const files = quality.filter((file) => selected.has(file));
  if (files.length > 0) {
    return { kind: 'some', files, ...details };
  }
  return Object.values(exemptWhenUnreached).some((paths) => paths.length > 0)
    ? { kind: 'exempt', ...exemptWhenUnreached }
    : { kind: 'none' };
}

const fullRunGlobs = ['package.json', ...lockfileNames, 'tsconfig.json', '.rein.json'];

export function declaredChanges(config: FeedbackConfig) {
  const globals = [...fullRunGlobs, ...config.globalChanges];
  return (path: string) => {
    const rules = config.dependencies.filter((rule) => matchesAny(path, rule.inputs));
    return {
      rules,
      mapped: rules.flatMap((rule) => rule.tests),
      global: matchesAny(path, globals),
    };
  };
}

export function shownPath(path: string) {
  return /[,;"\p{Cc}]|^\s|\s$/u.test(path) ? JSON.stringify(path) : path;
}

function notice(paths: string[], message: string) {
  if (paths.length) {
    console.log(message + ': ' + paths.join(', '));
  }
}

export async function runSelection(
  selected: Selection,
  execute: (ready: AllFiles | SomeFiles) => Promise<void>,
): Promise<Skipped | { kind: 'ran'; full: boolean }> {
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
  return { kind: 'ran', full: selected.kind === 'all' };
}
