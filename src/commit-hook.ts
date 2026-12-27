import { commitTarget, unpairedMove } from './commit-target.ts';
import { existsSync, realpathSync, rmSync } from 'node:fs';
import { gitOutput } from './git.ts';
import { optionalObject, tryRead } from './values.ts';
import {
  type AfterFindings,
  type Findings,
  type HookInput,
  readInput,
  hookOutput,
} from './commit-protocol.ts';
import { targets, checkingDirectories, checkDirectory } from './commit-feedback.ts';
import { fingerprint, committedFingerprint } from './commit-fingerprint.ts';
import { prepareCursor, newCommits, changedPaths } from './commit-scan.ts';
import {
  stateFiles,
  writeState,
  guarded,
  callKey,
  takeSuccess,
  callFile,
  takeStart,
} from './commit-state.ts';

function worktreeOf(cwd: string) {
  const found = gitOutput(cwd, ['rev-parse', '--show-toplevel']);
  return found !== undefined && found !== '' ? realpathSync(found) : undefined;
}

function checkBeforeCommit(
  top: string,
  { files, directories }: ReturnType<typeof targets>,
  path: string | undefined,
  call: string | undefined,
  { failures, notices }: Findings,
) {
  if (path !== undefined) {
    guarded(notices, () => rmSync(path, { force: true }));
  }
  const checking = checkingDirectories(top, directories, new Set(), failures);
  const print =
    files && call !== undefined && checking.length > 0
      ? guarded(notices, () => fingerprint(top, files))
      : undefined;
  const passed = checking.filter((directory) => checkDirectory(top, directory, failures, notices));
  if (path !== undefined && print !== undefined && passed.length && !failures.length) {
    guarded(notices, () => writeState(path, { call, print, directories: passed }));
  }
}

function checkAfterCommit(
  success: ReturnType<typeof takeSuccess>,
  top: string,
  { directories, commits, recover, files }: NonNullable<ReturnType<typeof newCommits>>,
  { failures, notices }: Findings,
) {
  const touched = recover ? undefined : tryRead(() => changedPaths(top, commits));
  const candidates = checkingDirectories(top, directories, touched);
  if (candidates.length === 0) {
    return;
  }
  const commit = commits[0];
  const reusable =
    touched !== undefined &&
    success !== undefined &&
    files !== undefined &&
    commit !== undefined &&
    guarded(notices, () => committedFingerprint(top, commit.sha, touched, files)) === success.print;
  for (const directory of candidates) {
    if (!reusable || !success.directories.includes(directory)) {
      checkDirectory(top, directory, failures, notices);
    }
  }
}

function unresolved(top: string, layer: HookInput['layer']): AfterFindings {
  return {
    top,
    commits: [],
    failures: [],
    notices: [
      layer === 'front'
        ? 'rein commit hook: commit先を特定できないため事前は未検査です。対象のリポジトリでcheck:feedbackを手動で実行してください'
        : 'rein commit hook: コマンドからcommit先を特定できず、検査が漏れた可能性があります。対象のパッケージでcheck:feedbackを手動で実行してください',
    ],
  };
}

function observedWorktrees(
  target: {
    selected: string | undefined;
    directory: string | undefined;
    destination?: string | undefined;
  },
  origin: string | undefined,
  cwd: string,
) {
  const { selected, directory, destination } = target;
  const tops = new Set([selected]);
  if (origin !== undefined) {
    for (const location of new Set([origin, cwd])) {
      if (location !== directory && location !== destination) {
        tops.add(worktreeOf(location));
      }
    }
  }
  if (destination !== undefined) {
    tops.add(worktreeOf(destination));
  }
  return tops;
}

function resolveTarget(hook: HookInput, origin: string, missingStart: boolean) {
  const command = typeof hook.command === 'string' ? hook.command : '';
  const move = missingStart ? unpairedMove(origin, command) : undefined;
  if (move === 'only') {
    return undefined;
  }
  if (move === 'uncertain') {
    const selected = worktreeOf(origin);
    return { selected, directory: origin, direct: false, uncertain: true };
  }
  const arrived = typeof move === 'object' ? move : undefined;
  const target = commitTarget(origin, command, arrived);
  const selected = target && worktreeOf(target.directory);
  const uncertain =
    !target ||
    (selected === undefined &&
      (move !== undefined || (target.direct && target.directory !== origin)));
  return {
    selected,
    directory: target?.directory,
    destination: target?.directory === target?.destination ? undefined : target?.destination,
    direct: hook.layer === 'front' && target?.direct === true,
    uncertain,
  };
}

function inspectLocations(hook: HookInput, cwd: string, start: string | undefined) {
  const origin = start ?? cwd;
  const missingStart = hook.layer === 'back' && hook.session !== undefined && start === undefined;
  const target = resolveTarget(hook, origin, missingStart);
  if (!target) {
    return [];
  }
  const { selected, direct, uncertain } = target;
  const results = uncertain ? [unresolved(origin, hook.layer)] : [];
  if (hook.session === undefined && !direct) {
    return results;
  }
  const includeOrigin = hook.call !== undefined || (missingStart && uncertain);
  const tops = observedWorktrees(target, includeOrigin ? origin : undefined, cwd);
  for (const top of tops) {
    if (top === undefined) {
      continue;
    }
    const found = inspectWorktree(hook, top, direct && top === selected);
    if (found) {
      results.push(found);
    }
  }
  return results;
}

function inspectHook(hook: HookInput) {
  const path = callFile(hook);
  const cwd = hook.cwd ?? process.cwd();
  const start = hook.layer === 'back' ? takeStart(path) : undefined;
  const results = inspectLocations(hook, cwd, start);
  const first = results[0];
  if (
    hook.layer === 'front' &&
    path !== undefined &&
    first &&
    results.every((r) => !r.failures.length)
  ) {
    guarded(first.notices, () => writeState(path, { cwd }));
  }
  return results;
}

function inspectWorktree(hook: HookInput, top: string, direct: boolean): AfterFindings | undefined {
  const state = stateFiles(hook.session, top);
  const found: AfterFindings = { top, commits: [], failures: [], notices: [] };
  if (hook.layer === 'front') {
    return beforeCommit(hook, found, state, direct);
  }
  if (state) {
    const success = takeSuccess(state.success, hook);
    const scan = guarded(found.notices, () =>
      newCommits(state, top, found.notices, success !== undefined),
    );
    if (scan) {
      found.commits = scan.commits;
      checkAfterCommit(success, top, scan, found);
    }
  }
  return found;
}

function beforeCommit(
  hook: HookInput,
  found: AfterFindings,
  state: ReturnType<typeof stateFiles>,
  direct: boolean,
) {
  const { top } = found;
  const exists = state !== undefined && existsSync(state.cursor);
  if (!direct && exists) {
    return found;
  }
  const call = direct ? callKey(hook) : undefined;
  const selected = targets(top, call === undefined ? undefined : 'index');
  if (!selected.directories.length) {
    return undefined;
  }
  const tracked =
    state &&
    (!exists || call !== undefined) &&
    guarded(found.notices, () => prepareCursor(state.cursor, top, exists));
  if (direct) {
    const key = tracked === true ? call : undefined;
    checkBeforeCommit(top, selected, state?.success, key, found);
  }
  return found;
}

function main() {
  const input = optionalObject(0);
  if (input === undefined) {
    return;
  }
  const hook = readInput(input);
  const output = hookOutput(hook, inspectHook(hook));
  if (output !== undefined) {
    process.stdout.write(`${JSON.stringify(output)}\n`);
  }
}

main();
