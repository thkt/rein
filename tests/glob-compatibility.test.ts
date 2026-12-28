import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classification } from '../src/classification.ts';
import { matchesAny, readConfig } from '../src/config.ts';
import { selectFromInventory } from '../src/selection-targets.ts';
import { selectQuality } from '../src/selection.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

for (const { globs, yes, no } of [
  { globs: [], yes: [], no: ['', 'a', 'a/b'] },
  {
    globs: ['other', 'src/**/*.test.ts'],
    yes: ['other', 'src/a.test.ts', 'src/.test.ts', 'src/a/b/c.test.ts'],
    no: ['src/aXtest.ts', 'src/a.test.tsx', 'x/src/a.test.ts'],
  },
  { globs: ['a*b'], yes: ['ab', 'axxb', 'a.b'], no: ['a/b', 'ax/yb'] },
  { globs: ['a?b'], yes: ['axb', 'a.b', 'a\nb'], no: ['ab', 'a/b', 'axxb', 'a😀b'] },
  { globs: ['a**b'], yes: ['ab', 'a/x/b'], no: ['a\nb'] },
  { globs: ['[ab].ts'], yes: ['[ab].ts'], no: ['a.ts', 'b.ts', '[ab]Xts'] },
  { globs: ['x.+^$(){}|[ab]'], yes: ['x.+^$(){}|[ab]'], no: ['x', 'a'] },
]) {
  test(`繰り返し照合しても一致集合を保つ ${JSON.stringify(globs)}`, () => {
    const paths = [...no, ...yes];
    expect(paths.filter((path) => matchesAny(path, globs))).toEqual(yes);
    expect(paths.toReversed().filter((path) => matchesAny(path, globs))).toEqual(yes.toReversed());
  });
}

const root = join(import.meta.dir, '..');
const defaults = readConfig(root);

test('分類は直下と深い階層を含め、角括弧が一致しない収集結果を示す', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rein-glob-'));
  try {
    mkdirSync(join(dir, 'test/sub'), { recursive: true });
    const quality = ['test/[a].test.ts'];
    const assurance = ['test/sub/[b].test.ts'];
    const all = [...quality, ...assurance];
    for (const file of all) {
      writeFileSync(join(dir, file), '');
    }
    const config = { ...defaults, dependencies: [], testGlobs: ['test/**/[?].test.ts'], assurance };
    const classify = () =>
      classification(dir, config, async () => {
        throw new Error('collect未指定');
      });
    expect(await classify()).toEqual({ all, quality, assurance });
    writeFileSync(join(dir, 'test/a.test.ts'), '');
    const message = await classify().then(
      () => undefined,
      (error: unknown) => (error instanceof Error ? error.message : undefined),
    );
    expect(message).toContain('収集にあってtestGlobsに当たらない: ["test/a.test.ts"]');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const quality = ['test/a.test.ts', 'test/b.test.ts'];
const config = {
  ...defaults,
  testGlobs: ['test/*.test.ts'],
  globalChanges: ['cfg/**/?.json'],
  ignoredChanges: ['docs/**/?.md'],
  dependencies: [{ inputs: ['data/**/[x].json'], tests: ['test/a.test.ts'] }],
};

function select(paths: string[], reached = new Map<string, string[]>()) {
  return selectQuality(
    {
      root,
      config,
      quality,
      changes: {
        gitRootPath: root,
        mergeBaseCommit: 'base',
        changedInRootAndAncestorLockfiles: paths,
        otherChangedOutsideRoot: [],
        untracked: [],
        changedAncestorLockfiles: [],
        existingAncestorLockfiles: [],
      },
      verified: new Set(),
      fullRunRequested: false,
    },
    { fullRunReason: undefined, failing: new Set(), reach: async () => ({ reached }) },
  );
}

test('明示依存と無視対象が混在しても対応先だけを選ぶ', async () => {
  expect(await select(['data/[x].json', 'docs/a.md'])).toMatchObject({
    kind: 'some',
    files: ['test/a.test.ts'],
    ignoredButUsed: [],
  });
});

test('ignoredChangesは一致した変更を免除理由に残す', async () => {
  const ignored = ['docs/a.md', 'docs/t/b.md'];
  expect(await select(ignored)).toMatchObject({ kind: 'exempt', ignored });
});

test('globalChangesは一致した全件入力を列挙する', async () => {
  const inputs = ['cfg/a.json', 'cfg/t/b.json'];
  expect(await select(inputs)).toMatchObject({
    kind: 'all',
    files: quality,
    reasons: { inputs, unreached: [] },
  });
});

test('似た名前の不一致は全件入力にも免除にもせず依存先不明に残す', async () => {
  const unreached = ['data/x.json', 'docs/ab.md', 'cfg/ab.json'];
  expect(await select(unreached)).toMatchObject({
    kind: 'all',
    files: quality,
    reasons: { inputs: [], unreached },
  });
});

test('一覧とaffectedは同じ明示依存と変更テストを選び、記録があるときだけ到達先を加える', async () => {
  const inventory = (paths: string[]) =>
    selectFromInventory(config, new Set(quality), paths, () => true);
  for (const [path, target] of [
    ['data/[x].json', 'test/a.test.ts'],
    ['test/b.test.ts', 'test/b.test.ts'],
  ] as const) {
    expect(inventory([path])).toEqual({ kind: 'some', tests: [target] });
    expect(await select([path])).toMatchObject({ kind: 'some', files: [target] });
  }
  const changes = ['data/[x].json', 'docs/a.md'];
  expect(inventory(changes)).toEqual({ kind: 'all', tests: quality });
  expect(await select(changes, new Map([['docs/a.md', ['test/b.test.ts']]]))).toMatchObject({
    kind: 'some',
    files: quality,
    ignoredButUsed: ['docs/a.md'],
  });
});
