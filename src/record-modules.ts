import { tryRead } from './values.ts';
import { recordablePath } from './record-changes.ts';
import { plugin } from 'bun';
import { afterAll, expect } from 'bun:test';
import * as fs from 'node:fs';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  type ReadListener,
  replaceFileSystem,
  ownValue,
  wrappedReaders,
  pathOf,
} from './fs-interception.ts';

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

const inputSets = { module: 'modules', read: 'reads', list: 'lists', tree: 'trees' } as const;
type InputKind = keyof typeof inputSets;
export interface RecordedInputs extends Record<(typeof inputSets)[InputKind], Set<string>> {
  checks: (() => boolean)[];
}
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

function fetchedUrl(input: unknown): unknown {
  const target = input instanceof Request ? input.url : input;
  return typeof target === 'string' ? URL.parse(target) : target;
}

function moduleFile(path: string): string {
  return path.replace(/\?.*$/s, '');
}

function insideTop(top: string, path: string): boolean {
  const fromTop = relative(top, path);
  return (
    !isAbsolute(fromTop) &&
    fromTop !== '..' &&
    !fromTop.startsWith(`..${sep}`) &&
    recordablePath(fromTop, sep)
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
        if (tryRead(() => originalStat(path).isFile()) === true) {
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
