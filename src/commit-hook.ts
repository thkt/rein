import { type Entry, entriesAfter, isCommitEntry, sameEntry } from './reflog.ts';
import { commitTarget, unpairedMove } from './commit-target.ts';
import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  type Stats,
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gitOutput } from './git.ts';
import { detectPackageManager, packageScripts } from './inspect.ts';
import {
  optionalObject,
  errorMessage,
  isRecord,
  isStringArray,
  nonblank,
  sha256,
  tryRead,
} from './values.ts';

const configName = '.rein.json';
const outputLimit = 64 * 1024 * 1024;
const keptHeadLength = 2000;
const keptTailLength = 8000;
const reasonOutputLimit = keptHeadLength + keptTailLength;

const listFiles = ['ls-files', '--cached', '--others', '--exclude-standard', '-z'];

type Inventory = { paths: Set<string>; links: Map<string, TreeEntry> };

function gitPathList(top: string, args: string[]) {
  const { status, error, stdout } = spawnSync('git', args, { cwd: top, maxBuffer: outputLimit });
  if (status !== 0 || error || !isUtf8(stdout)) {
    return undefined;
  }
  if (!stdout.length) {
    return [];
  }
  return stdout.at(-1) === 0
    ? stdout.toString('utf8', 0, stdout.length - 1).split('\0')
    : undefined;
}

function inventory(top: string, staged: boolean): Inventory | undefined {
  const rows = gitPathList(top, staged ? [...listFiles, '-t', '--stage'] : listFiles);
  if (!rows || !rows.length) {
    return undefined;
  }
  const links = new Map<string, TreeEntry>();
  if (!staged) {
    return { paths: new Set(rows), links };
  }
  const paths = new Set<string>();
  for (const row of rows) {
    if (row.startsWith('? ')) {
      paths.add(row.slice(2));
      continue;
    }
    const match = /^H (\d{6}) ([a-f0-9]+) 0\t/.exec(row);
    if (!match) {
      return undefined;
    }
    const path = row.slice(match[0].length);
    paths.add(path);
    if (match[1] === '160000' && match[2] !== undefined) {
      links.set(path, { mode: match[1], oid: match[2] });
    }
  }
  return { paths, links };
}

function targets(top: string, reuse = false, staged = false) {
  const files = reuse ? inventory(top, staged) : undefined;
  const paths =
    files?.paths ??
    new Set(
      (gitOutput(top, [...listFiles, '--', configName, `*/${configName}`]) ?? '').split('\0'),
    );
  const directories = [...paths]
    .filter(
      (path) =>
        (path === configName || path.endsWith('/' + configName)) && existsSync(join(top, path)),
    )
    .map((path) => dirname(path))
    .filter(
      (directory) =>
        typeof packageScripts(join(top, directory))['check:feedback'] === 'string' &&
        hookEnabled(top, directory),
    )
    .sort();
  return { directories, files };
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

function stateFile(session: string, top: string, kind: string) {
  return join(tmpdir(), 'rein-commit-hook', sha256(JSON.stringify([session, top, kind])));
}

function stateFiles(session: string | undefined, top: string) {
  if (session === undefined) {
    return undefined;
  }
  const path = (kind: string) => stateFile(session, top, kind);
  return { cursor: path('cursor'), success: path('success'), unavailable: path('unavailable') };
}

function writeState(path: string, value: Record<string, unknown>, replace = true) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(value));
  try {
    if (replace) {
      renameSync(temporary, path);
    } else {
      linkSync(temporary, path);
    }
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

function guarded<T>(notices: string[], action: () => T) {
  try {
    return action();
  } catch (error) {
    notices.push(`rein commit hook: commitの後の検査を準備できません: ${errorMessage(error)}`);
    return undefined;
  }
}

function prepareCursor(path: string, top: string, exists: boolean) {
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

function blobHash(oid: string, size: number) {
  return createHash(oid.length === 40 ? 'sha1' : 'sha256').update(`blob ${size}\0`);
}

function fileDigest(path: string, stat: Stats, buffer: Buffer, entry?: TreeEntry) {
  const mode = (stat.mode & 0o100) === 0 ? '100644' : '100755';
  if (entry && entry.mode !== mode) {
    return undefined;
  }
  const { size } = stat;
  const oid = entry?.oid;
  const blob = oid === undefined ? undefined : blobHash(oid, size);
  const fd = openSync(path, 'r');
  try {
    let count = readSync(fd, buffer, 0, buffer.length, null);
    if (!entry && count === size && count < buffer.length) {
      return sha256(buffer.subarray(0, count));
    }
    const hash = createHash('sha256');
    let total = 0;
    while (count > 0) {
      const chunk = buffer.subarray(0, count);
      hash.update(chunk);
      blob?.update(chunk);
      total += count;
      count = readSync(fd, buffer, 0, buffer.length, null);
    }
    if (total !== size) {
      throw new Error(`読み取り中にファイルサイズが変わりました: ${path}`);
    }
    return blob?.digest('hex') === oid ? hash.digest('hex') : undefined;
  } finally {
    closeSync(fd);
  }
}

type TreeEntry = { mode: string; oid: string };

function linkDigest(path: string, entry?: TreeEntry) {
  const target = readlinkSync(path, 'buffer');
  if (
    entry &&
    (entry.mode !== '120000' ||
      blobHash(entry.oid, target.length).update(target).digest('hex') !== entry.oid)
  ) {
    return undefined;
  }
  return target.toString('base64');
}

function commitTree(top: string, sha: string) {
  const tree = new Map<string, TreeEntry>();
  const rows = gitPathList(top, ['ls-tree', '-rz', sha]);
  if (!rows) {
    return undefined;
  }
  for (const row of rows) {
    const tab = row.indexOf('\t');
    const [mode, type, oid] = row.slice(0, tab).split(' ');
    if (
      tab < 0 ||
      (type !== 'blob' && !(type === 'commit' && mode === '160000')) ||
      !nonblank(mode) ||
      !nonblank(oid)
    ) {
      return undefined;
    }
    tree.set(row.slice(tab + 1), { mode, oid });
  }
  return tree;
}

function submoduleFiles(
  root: string,
  tree: Map<string, TreeEntry>,
  buffer: Buffer,
  prefix = '',
): string | undefined {
  const hash = createHash('sha256');
  const names = readdirSync(join(root, prefix), { encoding: 'buffer' });
  if (!names.every(isUtf8)) {
    return undefined;
  }
  for (const name of names.map((bytes) => bytes.toString('utf8')).sort()) {
    if (name === '.git' && !prefix) {
      continue;
    }
    const path = prefix + name;
    const full = join(root, path);
    const stat = lstatSync(full);
    if (name === '.git' || (!stat.isDirectory() && !stat.isFile())) {
      return undefined;
    }
    const digest = stat.isDirectory()
      ? submoduleFiles(root, tree, buffer, path + '/')
      : fileDigest(full, stat, buffer, tree.get(path));
    if (digest === undefined) {
      return undefined;
    }
    hash.update(JSON.stringify([name, stat.mode, digest]));
    if (stat.isFile()) {
      tree.delete(path);
    }
  }
  return hash.digest('hex');
}

function submoduleDigest(root: string, buffer: Buffer, entry?: TreeEntry) {
  if (entry?.mode !== '160000') {
    return undefined;
  }
  const metadata = lstatSync(join(root, '.git'), { throwIfNoEntry: false });
  if (!metadata || (!metadata.isFile() && !metadata.isDirectory()) || realpathSync(root) !== root) {
    return undefined;
  }
  const status = gitOutput(root, [
    '--no-optional-locks',
    '-c',
    'core.fsmonitor=false',
    'status',
    '--porcelain=v2',
    '--branch',
    '-z',
    '--untracked-files=all',
    '--ignore-submodules=none',
  ]);
  const oid = status?.match(/^# branch\.oid ([a-f0-9]+)\0(?:# [^\0]*\0)*$/)?.[1];
  if (oid !== entry.oid) {
    return undefined;
  }
  const files = commitTree(root, oid);
  if (!files) {
    return undefined;
  }
  const digest = submoduleFiles(root, files, buffer);
  return digest !== undefined && files.size === 0 ? [status, digest] : undefined;
}

function pathDigest(top: string, path: string, stat: Stats, buffer: Buffer, entry?: TreeEntry) {
  const full = join(top, path);
  if (stat.isSymbolicLink()) {
    const target = linkDigest(full, entry);
    return target === undefined ? undefined : ['link', target];
  }
  if (stat.isFile()) {
    const content = fileDigest(full, stat, buffer, entry);
    return content === undefined ? undefined : ['file', stat.mode & 0o111, content];
  }
  return stat.isDirectory() ? submoduleDigest(full, buffer, entry) : undefined;
}

function fingerprint(top: string, files: Inventory, tree = files.links) {
  const buffer = Buffer.alloc(256 * 1024);
  const paths = [...files.paths].sort();
  const hash = createHash('sha256');
  for (const path of paths) {
    const full = join(top, path);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (!stat) {
      continue;
    }
    const digest = pathDigest(top, path, stat, buffer, tree.get(path));
    if (digest === undefined) {
      return undefined;
    }
    hash.update(JSON.stringify([path, digest]));
    tree.delete(path);
  }
  return tree.size === 0 ? hash.digest('hex') : undefined;
}

function committedFingerprint(top: string, sha: string, changed: Set<string>, files: Inventory) {
  if (
    gitOutput(top, [
      'diff',
      '--cached',
      '--quiet',
      '--no-ext-diff',
      '--ignore-submodules=none',
      sha,
      '--',
    ]) !== ''
  ) {
    return undefined;
  }
  const tree = commitTree(top, sha);
  if (!tree) {
    return undefined;
  }
  for (const path of changed) {
    if (!tree.has(path) && lstatSync(join(top, path), { throwIfNoEntry: false })) {
      return undefined;
    }
  }
  return fingerprint(top, files, tree);
}

function worktreeOf(cwd: string) {
  const found = gitOutput(cwd, ['rev-parse', '--show-toplevel']);
  return found !== undefined && found !== '' ? realpathSync(found) : undefined;
}

function callKey(hook: HookInput) {
  if (process.env.REIN_FULL !== undefined || process.env.REIN_BASE !== undefined) {
    return undefined;
  }
  if (!nonblank(hook.call) || !nonblank(hook.session) || !nonblank(hook.command)) {
    return undefined;
  }
  return sha256(JSON.stringify([hook.host, hook.call, hook.command]));
}

function takeSuccess(path: string, hook: HookInput) {
  const claimed = `${path}.${randomUUID()}.tmp`;
  const stored = tryRead(() => {
    renameSync(path, claimed);
    const value = optionalObject(claimed);
    rmSync(claimed, { force: true });
    return value;
  });
  if (!stored || !nonblank(stored.call) || stored.call !== callKey(hook)) {
    return undefined;
  }
  const { print, directories } = stored;
  return nonblank(print) && isStringArray(directories) ? { print, directories } : undefined;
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

type Findings = { failures: string[]; notices: string[] };

function denyReason({ failures, notices }: Findings) {
  return [...failures, ...(notices.length ? [notices.join('\n')] : [])].join('\n\n');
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

function newCommits(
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
    hasSuccess && commits.length === 1 && commits[0]?.action.startsWith('commit:') === true,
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

function changedPaths(top: string, commits: Entry[]) {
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
  if (touched === undefined || directories.every((directory) => touches(touched, directory))) {
    return directories;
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
    return directories;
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
      directories.some((directory) => directory === '.' || path.startsWith(`${directory}/`))
    ) {
      beforeFailures.push(
        `ステージと作業ツリーの内容が異なります: ${JSON.stringify(path)}。差分を確認し、両者を揃えてからcommitを単独で実行してください`,
      );
      return [];
    }
  }
  return directories.filter((directory) => touches(touched, directory));
}

function checkAfterCommit(
  success: ReturnType<typeof takeSuccess>,
  top: string,
  { directories, commits, recover, files }: NonNullable<ReturnType<typeof newCommits>>,
  failures: string[],
  notices: string[],
) {
  const touched = recover ? undefined : tryRead(() => changedPaths(top, commits));
  const candidates = checkingDirectories(top, directories, touched && new Set(touched));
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

interface AfterFindings extends Findings {
  top: string;
  commits: Entry[];
}

function blockReason({ top, commits, failures }: AfterFindings) {
  const shas = [...new Set(commits.map((commit) => commit.sha.slice(0, 7)))].join(',');
  const headline = shas
    ? `rein commit hook: 次のcommitの後の作業ディレクトリで、check:feedbackが失敗しました: ${shas}（${top}）`
    : `rein commit hook: cursorの復旧時にcheck:feedbackが失敗しました（${top}）`;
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
    const start = optionalObject(path)?.cwd;
    rmSync(path);
    return nonblank(start) ? start : undefined;
  });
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
  const notices: string[] = [];
  const failures: string[] = [];
  if (hook.layer === 'back' && state) {
    const success = takeSuccess(state.success, hook);
    const scan = guarded(notices, () => newCommits(state, top, notices, success !== undefined));
    if (scan) {
      checkAfterCommit(success, top, scan, failures, notices);
    }
    return { top, commits: scan?.commits ?? [], failures, notices };
  }
  const exists = state !== undefined && existsSync(state.cursor);
  if (!direct && exists) {
    return { top, commits: [], failures, notices };
  }
  const call = direct ? callKey(hook) : undefined;
  const selected = targets(top, call !== undefined, true);
  if (!selected.directories.length) {
    return undefined;
  }
  const tracked =
    state &&
    (!exists || call !== undefined) &&
    guarded(notices, () => prepareCursor(state.cursor, top, exists));
  if (direct) {
    const key = tracked === true ? call : undefined;
    checkBeforeCommit(top, selected, state?.success, key, { failures, notices });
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
