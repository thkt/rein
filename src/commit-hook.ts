import { type Entry, entriesAfter, isCommitEntry } from './reflog.ts';
import { commitTarget, unpairedMove } from './commit-target.ts';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gitOutput, gitText } from './git.ts';
import { detectPackageManager, packageScripts } from './inspect.ts';
import { optionalObject, errorMessage, isRecord, readJson, tryRead, nonblank } from './values.ts';

const configName = '.rein.json';
const outputLimit = 64 * 1024 * 1024;
const keptHeadLength = 2000;
const keptTailLength = 8000;
const reasonOutputLimit = keptHeadLength + keptTailLength;

function targetDirectories(top: string) {
  const listed = gitOutput(top, [
    'ls-files',
    '--cached',
    '--others',
    '--exclude-standard',
    '-z',
    '--',
    configName,
    `*/${configName}`,
  ]);
  const configs = [...new Set((listed ?? '').split('\0'))].filter(
    (path) => path.endsWith(configName) && existsSync(join(top, path)),
  );
  return configs
    .map((path) => dirname(path))
    .filter(
      (directory) => typeof packageScripts(join(top, directory))['check:feedback'] === 'string',
    )
    .toSorted();
}

function hookEnabled(top: string, directory: string) {
  const config = optionalObject(join(top, directory, configName));
  return config?.commitHook !== false;
}

function shortenedOutput(output: string, root: string, manager: string) {
  if (output.length <= reasonOutputLimit) {
    return output;
  }
  const omitted = output.length - reasonOutputLimit;
  const omission = `[check:feedbackの出力のうち、途中の${omitted}文字を省きました。全体は${root}で${manager} run check:feedbackを実行すると見られます]`;
  return [output.slice(0, keptHeadLength), omission, output.slice(-keptTailLength)].join('\n');
}

function checkDirectory(top: string, directory: string, failures: string[], notices: string[]) {
  const skip = (reason: string) => {
    notices.push(`rein commit hook: ${directory}のcheck:feedbackを実行しません: ${reason}`);
    return false;
  };
  const root = join(top, directory);
  const pkg = optionalObject(join(root, 'package.json'));
  let detected;
  try {
    detected = detectPackageManager(root, top, pkg?.packageManager);
  } catch (error) {
    return skip(errorMessage(error));
  }
  if (detected.packageManager === null) {
    return skip(detected.reason);
  }
  const manager = detected.packageManager;
  const result = spawnSync(manager, ['run', 'check:feedback'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: outputLimit,
  });
  if (result.error !== undefined && 'code' in result.error && result.error.code === 'ENOENT') {
    return skip(`${manager}を起動できません: ${result.error.message}`);
  }
  if (result.status === 0) {
    return true;
  }
  const output = [result.stdout, result.stderr, result.error?.message]
    .filter((part) => typeof part === 'string' && part.length > 0)
    .join('\n');
  failures.push(
    `${directory}: check:feedbackが失敗しました\n${shortenedOutput(output, root, manager)}`,
  );
  return false;
}

function isEntry(value: unknown): value is Entry {
  return (
    isRecord(value) &&
    typeof value.sha === 'string' &&
    typeof value.selector === 'string' &&
    typeof value.action === 'string'
  );
}

function reflogEntries(top: string) {
  const listed = gitOutput(top, [
    'reflog',
    'show',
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

function stateFile(session: string, top: string, kind: string) {
  const key = createHash('sha256')
    .update(JSON.stringify([session, top, kind]))
    .digest('hex');
  return join(tmpdir(), 'rein-commit-hook', key);
}

function writeState(path: string, text: string, replace: boolean) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, text);
  try {
    if (replace) {
      renameSync(temporary, path);
      return true;
    }
    linkSync(temporary, path);
    return true;
  } catch (error) {
    if (isRecord(error) && error.code === 'EEXIST') {
      return false;
    }
    throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
}

function cursorText(entries: Entry[]) {
  return JSON.stringify({ entry: entries.at(-1) ?? null });
}

function readCursor(path: string) {
  const stored = tryRead(() => readJson(path));
  if (!isRecord(stored) || !(stored.entry === null || isEntry(stored.entry))) {
    return undefined;
  }
  return { entry: stored.entry };
}

function guarded<T>(notices: string[], action: () => T) {
  try {
    return action();
  } catch (error) {
    notices.push(`rein commit hook: commitの後の検査を準備できません: ${errorMessage(error)}`);
    return undefined;
  }
}

function prepareCursor(session: string, top: string, notices: string[]) {
  const prepared = guarded(notices, () => {
    const path = stateFile(session, top, 'cursor');
    if (existsSync(path)) {
      return true;
    }
    const entries = reflogEntries(top);
    if (entries === undefined) {
      return false;
    }
    writeState(path, cursorText(entries), false);
    return true;
  });
  return prepared === true;
}

function fileDigest(path: string, size: number, buffer: Buffer) {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    let total = 0;
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (count === 0) {
        break;
      }
      hash.update(buffer.subarray(0, count));
      total += count;
    }
    if (total !== size) {
      throw new Error(`読み取り中にファイルサイズが変わりました: ${path}`);
    }
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

function fingerprint(top: string) {
  const listed = gitText(top, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
  const buffer = Buffer.alloc(256 * 1024);
  const paths = [...new Set(listed.split('\0'))].filter((path) => path !== '').toSorted();
  const hash = createHash('sha256');
  for (const path of paths) {
    const full = join(top, path);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink() === true) {
      hash.update(JSON.stringify([path, 'link', readlinkSync(full)]));
    } else if (stat?.isFile() === true) {
      const content = fileDigest(full, stat.size, buffer);
      hash.update(JSON.stringify([path, 'file', content]));
    } else if (stat !== undefined) {
      return undefined;
    }
  }
  return hash.digest('hex');
}

function worktreeOf(cwd: string) {
  const found = gitOutput(cwd, ['rev-parse', '--show-toplevel']);
  return found !== undefined && found !== '' ? realpathSync(found) : undefined;
}

function checkBeforeCommit(
  top: string,
  directories: string[],
  session: string | undefined,
  failures: string[],
  notices: string[],
) {
  const checking = checkingDirectories(top, directories, new Set(), failures);
  const print =
    session !== undefined && checking.length > 0
      ? guarded(notices, () => fingerprint(top))
      : undefined;
  for (const directory of checking) {
    const passed = checkDirectory(top, directory, failures, notices);
    if (session !== undefined) {
      guarded(notices, () => {
        const path = stateFile(session, top, `print:${directory}`);
        if (passed && print !== undefined) {
          writeState(path, print, true);
        } else {
          rmSync(path, { force: true });
        }
      });
    }
  }
}

type Findings = { failures: string[]; notices: string[] };

function denyReason({ failures, notices }: Findings) {
  return [...failures, ...(notices.length ? [notices.join('\n')] : [])].join('\n\n');
}

function unavailableReflog(session: string, top: string) {
  const head = gitOutput(top, ['rev-parse', '--verify', 'HEAD']);
  const path = stateFile(session, top, 'unavailable');
  if (head !== undefined) {
    if (tryRead(() => readFileSync(path, 'utf8')) === head) {
      return 'reported';
    }
    writeState(path, head, true);
  }
  return undefined;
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

function newCommits(session: string, top: string) {
  const path = stateFile(session, top, 'cursor');
  const cursor = readCursor(path);
  const entries = reflogEntries(top);
  if (entries === undefined) {
    return unavailableReflog(session, top);
  }
  if (entries.length === 0 && gitOutput(top, ['rev-parse', '--verify', 'HEAD']) !== undefined) {
    writeState(path, cursorText(entries), true);
    return unavailableReflog(session, top);
  }
  rmSync(stateFile(session, top, 'unavailable'), { force: true });
  if (cursor === undefined) {
    writeState(path, cursorText(entries), existsSync(path));
    return undefined;
  }
  const added = entriesAfter(cursor.entry, entries);
  if (added.length === 0) {
    return [];
  }
  writeState(path, cursorText(entries), true);
  if (
    cursor.entry !== null &&
    added.length === entries.length &&
    !followsSavedCommit(top, cursor.entry, entries)
  ) {
    return undefined;
  }
  return added.filter(isCommitEntry);
}

function changedPaths(top: string, commits: Entry[]) {
  const paths = new Set<string>();
  for (const sha of new Set(commits.map((commit) => commit.sha))) {
    const parent = gitOutput(top, ['rev-parse', '--verify', '--quiet', `${sha}^1`]);
    const listed =
      parent !== undefined && parent !== ''
        ? gitText(top, ['diff', '--name-only', '--no-renames', '--no-relative', '-z', parent, sha])
        : gitText(top, ['diff-tree', '-r', '--root', '--no-commit-id', '--name-only', '-z', sha]);
    for (const path of listed.split('\0')) {
      if (path !== '') {
        paths.add(path);
      }
    }
  }
  return paths;
}

function touches(paths: Set<string>, directory: string) {
  if (directory === '.') {
    return paths.size > 0;
  }
  const prefix = `${directory}/`;
  return paths
    .values()
    .some(
      (path) =>
        path.startsWith(prefix) || prefix.startsWith(path.endsWith('/') ? path : `${path}/`),
    );
}

function checkingDirectories(
  top: string,
  directories: string[],
  touched: Set<string> | undefined,
  beforeFailures?: string[],
) {
  const enabled = directories.filter((directory) => hookEnabled(top, directory));
  if (touched === undefined || enabled.every((directory) => touches(touched, directory))) {
    return enabled;
  }
  const status = gitOutput(
    top,
    [
      'status',
      '--porcelain=v1',
      '-z',
      '--no-renames',
      ...(beforeFailures ? ['--untracked-files=all'] : []),
    ],
    { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  );
  if (status === undefined) {
    return enabled;
  }
  const entries = new Set(status.split('\0'));
  for (const entry of entries) {
    if (entry === '') {
      continue;
    }
    const path = entry.slice(3);
    touched.add(path);
    if (
      beforeFailures &&
      (/^[A-Z]{2}/.test(entry) || (entry.startsWith('D ') && entries.has(`?? ${path}`))) &&
      enabled.some((directory) => directory === '.' || path.startsWith(`${directory}/`))
    ) {
      beforeFailures.push(
        `ステージと作業ツリーの内容が異なります: ${JSON.stringify(path)}。差分を確認し、両者を揃えてからcommitを単独で実行してください`,
      );
      return [];
    }
  }
  return enabled.filter((directory) => touches(touched, directory));
}

function checkAfterCommit(
  session: string,
  top: string,
  directories: string[],
  commits: Entry[],
  failures: string[],
  notices: string[],
) {
  const touched = tryRead(() => changedPaths(top, commits));
  const candidates = checkingDirectories(top, directories, touched);
  if (candidates.length === 0) {
    return;
  }
  const print = guarded(notices, () => fingerprint(top));
  for (const directory of candidates) {
    const kept = tryRead(() => readFileSync(stateFile(session, top, `print:${directory}`), 'utf8'));
    if (print === undefined || kept !== print) {
      checkDirectory(top, directory, failures, notices);
    }
  }
}

interface AfterFindings extends Findings {
  top: string;
  commits: Entry[];
}

function blockReason({ top, commits, failures }: AfterFindings) {
  const shas = [...new Set(commits.map((commit) => commit.sha.slice(0, 7)))].join(',');
  const headline = `rein commit hook: 次のcommitの後の作業ディレクトリで、check:feedbackが失敗しました: ${shas}（${top}）`;
  return `${headline}\n${failures.join('\n\n')}`;
}

type Location = {
  call: string | undefined;
  command: unknown;
  session: string | undefined;
  cwd: string | undefined;
};

interface FrontInput extends Location {
  host: 'claude' | 'agy';
  layer: 'front';
}
interface ClaudeBackInput extends Location {
  host: 'claude';
  layer: 'back';
}
interface AgyBackInput extends Location {
  host: 'agy';
  layer: 'back';
  result: string | undefined;
}
type BackInput = ClaudeBackInput | AgyBackInput;
type HookInput = FrontInput | BackInput;

function identifier(value: unknown) {
  return nonblank(value) ? value : undefined;
}

function readInput(input: Record<string, unknown>): HookInput {
  const cwd = typeof input.cwd === 'string' ? input.cwd : undefined;
  if (isRecord(input.toolCall)) {
    const call = identifier(input.toolCall.id);
    const command = isRecord(input.toolCall.args) ? input.toolCall.args.CommandLine : undefined;
    const session = identifier(input.conversationId);
    if (input.hookEventName === 'PostToolUse') {
      const result = typeof input.result === 'string' ? input.result : undefined;
      return { host: 'agy', layer: 'back', call, command, session, cwd, result };
    }
    return { host: 'agy', layer: 'front', call, command, session, cwd };
  }
  const call = identifier(input.tool_use_id);
  const command = isRecord(input.tool_input) ? input.tool_input.command : undefined;
  const session = identifier(input.session_id);
  const event = input.hook_event_name;
  if (event === 'PostToolUse' || event === 'PostToolUseFailure') {
    return { host: 'claude', layer: 'back', call, command, session, cwd };
  }
  return { host: 'claude', layer: 'front', call, command, session, cwd };
}

function frontOutput(host: HookInput['host'], found: Findings) {
  const failed = found.failures.length > 0;
  if (host === 'agy') {
    return failed ? { decision: 'deny', reason: denyReason(found) } : undefined;
  }
  if (!failed && !found.notices.length) {
    return undefined;
  }
  const notice = found.notices.join('\n');
  const decision = failed
    ? { permissionDecision: 'deny', permissionDecisionReason: denyReason(found) }
    : { additionalContext: notice };
  return {
    systemMessage: found.notices.length ? notice : undefined,
    hookSpecificOutput: { hookEventName: 'PreToolUse', ...decision },
  };
}

function backOutput(hook: BackInput, results: AfterFindings[]) {
  const failures = results.filter((found) => found.failures.length).map(blockReason);
  const notices = results.flatMap((found) => found.notices);
  const notice = notices.length ? notices.join('\n') : undefined;
  const reason = failures.length ? denyReason({ failures, notices }) : undefined;
  if (hook.host === 'claude') {
    if (reason !== undefined) {
      return { decision: 'block', reason, systemMessage: notice };
    }
    return notice === undefined ? undefined : { systemMessage: notice };
  }
  const { result } = hook;
  const message = reason ?? notice;
  if (result === undefined || message === undefined) {
    return { overwriteResult: reason };
  }
  return { overwriteResult: `${result}\n\n${message}` };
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

function callFile({ session, call, host }: HookInput) {
  return session !== undefined && call !== undefined
    ? stateFile(session, call, `start:${host}`)
    : undefined;
}

function takeStart(path: string | undefined) {
  if (path === undefined) {
    return undefined;
  }
  return tryRead(() => {
    const start = readFileSync(path, 'utf8');
    rmSync(path);
    return start;
  });
}

function observedWorktrees(
  selected: string | undefined,
  origin: string | undefined,
  cwd: string,
  trackedSession?: string,
) {
  const tops = new Set([selected]);
  if (origin !== undefined) {
    for (const location of new Set([origin, cwd])) {
      tops.add(worktreeOf(location));
    }
  } else if (trackedSession !== undefined) {
    const destination = worktreeOf(cwd);
    if (destination !== undefined && existsSync(stateFile(trackedSession, destination, 'cursor'))) {
      tops.add(destination);
    }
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
    return { selected, direct: false, uncertain: true };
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
    trackedSession: arrived ? hook.session : undefined,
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
  const tops = observedWorktrees(
    selected,
    includeOrigin ? origin : undefined,
    cwd,
    target.trackedSession,
  );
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
    guarded(first.notices, () => writeState(path, cwd, true));
  }
  return results;
}

function inspectWorktree(hook: HookInput, top: string, direct: boolean): AfterFindings | undefined {
  const { session } = hook;
  const directories = targetDirectories(top);
  if (!directories.some((directory) => hookEnabled(top, directory))) {
    return undefined;
  }
  const notices: string[] = [];
  const failures: string[] = [];
  if (hook.layer === 'back' && session !== undefined) {
    const commits = guarded(notices, () => newCommits(session, top));
    if (commits === 'reported') {
      return undefined;
    }
    if (!commits) {
      notices.push(
        `rein commit hook: ${top} のreflogを比較できず、commitの有無を判定できません。対象のパッケージでcheck:feedbackを手動で実行してください`,
      );
      return { top, commits: [], failures, notices };
    }
    if (commits.length) {
      checkAfterCommit(session, top, directories, commits, failures, notices);
    }
    return { top, commits, failures, notices };
  }
  const tracked = session !== undefined && prepareCursor(session, top, notices);
  if (direct) {
    checkBeforeCommit(top, directories, tracked ? session : undefined, failures, notices);
  }
  return { top, commits: [], failures, notices };
}

function main() {
  const input = optionalObject(0);
  if (input === undefined) {
    return;
  }
  const hook = readInput(input);
  const found = inspectHook(hook);
  const output =
    hook.layer === 'front'
      ? frontOutput(hook.host, {
          failures: found.flatMap((result) => result.failures),
          notices: found.flatMap((result) => result.notices),
        })
      : backOutput(hook, found);
  if (output !== undefined) {
    process.stdout.write(`${JSON.stringify(output)}\n`);
  }
}

main();
