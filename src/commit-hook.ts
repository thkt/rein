import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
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
import { optionalObject, errorMessage, isRecord, readJson, tryRead } from './values.ts';

const configName = '.rein.json';
const outputLimit = 64 * 1024 * 1024;
const keptHeadLength = 2000;
const keptTailLength = 8000;
const reasonOutputLimit = keptHeadLength + keptTailLength;

function invokesGitCommit(command: string) {
  const pending: string[] = [];
  for (const line of command.split('\n')) {
    if (pending.length > 0) {
      if (line.replace(/^\t+/, '') === pending[0]) {
        pending.shift();
      }
      continue;
    }
    const commits = line
      .split(/&&|\|\||[;|]/)
      .some((segment) =>
        /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*git\s+commit(?:\s|$)/.test(segment.trim()),
      );
    if (commits) {
      return true;
    }
    for (const match of line.matchAll(/(?<!<)<<-?\s*(['"]?)([^\s'"<>;&|()]+)\1/g)) {
      pending.push(String(match[2]));
    }
  }
  return false;
}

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

function hasStatus(top: string, directory: string) {
  const status = gitOutput(top, ['status', '--porcelain', '--', directory], {
    ...process.env,
    GIT_LITERAL_PATHSPECS: '1',
  });
  return status !== '';
}

function hookEnabled(top: string, directory: string) {
  const config = optionalObject(join(top, directory, configName));
  return config?.commitHook !== false;
}

function shouldCheck(top: string, directory: string) {
  return hasStatus(top, directory) && hookEnabled(top, directory);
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

type Entry = { sha: string; selector: string; action: string };

function isEntry(value: unknown): value is Entry {
  return (
    isRecord(value) &&
    typeof value.sha === 'string' &&
    typeof value.selector === 'string' &&
    typeof value.action === 'string'
  );
}

function reflogEntries(top: string): Entry[] {
  const listed = gitOutput(top, [
    'reflog',
    'show',
    '--date=raw',
    '--format=%H%x00%gd%x00%gs',
    'HEAD',
    '--',
  ]);
  if (listed === undefined || listed === '') {
    return [];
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

function entriesAfter(remembered: Entry | null, entries: Entry[]) {
  const index =
    remembered === null
      ? -1
      : entries.findIndex(
          (entry) =>
            entry.sha === remembered.sha &&
            entry.selector === remembered.selector &&
            entry.action === remembered.action,
        );
  return entries.slice(index + 1);
}

function isCommitEntry(entry: Entry) {
  return entry.action.startsWith('commit:') || entry.action.startsWith('commit (');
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
    const created = writeState(path, cursorText(reflogEntries(top)), false);
    const logging = gitOutput(top, ['config', '--type=bool', '--get', 'core.logAllRefUpdates']);
    if (created && logging === 'false') {
      notices.push(
        'rein commit hook: core.logAllRefUpdatesがfalseのため、commitの後の検査はこのrepoのcommitを見つけられないことがあります',
      );
    }
    return true;
  });
  return prepared === true;
}

function fingerprint(top: string) {
  const listed = gitText(top, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
  const paths = [...new Set(listed.split('\0'))].filter((path) => path !== '').toSorted();
  const hash = createHash('sha256');
  for (const path of paths) {
    const full = join(top, path);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink() === true) {
      hash.update(JSON.stringify([path, 'link', readlinkSync(full)]));
    } else if (stat?.isFile() === true) {
      const content = createHash('sha256').update(readFileSync(full)).digest('hex');
      hash.update(JSON.stringify([path, 'file', content]));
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
  const checking = directories.filter((directory) => shouldCheck(top, directory));
  const print =
    session !== undefined && checking.length > 0
      ? guarded(notices, () => fingerprint(top))
      : undefined;
  for (const directory of checking) {
    const passed = checkDirectory(top, directory, failures, notices);
    if (passed && session !== undefined && print !== undefined) {
      guarded(notices, () =>
        writeState(stateFile(session, top, `print:${directory}`), print, true),
      );
    }
  }
}

type Findings = { failures: string[]; notices: string[] };

function denyReason({ failures, notices }: Findings) {
  return [...failures, ...(notices.length ? [notices.join('\n')] : [])].join('\n\n');
}

function beforeBash(
  command: unknown,
  cwd: string,
  session: string | undefined,
): Findings | undefined {
  const commits = typeof command === 'string' && invokesGitCommit(command);
  if (!commits && session === undefined) {
    return undefined;
  }
  const top = worktreeOf(cwd);
  if (top === undefined) {
    return undefined;
  }
  const directories = targetDirectories(top);
  if (directories.length === 0) {
    return undefined;
  }
  const notices: string[] = [];
  const tracked = session !== undefined && prepareCursor(session, top, notices);
  const failures: string[] = [];
  if (commits) {
    checkBeforeCommit(top, directories, tracked ? session : undefined, failures, notices);
  }
  return { failures, notices };
}

function newCommits(session: string, top: string) {
  const path = stateFile(session, top, 'cursor');
  const cursor = readCursor(path);
  const entries = reflogEntries(top);
  if (cursor === undefined) {
    writeState(path, cursorText(entries), existsSync(path));
    return [];
  }
  const added = entriesAfter(cursor.entry, entries);
  if (added.length === 0) {
    return [];
  }
  writeState(path, cursorText(entries), true);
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
  return directory === '.'
    ? paths.size > 0
    : [...paths].some((path) => path.startsWith(`${directory}/`));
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
  const candidates = directories.filter(
    (directory) =>
      hookEnabled(top, directory) &&
      (touched === undefined || touches(touched, directory) || hasStatus(top, directory)),
  );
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

type AfterFindings = Findings & { top: string; commits: Entry[] };

function blockReason({ top, commits, failures, notices }: AfterFindings) {
  const shas = [...new Set(commits.map((commit) => commit.sha.slice(0, 7)))].join(',');
  const headline = `rein commit hook: 次のcommitの後の作業ディレクトリで、check:feedbackが失敗しました: ${shas}（${top}）`;
  const reason = [
    `${headline}\n${failures.join('\n\n')}`,
    ...(notices.length ? [notices.join('\n')] : []),
  ];
  return reason.join('\n\n');
}

function afterBash(cwd: string, session: string | undefined): AfterFindings | undefined {
  if (session === undefined) {
    return undefined;
  }
  const top = worktreeOf(cwd);
  if (top === undefined) {
    return undefined;
  }
  const directories = targetDirectories(top);
  if (directories.length === 0) {
    return undefined;
  }
  const notices: string[] = [];
  const failures: string[] = [];
  const commits = guarded(notices, () => newCommits(session, top)) ?? [];
  if (commits.length > 0) {
    checkAfterCommit(session, top, directories, commits, failures, notices);
  }
  return { top, commits, failures, notices };
}

type Location = { session: string | undefined; cwd: string | undefined };

type HookInput =
  | ({ host: 'claude'; layer: 'front'; command: unknown } & Location)
  | ({ host: 'claude'; layer: 'back' } & Location)
  | ({ host: 'agy'; layer: 'front'; command: unknown } & Location)
  | ({ host: 'agy'; layer: 'back'; result: string | undefined } & Location);

function readInput(input: Record<string, unknown>): HookInput {
  const cwd = typeof input.cwd === 'string' ? input.cwd : undefined;
  if (isRecord(input.toolCall)) {
    const session = typeof input.conversationId === 'string' ? input.conversationId : undefined;
    if (input.hookEventName === 'PostToolUse') {
      const result = typeof input.result === 'string' ? input.result : undefined;
      return { host: 'agy', layer: 'back', session, cwd, result };
    }
    const command = isRecord(input.toolCall.args) ? input.toolCall.args.CommandLine : undefined;
    return { host: 'agy', layer: 'front', command, session, cwd };
  }
  const session = typeof input.session_id === 'string' ? input.session_id : undefined;
  const event = input.hook_event_name;
  if (event === 'PostToolUse' || event === 'PostToolUseFailure') {
    return { host: 'claude', layer: 'back', session, cwd };
  }
  const command = isRecord(input.tool_input) ? input.tool_input.command : undefined;
  return { host: 'claude', layer: 'front', command, session, cwd };
}

function claudeFront(found: Findings | undefined) {
  if (found === undefined) {
    return '';
  }
  const notice = found.notices.join('\n');
  const messages = found.notices.length ? { systemMessage: notice } : {};
  if (found.failures.length) {
    const hookSpecificOutput = {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: denyReason(found),
    };
    return `${JSON.stringify({ ...messages, hookSpecificOutput })}\n`;
  }
  if (found.notices.length) {
    const hookSpecificOutput = { hookEventName: 'PreToolUse', additionalContext: notice };
    return `${JSON.stringify({ ...messages, hookSpecificOutput })}\n`;
  }
  return '';
}

function claudeBack(found: AfterFindings | undefined) {
  if (found === undefined) {
    return '';
  }
  const messages = found.notices.length ? { systemMessage: found.notices.join('\n') } : {};
  if (found.failures.length) {
    return `${JSON.stringify({ decision: 'block', reason: blockReason(found), ...messages })}\n`;
  }
  if (found.notices.length) {
    return `${JSON.stringify(messages)}\n`;
  }
  return '';
}

function agyFront(found: Findings | undefined) {
  if (found === undefined) {
    return '';
  }
  if (found.failures.length) {
    return `${JSON.stringify({ decision: 'deny', reason: denyReason(found) })}\n`;
  }
  return '';
}

function agyBack(found: AfterFindings | undefined, result: string | undefined) {
  if (found === undefined) {
    return '{}\n';
  }
  if (found.failures.length) {
    const reason = blockReason(found);
    const text = result === undefined ? reason : `${result}\n\n${reason}`;
    return `${JSON.stringify({ overwriteResult: text })}\n`;
  }
  if (found.notices.length) {
    if (result === undefined) {
      return '{}\n';
    }
    return `${JSON.stringify({ overwriteResult: `${result}\n\n${found.notices.join('\n')}` })}\n`;
  }
  return '{}\n';
}

function main() {
  const input = optionalObject(0);
  if (input === undefined) {
    return;
  }
  const hook = readInput(input);
  const cwd = hook.cwd ?? process.cwd();
  let output;
  if (hook.layer === 'front') {
    const found = beforeBash(hook.command, cwd, hook.session);
    output = hook.host === 'agy' ? agyFront(found) : claudeFront(found);
  } else {
    const found = afterBash(cwd, hook.session);
    output = hook.host === 'agy' ? agyBack(found, hook.result) : claudeBack(found);
  }
  process.stdout.write(output);
}

main();
