import assert from 'node:assert/strict';
import { type Dirent, lstatSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { matchesAny } from './config.ts';
import type { FeedbackConfig } from './config.ts';
import type { Run } from './command.ts';
import { assertRepoRelativePath, isStringArray, errorMessage, tryRead } from './values.ts';
import { listVitestTests } from './vitest.ts';

function excluded(name: string, hiddenDirectory: boolean) {
  return name === '.git' || name === 'node_modules' || (hiddenDirectory && name.startsWith('.'));
}

const bunTestPattern = /(?:\.test|_test|\.spec|_spec)\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts)$/;
type ScanMode = 'builtin' | 'collect' | 'mutation';
export function scanPaths(
  prefix: string,
  read: (prefix: string) => Dirent[],
  accept: (entry: Dirent, path: string) => boolean,
  mode: 'leaves' | 'list' | 'tree' = 'leaves',
): string[] {
  const paths: string[] = [];
  function visit(directory: string) {
    for (const entry of read(directory)) {
      const path = directory + entry.name;
      if (!accept(entry, path)) {
        continue;
      }
      if (mode !== 'leaves' || !entry.isDirectory()) {
        paths.push(path);
      }
      if (mode !== 'list' && entry.isDirectory()) {
        visit(path + '/');
      }
    }
  }
  visit(prefix);
  return paths;
}

function filesUnder(root: string, prefix: string, mode: ScanMode) {
  return scanPaths(
    prefix,
    (dir) => readdirSync(join(root, dir), { withFileTypes: true }),
    (entry) =>
      !excluded(entry.name, mode !== 'collect' && entry.isDirectory()) &&
      (entry.isDirectory() ||
        (mode === 'mutation' ? bunTestPattern.test(entry.name) : entry.isFile())),
  );
}

function mismatchDiagnostic(
  root: string,
  config: FeedbackConfig,
  collected: string[],
  scannedMatchingTestGlobs: string[],
) {
  const inCollected = new Set(collected);
  const inScanned = new Set(scannedMatchingTestGlobs);
  const missing: string[] = [];
  const unmatched: string[] = [];
  const unlisted: string[] = [];
  for (const path of collected.filter((candidate) => !inScanned.has(candidate))) {
    const entryExists = tryRead(() => lstatSync(join(root, path), { throwIfNoEntry: false }));
    if (!entryExists) {
      missing.push(path);
    } else if (matchesAny(path, config.testGlobs)) {
      unlisted.push(path);
    } else {
      unmatched.push(path);
    }
  }
  const lines = ['通常収集とtestGlobsの集合が一致しません'];
  function describe(label: string, paths: string[]) {
    if (paths.length > 0) {
      lines.push(`${label}: ${JSON.stringify(paths.sort())}`);
    }
  }
  describe('収集にあって実在しない', missing);
  describe('収集にあってtestGlobsに当たらない', unmatched);
  if (unmatched.length > 0) {
    let exclusion = 'テストでなければ、収集用コマンドの出力から外してください';
    if (config.collect === undefined) {
      exclusion =
        config.runner === 'vitest'
          ? 'テストでなければ、Vitestの設定のexcludeへ足してください'
          : 'テストでなければ、拡張子の前が.test・_test・.spec・_specにならない名前へ変えてください';
    }
    lines.push(
      `直し方: 上のパスがテストなら、.rein.jsonのtestGlobsへ、そのパスに当たるglobを足してください。globに当たるテストは、同じファイルのassuranceへ登録しなければqualityになります。${exclusion}`,
    );
  }
  describe(
    '収集にあってtestGlobsに当たるが、探索で見つからない（シンボリックリンク、ディレクトリ、node_modules・.gitの下、表記の違いなど）',
    unlisted,
  );
  describe(
    'testGlobsに当たって収集にない',
    scannedMatchingTestGlobs.filter((path) => !inCollected.has(path)),
  );
  return lines.join('\n');
}

const shownOutputChars = 200;

function outputEnds(stdout: string) {
  const head = `標準出力の先頭: ${JSON.stringify(stdout.slice(0, shownOutputChars))}`;
  return stdout.length > shownOutputChars
    ? `${head}。標準出力の末尾: ${JSON.stringify(stdout.slice(-shownOutputChars))}`
    : head;
}

async function collectedTests(root: string, command: string[], run: Run) {
  const { stdout } = await run(command, { cwd: root, stdout: 'capture' });
  let collected: unknown;
  try {
    collected = JSON.parse(stdout);
  } catch (error) {
    const oneLineReason = errorMessage(error)
      .replaceAll(/\p{Cc}+/gu, ' ')
      .slice(0, shownOutputChars);
    assert.fail(
      `収集用コマンドの標準出力をJSONとして読めません。標準出力にはJSONの文字列配列だけを出し、診断は標準エラーへ出してください。理由: ${oneLineReason}。${outputEnds(stdout)}`,
    );
  }
  if (!isStringArray(collected)) {
    assert.fail(
      `収集用コマンドの標準出力はJSONですが、空でない文字列だけの配列ではありません。${outputEnds(stdout)}`,
    );
  }
  collected.forEach(assertRepoRelativePath);
  assert(new Set(collected).size === collected.length, '収集結果が重複しています');
  return collected;
}

export function mutationTestFiles(root: string) {
  return filesUnder(root, '', 'mutation').sort();
}

export async function classification(root: string, config: FeedbackConfig, run: Run) {
  const { collect } = config;
  const builtin = collect === undefined && config.runner === 'bun';
  const prefixes = config.testGlobs.map((glob) => {
    const fixed = glob.split(/[*?]/, 1)[0] ?? '';
    return fixed.slice(0, fixed.lastIndexOf('/') + 1);
  });
  const roots = [...new Set(prefixes)].filter(
    (prefix, _, all) => !all.some((parent) => parent !== prefix && prefix.startsWith(parent)),
  );
  const files = roots
    .filter((prefix) => !prefix.split('/').some((part) => excluded(part, builtin)))
    .filter((prefix) => {
      const found = statSync(join(root, prefix), { throwIfNoEntry: false })?.isDirectory() ?? false;
      assert(found || !builtin, `testGlobsの探索場所がありません: ${prefix}`);
      return found;
    })
    .flatMap((prefix) => filesUnder(root, prefix, builtin ? 'builtin' : 'collect'));
  const expected = files.filter((path) => matchesAny(path, config.testGlobs)).sort();
  const inExpected = new Set(expected);
  const collected = async () => {
    if (collect !== undefined) {
      return collectedTests(root, collect, run);
    }
    const listed = await listVitestTests(root, config, run);
    listed.forEach(assertRepoRelativePath);
    return listed;
  };
  const actual = builtin ? files.filter((file) => bunTestPattern.test(file)) : await collected();
  const sameSet = actual.length === expected.length && actual.every((path) => inExpected.has(path));
  if (!sameSet) {
    assert.fail(mismatchDiagnostic(root, config, actual, expected));
  }
  const assurance = new Set(config.assurance);
  assert(assurance.size === config.assurance.length, 'assurance指定が重複しています');
  assert(
    [...assurance].every((path) => inExpected.has(path)),
    'assuranceに存在しないテストか集合外の指定があります',
  );
  assert(
    config.dependencies.every((item) => item.tests.every((path) => inExpected.has(path))),
    '依存対応に集合外のテストがあります',
  );
  return {
    all: expected,
    quality: expected.filter((path) => !assurance.has(path)),
    assurance: [...assurance],
  };
}
