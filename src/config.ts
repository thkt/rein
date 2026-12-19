import assert from 'node:assert/strict';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  readObject,
  nonblank,
  assertObject,
  assertRepoRelativePath,
  assertStringArray,
  hasErrorCode,
} from './values.ts';

export type FeedbackConfig = {
  runner: 'bun' | 'vitest';
  base: string | undefined;
  collect: string[] | undefined;
  testGlobs: string[];
  assurance: string[];
  prepare: string[];
  bunArgs: string[];
  bunWorkers: number;
  testArgs: string[];
  allowSkipped: boolean;
  mutation: boolean;
  commitHook: boolean;
  globalChanges: string[];
  ignoredChanges: string[];
  dependencies: {
    inputs: string[];
    tests: string[];
  }[];
};

export function legacyConfigDiagnostic(root: string) {
  if (existsSync(join(root, '.rein.json')) || !existsSync(join(root, '.feedback-loop.json'))) {
    return undefined;
  }
  return '.feedback-loop.jsonは旧名feedback-loopの設定で、reinは読みません。https://github.com/thkt/rein/blob/main/CHANGELOG.md#060 の「更新のときに確認する点」に従って移してください';
}

export const configExample = `Bunで **/*.test.ts を実行し、mutationを使わない場合の設定例です。runner（bun または vitest）とtestGlobsは通常のテストに合わせてください。
{"runner":"bun","testGlobs":["**/*.test.ts"],"mutation":false}`;

export function readConfig(root: string): FeedbackConfig {
  const legacy = legacyConfigDiagnostic(root);
  if (legacy !== undefined) {
    assert.fail(legacy);
  }
  const path = join(root, '.rein.json');
  assert(
    existsSync(path),
    `${path}がありません。次の例を参考に作成してください。\n${configExample}`,
  );
  const value = readObject(path);
  const {
    runner,
    base,
    collect,
    testGlobs,
    prepare = [],
    testArgs = [],
    globalChanges = [],
    ignoredChanges = [],
    bunArgs = [],
    bunWorkers = 4,
    allowSkipped = true,
    mutation = true,
    commitHook = true,
    assurance = [],
    dependencies: dependenciesValue = [],
    ...unknown
  } = value;
  const unknownKeys = Object.keys(unknown);
  assert(unknownKeys.length === 0, `.rein.jsonの未知のキーです: ${unknownKeys.join(', ')}`);
  assert(runner === 'bun' || runner === 'vitest', 'runnerはbunまたはvitestです');
  assert(base === undefined || nonblank(base), '比較元baseが必要です');
  if (collect !== undefined) {
    assertStringArray(collect, 'collect');
    assert(collect.length > 0, '収集コマンドは空にできません');
  }
  assertStringArray(testGlobs, 'testGlobs');
  assertStringArray(prepare, 'prepare');
  assertStringArray(testArgs, 'testArgs');
  assertStringArray(globalChanges, 'globalChanges');
  assertStringArray(ignoredChanges, 'ignoredChanges');
  assert(testGlobs.length > 0, 'テストglobは必須です');
  assert(typeof allowSkipped === 'boolean', 'allowSkippedはbooleanです');
  assert(typeof mutation === 'boolean', 'mutationはbooleanです');
  assert(typeof commitHook === 'boolean', 'commitHookはbooleanです');
  assertStringArray(bunArgs, 'bunArgs');
  assert(runner === 'bun' || bunArgs.length === 0, 'VitestにはbunArgsを指定できません');
  assert(
    typeof bunWorkers === 'number' && Number.isSafeInteger(bunWorkers) && bunWorkers > 0,
    'bunWorkersは正の安全な整数で指定してください',
  );
  assert(
    runner === 'bun' || value.bunWorkers === undefined,
    'VitestにはbunWorkersを指定できません',
  );
  const isolationFlag = /^--(?:no-)?(?:isolate|parallel)(?:=|$)/;
  assert(
    runner !== 'bun' || ![...bunArgs, ...testArgs].some((arg) => isolationFlag.test(arg)),
    'テストファイルごとの分離は固定です。並列数はbunWorkersで指定してください',
  );
  const timeoutFlag = /^--timeout(?:=|$)/;
  assert(
    runner !== 'bun' || ![...bunArgs, ...testArgs].some((arg) => timeoutFlag.test(arg)),
    'Bunのテストのタイムアウトは、bunArgsとtestArgsには置けません。直接のbun testに届かないためです。テストのファイルの本体でsetDefaultTimeoutを呼ぶか、テストごとにタイムアウトを指定してください',
  );
  assertStringArray(assurance, 'assurance');
  assurance.forEach(assertRepoRelativePath);
  assert(Array.isArray(dependenciesValue), 'dependencies配列が必要です');
  const dependencies = dependenciesValue.map((entry: unknown) => {
    assertObject(entry);
    const { inputs, tests } = entry;
    assertStringArray(inputs, 'dependenciesのinputs');
    assertStringArray(tests, 'dependenciesのtests');
    assert(inputs.length > 0 && tests.length > 0, '依存対応は空にできません');
    inputs.forEach(assertRepoRelativePath);
    tests.forEach(assertRepoRelativePath);
    return { inputs, tests };
  });
  testGlobs.forEach(assertRepoRelativePath);
  globalChanges.forEach(assertRepoRelativePath);
  ignoredChanges.forEach(assertRepoRelativePath);
  return {
    runner,
    base,
    collect,
    testGlobs,
    assurance,
    prepare,
    bunArgs,
    bunWorkers,
    testArgs,
    allowSkipped,
    mutation,
    commitHook,
    globalChanges,
    ignoredChanges,
    dependencies,
  };
}

const globTokens: Record<string, string> = {
  '**/': '(?:.*/)?',
  '**': '.*',
  '*': '[^/]*',
  '?': '[^/]',
};

type CompiledGlob = { glob: string; regex: RegExp };
const compiledGlobs = new WeakMap<string[], CompiledGlob[]>();

function globPredicate(path: string, globs: string[]) {
  const cached = compiledGlobs.getOrInsertComputed(globs, () => []);
  if (cached.length > globs.length) {
    cached.length = globs.length;
  }
  return (glob: string, index: number) => {
    const entry = cached[index];
    if (entry?.glob === glob) {
      return entry.regex.test(path);
    }
    const pattern = glob.replace(
      /\*\*\/|\*\*|[.*+?^${}()|[\]\\]/g,
      (token) => globTokens[token] ?? `\\${token}`,
    );
    const regex = new RegExp(`^${pattern}$`);
    cached[index] = { glob, regex };
    return regex.test(path);
  };
}

export function matchesAny(path: string, globs: string[]): boolean {
  return globs.some(globPredicate(path, globs));
}

export function matchingGlobs(path: string, globs: string[]) {
  return globs.filter(globPredicate(path, globs));
}

export const mutantsRecordFile = 'mutator.accepted.json';

export function isAssurance(path: string, config: FeedbackConfig): boolean {
  return config.assurance.includes(path);
}

export function pathStat(path: string, use: 'candidate' | 'record') {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch (error) {
    const parentIsRegularFile = hasErrorCode(error, 'ENOTDIR');
    const candidatePathTooLong = use === 'candidate' && hasErrorCode(error, 'ENAMETOOLONG');
    if (parentIsRegularFile || candidatePathTooLong) {
      return undefined;
    }
    throw error;
  }
}

export function isFile(path: string) {
  return pathStat(path, 'candidate')?.isFile() ?? false;
}

export function relativeInside(root: string, absolute: string): string | undefined {
  const local = relative(root, absolute);
  return local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local)
    ? undefined
    : local.replaceAll(sep, '/');
}

export function repoPath(root: string, path: string): string {
  const absolute = resolve(root, path);
  const canonical = existsSync(absolute) ? realpathSync(absolute) : absolute;
  return relativeInside(root, canonical) ?? absolute;
}
