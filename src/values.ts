import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function assertObject(value: unknown): asserts value is Record<string, unknown> {
  assert(isRecord(value), 'オブジェクトが必要です');
}

export function nonblank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(nonblank);
}

export function assertStringArray(value: unknown, source: string): asserts value is string[] {
  assert(isStringArray(value), `${source}は空でない文字列の配列で指定してください`);
}

export function assertRepoRelativePath(path: string) {
  assert(
    !isAbsolute(path) &&
      !path.split('/').includes('..') &&
      !path.startsWith('./') &&
      !path.includes('\\'),
    `repo相対パスが必要です: ${path}`,
  );
}

export function nearestFile(root: string, name: string, top?: string) {
  for (let directory = root; ; directory = dirname(directory)) {
    const path = join(directory, name);
    if (existsSync(path)) {
      return path;
    }
    if (directory === top || directory === dirname(directory)) {
      return undefined;
    }
  }
}

export function dependencyRange(root: string) {
  const directory = realpathSync(root);
  const git = nearestFile(directory, '.git');
  return { directory, top: git === undefined ? directory : dirname(git) };
}

export function dependencyManifest(root: string, name: string) {
  const { directory, top } = dependencyRange(root);
  const manifest = nearestFile(directory, `node_modules/${name}/package.json`, top);
  assert(
    manifest !== undefined,
    `${name}を読み込めません。導入先のdevDependenciesに入れてください: ${directory}から${top}までのnode_modulesにありません`,
  );
  return realpathSync(manifest);
}

export function existingText(path: string) {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
}

export function readJson(path: string | number): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function tryRead<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

export function readObject(path: string | number) {
  const value = readJson(path);
  assertObject(value);
  return value;
}

export function optionalObject(path: string | number) {
  return tryRead(() => readObject(path));
}

export function stringRecord(value: unknown): Record<string, string> {
  assertObject(value);
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      assert(typeof item === 'string', `${key}は文字列で指定してください`);
      return [key, item];
    }),
  );
}

export function* optionValues(args: string[], ...names: string[]) {
  for (const [index, arg] of args.entries()) {
    const equals = arg.indexOf('=');
    const name = equals < 0 ? arg : arg.slice(0, equals);
    if (names.includes(name)) {
      yield { name, value: equals < 0 ? args[index + 1] : arg.slice(equals + 1) };
    }
  }
}

export function shellQuote(argument: string) {
  return /^[\w./-]+$/.test(argument) ? argument : `'${argument.replaceAll("'", "'\\''")}'`;
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function hasErrorCode(error: unknown, code: string) {
  return error instanceof Error && 'code' in error && error.code === code;
}

export function sha256(body: string | Uint8Array) {
  return createHash('sha256').update(body).digest('hex');
}

function parseVersion(text: string | undefined) {
  return /^(\d+)\.(\d+)\.(\d+)/
    .exec(text ?? '')
    ?.slice(1)
    .map(Number);
}

export function versionAtLeast(version: string | undefined, minimum: string) {
  const [actual, required] = [parseVersion(version), parseVersion(minimum)];
  if (!actual || !required) {
    return false;
  }
  for (const [index, part] of required.entries()) {
    const found = actual[index] ?? 0;
    if (found !== part) {
      return found > part;
    }
  }
  return true;
}
