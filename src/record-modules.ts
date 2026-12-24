import { plugin } from 'bun';
import { afterAll, expect, mock } from 'bun:test';
import * as fs from 'node:fs';
import fsObject from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const { URL, Request } = globalThis;

const recordDirVariable = 'REIN_RECORD_DIR';
const recordTopVariable = 'REIN_RECORD_TOP';
const recordOwnerVariable = 'REIN_RECORD_TEST';

const recordedPattern = /^(?!.*[\\/]node_modules[\\/])/;

const listingReaders = ['readdir', 'opendir'];
const pairedReaders = ['copyFile', 'open', ...listingReaders, 'stat', 'lstat', 'exists', 'access'];
const fileReaders = [
  'readFile',
  'readFileSync',
  'createReadStream',
  ...pairedReaders.flatMap((name) => [name, `${name}Sync`]),
];
const unrecordedSegments = new Set(['node_modules', '.git', '.rein-records']);
const originalKey = Symbol.for('rein.record-modules.original');

const inputSets = { module: 'modules', read: 'reads', list: 'lists', tree: 'trees' } as const;
type InputKind = keyof typeof inputSets;
export interface RecordedInputs extends Record<(typeof inputSets)[InputKind], Set<string>> {
  checks: (() => boolean)[];
}
type Reader = (this: unknown, ...args: unknown[]) => unknown;
type ReadListener = (
  name: string,
  args: unknown[],
) => void | ((result: unknown) => void | Promise<void>);

export function recorderEnv(
  env: NodeJS.ProcessEnv,
  recordDir: string,
  preloadPath: string,
  top: string,
): NodeJS.ProcessEnv {
  if (/\s/.test(preloadPath)) {
    throw new Error(
      `BUN_OPTIONS cannot carry a recorder path with whitespace / 空白を含む記録器のパスは渡せません: ${preloadPath}`,
    );
  }
  const preload = `--preload=${preloadPath}`;
  const options = (env.BUN_OPTIONS ?? '').split(/\s+/).filter(Boolean);
  const next: NodeJS.ProcessEnv = {
    ...env,
    BUN_OPTIONS: [...options.filter((o) => o !== preload), preload].join(' '),
    [recordDirVariable]: recordDir,
    [recordTopVariable]: top,
  };
  delete next[recordOwnerVariable];
  return next;
}

function isInputKind(value: unknown): value is InputKind {
  return typeof value === 'string' && Object.hasOwn(inputSets, value);
}

const originalStat = fs.statSync;

function fileState(path: string, loadedSince?: number) {
  try {
    const stat = originalStat(path, { bigint: true, throwIfNoEntry: false });
    if (loadedSince !== undefined && (!stat || Number(stat.ctimeMs) >= loadedSince)) {
      return '';
    }
    if (!stat) {
      return 'missing';
    }
    return stat.isFile()
      ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
      : 'other';
  } catch {
    return '';
  }
}

function recordLine(line: string, file: string): [string, string, InputKind, string] {
  const entry: unknown = JSON.parse(line);
  const fields: unknown[] = Array.isArray(entry) && entry.length === 4 ? entry : [];
  const [owner, path, kind, state] = fields;
  if (
    typeof owner !== 'string' ||
    typeof path !== 'string' ||
    !isInputKind(kind) ||
    typeof state !== 'string'
  ) {
    throw new Error(`Invalid record line in ${file}: ${line}`);
  }
  return [owner, path, kind, state];
}

export async function readRecords(
  recordDir: string,
  temporary: string,
): Promise<Map<string, RecordedInputs>> {
  const records = new Map<string, RecordedInputs>();
  for (const name of readdirSync(recordDir)) {
    if (!name.endsWith('.jsonl')) {
      continue;
    }
    const file = join(recordDir, name);
    for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
      const [owner, path, kind, state] = recordLine(line, file);
      if (path === temporary || path.startsWith(temporary + sep)) {
        continue;
      }
      const inputs = records.getOrInsertComputed(owner, () => ({
        modules: new Set<string>(),
        reads: new Set<string>(),
        lists: new Set<string>(),
        trees: new Set<string>(),
        checks: [],
      }));
      inputs[inputSets[kind]].add(path);
      inputs.checks.push(() => state !== '' && fileState(path) === state);
    }
  }
  return records;
}

function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

function fetchedUrl(input: unknown): unknown {
  const target = input instanceof Request ? input.url : input;
  return typeof target === 'string' ? URL.parse(target) : target;
}

function moduleFile(path: string): string {
  return path.replace(/\?.*$/s, '');
}

function pathOf(target: unknown): string | undefined {
  if (typeof target === 'string') {
    return resolve(target);
  }
  if (target instanceof URL) {
    return target.protocol === 'file:' ? attempt(() => fileURLToPath(target)) : undefined;
  }
  return target instanceof Uint8Array ? resolve(Buffer.from(target).toString()) : undefined;
}

function insideTop(top: string, path: string): boolean {
  const fromTop = relative(top, path);
  return (
    !isAbsolute(fromTop) &&
    fromTop !== '..' &&
    !fromTop.startsWith(`..${sep}`) &&
    !fromTop.split(sep).some((segment) => unrecordedSegments.has(segment))
  );
}

function readKind(name: string, options: unknown): InputKind {
  if (!listingReaders.includes(name.replace(/Sync$/, ''))) {
    return 'read';
  }
  return typeof options === 'object' && options !== null && ownValue(options, 'recursive') === true
    ? 'tree'
    : 'list';
}

function isReader(value: unknown): value is Reader {
  return typeof value === 'function';
}

function ownValue(target: unknown, key: PropertyKey): unknown {
  return Object.getOwnPropertyDescriptor(target, key)?.value;
}

function wrappedReaders(target: unknown, names: string[], onRead: ReadListener) {
  const wrapped: Record<string, Reader> = {};
  for (const name of names) {
    const current = ownValue(target, name);
    if (!isReader(current)) {
      continue;
    }
    const unwrapped = ownValue(current, originalKey);
    const original = isReader(unwrapped) ? unwrapped : current;
    const wrapper: Reader = function (this: unknown, ...args: unknown[]) {
      const done = onRead(name, args);
      if (!done) {
        return original.apply(this, args);
      }
      const result = original.apply(this, args);
      return done(result) ?? result;
    };
    const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(original);
    delete descriptors.prototype;
    Object.defineProperties(wrapper, descriptors);
    wrapped[name] = Object.defineProperty(wrapper, originalKey, { value: original });
  }
  return wrapped;
}

async function replaceFileSystem(onRead: ReadListener, names: string[]) {
  const syncReaders = wrappedReaders(fs, names, onRead);
  const promiseReaders = wrappedReaders(fsPromises, names, onRead);
  const promisesObject = fs.promises;
  Object.assign(promisesObject, promiseReaders);
  Object.assign(fsObject, syncReaders);
  const syncModule = () => ({ ...fs, ...syncReaders, promises: promisesObject, default: fsObject });
  const promisesModule = () => ({ ...fsPromises, ...promiseReaders, default: promisesObject });
  await Promise.all([
    ...['node:fs', 'fs'].map((name) => mock.module(name, syncModule)),
    ...['node:fs/promises', 'fs/promises'].map((name) => mock.module(name, promisesModule)),
  ]);
  return syncReaders.readFileSync;
}

async function assertReplaced(onRead: ReadListener) {
  const unsupported = `node:fsの読み込みを記録できません。Bun ${Bun.version}のmock.moduleがnode:fsを差し替えませんでした`;
  let expected;
  try {
    const { file } = wrappedReaders(Bun, ['file'], onRead);
    if (file) {
      Object.defineProperty(Bun, 'file', { value: file });
    }
    expected = await replaceFileSystem(onRead, fileReaders);
  } catch (error) {
    throw new Error(`${unsupported}: ${String(error)}`, { cause: error });
  }
  const current = await import('node:fs');
  if (expected === undefined || current.readFileSync !== expected) {
    throw new Error(unsupported);
  }
}

function temporaryInput(path: string, temporary: string): string {
  let entry = path;
  while (entry.startsWith(temporary)) {
    try {
      return realpathSync(entry) + path.slice(entry.length);
    } catch {
      entry = dirname(entry);
    }
  }
  return path;
}

async function register(recordDir: string, top: string) {
  mkdirSync(recordDir, { recursive: true });
  const unmockedAppendFileSync = appendFileSync;
  const ownerSetByParentProcess = process.env[recordOwnerVariable];
  const recordFile = join(recordDir, `${process.pid}.jsonl`);
  const written = new Set<string>();
  let owner = ownerSetByParentProcess;

  const started = Date.now();
  const record = (path: string, kind: InputKind = 'module', loadedSince?: number) => {
    if (
      owner === undefined ||
      !isAbsolute(path) ||
      (kind === 'module' && path.split(/[\\/]/).includes('node_modules'))
    ) {
      return;
    }
    const key = JSON.stringify([owner, path, kind]);
    if (!written.has(key)) {
      written.add(key);
      const line = JSON.stringify([owner, path, kind, fileState(path, loadedSince)]);
      unmockedAppendFileSync(recordFile, `${line}\n`);
    }
  };
  const temporary = join(dirname(recordDir), 'tmp') + sep;
  const recordRead = (name: string, args: unknown[]) => {
    const target = pathOf(args[0]);
    if (target === undefined) {
      return;
    }
    const path = temporaryInput(target, temporary);
    if (insideTop(top, path)) {
      record(path, readKind(name, args[1]));
    }
  };

  let inTestRunner = false;
  const recordRequiredJsonAndToml = (requireOwner: boolean) => {
    if (requireOwner && owner === undefined) {
      throw new Error(
        `No record owner for the running test file / 依存記録の持ち主を決められません: Bun.main=${Bun.main}, Bun ${Bun.version}`,
      );
    }
    for (const path of Object.keys(createRequire(import.meta.url).cache)) {
      if (/\.(?:json|toml)$/.test(path)) {
        record(path, 'module', started);
      }
    }
  };
  try {
    afterAll(() => recordRequiredJsonAndToml(true));
    inTestRunner = true;
  } catch (error) {
    const outsideTestRunner =
      Error.isError(error) &&
      error.message.startsWith('Cannot use afterAll() outside of the test runner.');
    if (!outsideTestRunner) {
      throw error;
    }
    process.on('exit', () => recordRequiredJsonAndToml(false));
  }

  await assertReplaced(recordRead);
  const recordFetch: ReadListener = (name, [input]) => recordRead(name, [fetchedUrl(input)]);
  if (!('mock' in globalThis.fetch)) {
    Object.assign(globalThis, wrappedReaders(globalThis, ['fetch'], recordFetch));
  }
  if (inTestRunner) {
    const matchers = Reflect.getPrototypeOf(expect(undefined)) ?? {};
    const recordSnapshot: ReadListener = (name, [path]) => {
      if (typeof path === 'string') {
        recordRead(name, [resolve(dirname(Bun.main), path)]);
      }
    };
    Object.assign(matchers, wrappedReaders(matchers, ['toMatchFileSnapshot'], recordSnapshot));
  }

  plugin({
    name: 'record-modules',
    setup(build) {
      build.onResolve({ filter: /^(?:[./\\]|[a-z]:)/i }, ({ path: specifier, importer }) => {
        const path = resolve(dirname(importer), moduleFile(specifier));
        if (attempt(() => originalStat(path).isFile()) === true) {
          record(path);
        }
        return undefined;
      });
      build.onLoad({ filter: recordedPattern }, (args) => {
        const path = moduleFile(args.path);
        const isRunningTestFile = path === Bun.main;
        if (ownerSetByParentProcess === undefined && inTestRunner && isRunningTestFile) {
          owner = path;
          process.env[recordOwnerVariable] = path;
        }
        record(path);
        return undefined;
      });
    },
  });
}

const activeRecordDir = process.env[recordDirVariable];
const activeRecordTop = process.env[recordTopVariable];
if (
  activeRecordDir !== undefined &&
  activeRecordDir !== '' &&
  activeRecordTop !== undefined &&
  activeRecordTop !== ''
) {
  await register(activeRecordDir, activeRecordTop);
}

export type ProbeFault = 'repeat' | 'copy' | 'output' | 'value';
export type ProbeTarget = { fault: ProbeFault; site: string } | { fault: 'observe' };

function trackCopy(destinations: Set<string>): ReadListener {
  return (name, args) => {
    const target = pathOf(args[1]);
    if (target === undefined) {
      return undefined;
    }
    const copied = () => {
      destinations.add(target);
    };
    const callback = args.at(-1);
    if (isReader(callback)) {
      args[args.length - 1] = function (this: unknown, ...values: unknown[]) {
        if (values[0] === null || values[0] === undefined) {
          copied();
        }
        return callback.apply(this, values);
      };
      return undefined;
    }
    if (name.endsWith('Sync')) {
      return copied;
    }
    return (result) => (result instanceof Promise ? result.then(copied) : undefined);
  };
}

export async function probeChild(command: string[], probe: ProbeTarget, log: string, file: string) {
  const { fault } = probe;
  const destinations = new Set<string>();
  const trackCopies = fault === 'copy' || fault === 'observe';
  if (trackCopies) {
    await replaceFileSystem(trackCopy(destinations), ['cp', 'cpSync', 'copyFile', 'copyFileSync']);
  }
  function usesCopy(cwd: string, env: unknown, args: unknown[]) {
    if (process.platform !== 'win32') {
      readFileSync(log + '.copies', 'utf8')
        .split('\0')
        .filter(Boolean)
        .forEach((path) => destinations.add(resolve(path)));
    }
    const paths = new Set([cwd]);
    for (const value of args) {
      if (typeof value === 'string') {
        const path = value.replace(/^--[^=]+=/, '');
        if (path.includes(sep)) {
          paths.add(resolve(cwd, path));
        }
      }
    }
    if (typeof env === 'object' && env !== null) {
      for (const [key, value] of Object.entries(env)) {
        if (value !== process.env[key] && typeof value === 'string' && isAbsolute(value)) {
          paths.add(resolve(value));
        }
      }
    }
    return destinations.values().some((target) => {
      const state = statSync(target, { throwIfNoEntry: false });
      if (state === undefined) {
        return false;
      }
      if (state.isDirectory()) {
        return paths.values().some((path) => path === target || path.startsWith(target + sep));
      }
      return paths.has(target) || (dirname(target) !== cwd && paths.has(dirname(target)));
    });
  }
  let calls = 0;
  function shouldInject(copied: boolean) {
    const positions = callPositions(file);
    const site = positions.join('/');
    if (probe.fault === 'observe') {
      appendFileSync(log, JSON.stringify({ site, copied }) + '\n');
      return false;
    }
    if (
      probe.site !== site &&
      !positions.some((position) => position.split(':')[0] === probe.site)
    ) {
      return false;
    }
    calls++;
    return !((fault === 'repeat' && calls === 1) || (fault === 'copy' && !copied));
  }
  const intercept: ReadListener = (_, args) => {
    const first = args[0];
    const options = (Array.isArray(first) ? args[1] : first) ?? {};
    const argv: unknown = Array.isArray(first) ? first : ownValue(first, 'cmd');
    if (!Array.isArray(argv)) {
      return undefined;
    }
    const cwd = pathOf(ownValue(options, 'cwd')) ?? process.cwd();
    const values: unknown[] = argv;
    const [executable] = values;
    function replace(cmd: unknown[]) {
      args[0] = Array.isArray(first) ? cmd : { ...Object(first), cmd };
    }
    if (executable !== process.execPath) {
      return trackCopies ? externalCopy(values, cwd, destinations, log, replace) : undefined;
    }
    const argsAfterScript = childArguments(values, command, cwd);
    if (!argsAfterScript) {
      return undefined;
    }
    if (!shouldInject(trackCopies && usesCopy(cwd, ownValue(options, 'env'), argsAfterScript))) {
      return undefined;
    }
    let cmd: unknown[];
    if (fault === 'output' || fault === 'value') {
      cmd = [process.execPath, '--preload=' + log + '.ts', ...values.slice(1)];
    } else {
      appendFileSync(log, '1');
      cmd = [process.execPath, '--no-env-file', '-e', 'process.exit(1)'];
    }
    replace(cmd);
    return undefined;
  };
  Object.assign(Bun, wrappedReaders(Bun, ['spawn', 'spawnSync'], intercept));
}

function shellCopy(argv: unknown[], cwd: string, log: string) {
  const [shell, option, code] = argv;
  if (
    process.platform === 'win32' ||
    (shell !== 'sh' && shell !== '/bin/sh' && shell !== '/usr/bin/sh') ||
    typeof option !== 'string'
  ) {
    return undefined;
  }
  const source = option === '-c' ? code : shellFile(option, cwd);
  if (typeof source !== 'string' || !source.includes('/cp')) {
    return undefined;
  }
  const commands = source.replace(/^#!\/bin\/sh\r?\n/, '').split(/(&&|;|\n)/);
  const wrapper = join(dirname(log), 'bin', 'absolute-cp').replaceAll("'", "'\\''");
  for (let i = 0; i < commands.length; i += 2) {
    const part = commands[i] ?? '';
    if (!simpleCommand(part)) {
      return undefined;
    }
    commands[i] = part.replace(
      /^([ \t]*)(\/(?:usr\/)?bin\/cp)(?=[ \t])/,
      (_, space: string, cp: string) => space + "'" + wrapper + "' " + cp,
    );
  }
  const rewritten = commands.join('');
  if (rewritten.includes("'" + wrapper + "' ")) {
    return [shell, '-c', rewritten, ...argv.slice(option === '-c' ? 3 : 1)];
  }
  return undefined;
}

function simpleCommand(part: string) {
  const words = part.trim().split(/[ \t]+/);
  return words.every(
    (word) => /^(?:[a-zA-Z0-9_./-]+|"\$[0-9]"|"[a-zA-Z0-9_./-]+")$/.test(word) || word === '',
  );
}

function shellFile(option: string, cwd: string) {
  if (option.startsWith('-')) {
    return undefined;
  }
  const path = resolve(cwd, option);
  const stat = statSync(path, { throwIfNoEntry: false });
  if (stat !== undefined && stat.isFile() && stat.size < 65536) {
    return readFileSync(path, 'utf8');
  }
  return undefined;
}

function externalCopy(
  argv: unknown[],
  cwd: string,
  destinations: Set<string>,
  log: string,
  replace: (cmd: unknown[]) => void,
) {
  const shell = shellCopy(argv, cwd, log);
  if (shell) {
    replace(shell);
    return undefined;
  }
  const [executable] = argv;
  const to = argv.at(-1);
  if (
    (executable !== 'cp' && executable !== '/bin/cp' && executable !== '/usr/bin/cp') ||
    typeof to !== 'string' ||
    argv.length < 3
  ) {
    return undefined;
  }
  const destination = resolve(cwd, to);
  const copied = (code: unknown) => {
    if (code === 0) {
      destinations.add(destination);
    }
  };
  return (result: unknown) => {
    if (typeof result !== 'object' || result === null) {
      return;
    }
    if ('exited' in result && result.exited instanceof Promise) {
      void result.exited.then(copied, () => {});
    } else if ('exitCode' in result) {
      copied(result.exitCode);
    }
  };
}

function callPositions(file: string) {
  return (new Error().stack ?? '').split('\n').flatMap((row) => {
    const offset = row.lastIndexOf(file + ':');
    if (offset < 0) {
      return [];
    }
    const match = /^(\d+:\d+)\)?$/.exec(row.slice(offset + file.length + 1));
    return match?.[1] === undefined ? [] : [match[1]];
  });
}

function childArguments(values: unknown[], command: string[], cwd: string) {
  const index = values.findIndex(
    (value, i) => i > 0 && typeof value === 'string' && !value.startsWith('-'),
  );
  const entry = values[index];
  if (
    typeof entry !== 'string' ||
    resolve(cwd, entry) !== command[0] ||
    !command.slice(1).every((value, i) => values[index + i + 1] === value)
  ) {
    return undefined;
  }
  return values.slice(index + 1);
}

function incompleteScalar(text: string) {
  const prefix = text.trim();
  return (
    /^["0-9-]/.test(prefix) || ['null', 'true', 'false'].some((word) => word.startsWith(prefix))
  );
}

export function probeJson(log: string) {
  const decoder = new TextDecoder();
  const write = process.stdout.write.bind(process.stdout);
  let pending = '';
  function frame(text: string) {
    let output = '';
    for (const part of text.split(/(?<=\n)/)) {
      pending += part;
      const structured = /^\s*[[{]/.test(pending);
      if (structured ? /[}\]]\s*$/.test(part) : part.endsWith('\n') || !incompleteScalar(pending)) {
        const changed = changeJson(pending, log);
        if (changed !== undefined || !structured) {
          output += changed ?? pending;
          pending = '';
        }
      }
    }
    return output;
  }
  const change: ReadListener = (_, args) => {
    const [data] = args;
    if (typeof data === 'string') {
      args[0] = frame(data);
    } else if (data instanceof Uint8Array) {
      args[0] = Buffer.from(frame(decoder.decode(data, { stream: true })));
    }
  };
  process.once('exit', () => {
    pending += decoder.decode();
    if (pending) {
      write(changeJson(pending, log) ?? pending);
    }
  });
  Object.assign(
    console,
    wrappedReaders(console, ['log'], (_, args) => {
      const [value] = args;
      if (
        args.length === 1 &&
        (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string')
      ) {
        args[0] = frame(String(value) + '\n').replace(/\n$/, '');
      }
    }),
  );
  Object.assign(process.stdout, wrappedReaders(process.stdout, ['write'], change));
}

function changeJson(text: string, log: string) {
  try {
    JSON.parse(text);
  } catch {
    return undefined;
  }
  const changed = text.replace(
    /"(?:\\.|[^"\\])*"(?:\s*:)?|true|false|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
    (token) => {
      if (token.endsWith(':')) {
        return token;
      }
      if (token.startsWith('"')) {
        return token.slice(0, -1) + '!"';
      }
      if (token === 'true') {
        return 'false';
      }
      if (token === 'false') {
        return 'true';
      }
      return Number(token) === 0 ? '1' : '0';
    },
  );
  if (changed !== text) {
    appendFileSync(log, '1');
  }
  return changed;
}
