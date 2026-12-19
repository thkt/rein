import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { FeedbackConfig } from './config.ts';
import { changesSince, defaultBase, gitOutput, isUntracked, resolveCommit } from './git.ts';
import type { PackageManager } from './installed.ts';
import { nearestLockfiles } from './lockfiles.ts';

export type AffectedChanges = {
  gitRootPath: string;
  mergeBaseCommit: string;
  changedInRootAndAncestorLockfiles: string[];
  otherChangedOutsideRoot: string[];
  untracked: string[];
  changedAncestorLockfiles: string[];
  existingAncestorLockfiles: string[];
};

export type ComparisonBase = {
  diagnosticSubject: string;
  ref: string;
  commit: string;
  runtimeDisplayLabel?: string;
};

export const baseVariable = 'REIN_BASE';

function undecidable(root: string, reason: string): never {
  const canSetOriginHead = gitOutput(root, ['remote', 'get-url', 'origin']) !== undefined;
  return assert.fail(
    `比較元を決められません（${reason}）。差分を取る比較元を、.rein.jsonのbase` +
      (canSetOriginHead
        ? '（例: "origin/main"）か、git remote set-head origin --autoで決めてください'
        : '（例: "main"）で決めてください'),
  );
}

export type RuntimeBase = { ref: string; from: 'option' | 'environment' };

export function runtimeBase(option: string | undefined): RuntimeBase | undefined {
  const variable = process.env[baseVariable];
  delete process.env[baseVariable];
  if (option !== undefined) {
    return { ref: option, from: 'option' };
  }
  if (variable === undefined) {
    return undefined;
  }
  const ref = variable.trim();
  assert(ref !== '', `${baseVariable}には参照を指定してください`);
  return { ref, from: 'environment' };
}

export const fullVariable = 'REIN_FULL';

export function runtimeFull(): boolean {
  const value = process.env[fullVariable]?.trim();
  delete process.env[fullVariable];
  if (value === undefined || value === '') {
    return false;
  }
  assert(value === '1', `${fullVariable}に指定できる値は1だけです: ${value}`);
  return true;
}

const runtimeSources = {
  option: { diagnosticSubject: '--baseに指定した参照', runtimeDisplayLabel: '実行時の指定' },
  environment: {
    diagnosticSubject: `${baseVariable}に指定した参照`,
    runtimeDisplayLabel: `${baseVariable}の指定`,
  },
};

export function comparisonBase(
  root: string,
  config: FeedbackConfig,
  runtime?: RuntimeBase,
): ComparisonBase {
  const ref = runtime?.ref ?? config.base;
  if (ref !== undefined) {
    const source =
      runtime === undefined
        ? { diagnosticSubject: '.rein.jsonのbase' }
        : runtimeSources[runtime.from];
    return { ...source, ref, commit: resolveCommit(root, ref, source.diagnosticSubject) };
  }
  const found = defaultBase(root);
  if (found.base === null) {
    return undecidable(root, found.reason);
  }
  return { diagnosticSubject: '既定の比較元', ref: found.base, commit: found.commit };
}

export async function affectedChanges(
  root: string,
  base: ComparisonBase,
  manager: PackageManager,
): Promise<AffectedChanges> {
  const { mergeBaseCommit, changedInRoot, changedOutsideRoot, untracked, gitRootPath } =
    await changesSince(root, base);
  const { directory, files } = nearestLockfiles(
    root,
    gitRootPath,
    (owner, path) =>
      owner === manager && (changedOutsideRoot.includes(path) || existsSync(join(root, path))),
  );
  const lockfile = directory === root ? undefined : files[0]?.path;
  const changedAncestorLockfiles =
    lockfile !== undefined &&
    (changedOutsideRoot.includes(lockfile) || (await isUntracked(root, lockfile)))
      ? [lockfile]
      : [];
  const existingAncestorLockfiles =
    lockfile !== undefined && existsSync(join(root, lockfile)) ? [lockfile] : [];
  return {
    gitRootPath,
    mergeBaseCommit,
    changedInRootAndAncestorLockfiles: [...changedInRoot, ...changedAncestorLockfiles],
    otherChangedOutsideRoot: changedOutsideRoot.filter(
      (path) => !changedAncestorLockfiles.includes(path),
    ),
    untracked,
    changedAncestorLockfiles,
    existingAncestorLockfiles,
  };
}
