import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { readlink, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { readConfig } from '../src/config.ts';
import {
  envWithoutOuterRecorder,
  fixture,
  git,
  reusableFixture,
} from './support/runner-affected.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

const repoRoot = resolve(import.meta.dir, '..');
const config = readConfig(repoRoot);
const skillUser = './tests/config.test.ts';
const skillUserTest = 'collect指定では存在しない固定ディレクトリのglobを空集合として扱う';
const skillReader = './tests/mutation-setup.test.ts';
const skillReaderTest =
  'mutationのpreloadは、@mizchi/mutator-bunの取消の処理の形が違えば、書き換えずに読み込み、書き換えられなかったことを示す';
const commitHook = './tests/commit-hook.test.ts';
const selectionProperties = './tests/selection-properties.test.ts';
const childTestFiles = [skillUser, skillReader, commitHook, selectionProperties];
const largeCommitTest =
  '変えたパスの一覧が1MiBを超えるcommitでも、git statusが空のとき、後ろの層はそのディレクトリを検査する';

function exactName(...names: string[]) {
  return `^(${names.map((name) => RegExp.escape(name)).join('|')})$`;
}

function runInOwnTmpdir(args: string[]) {
  const directory = mkdtempSync(join(tmpdir(), 'rein-temp-dirs-'));
  try {
    const result = spawnSync(process.execPath, ['test', ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: envWithoutOuterRecorder({ ...process.env, TMPDIR: directory }),
      timeout: 30_000,
    });
    expect(result.error, `${result.stdout}${result.stderr}`).toBeUndefined();
    expect(result.signal, `${result.stdout}${result.stderr}`).toBeNull();
    return { result, left: readdirSync(directory) };
  } finally {
    rmSync(directory, { recursive: true, force: true });
    expect(existsSync(directory), `子のbun testの後に${directory}を消し切れませんでした`).toBe(
      false,
    );
  }
}

function startingWith(entries: string[], ...prefixes: string[]) {
  return entries.filter((entry) => prefixes.some((prefix) => entry.startsWith(prefix)));
}

for (const parallel of [[], ['--parallel=2']]) {
  test(`スキルを使う2つのテストファイルを1件ずつ選んで走らせると、${parallel.length === 0 ? '直列' : '並列'}でも通り、runner-affected-の一時ディレクトリを残さない`, () => {
    const { result, left } = runInOwnTmpdir([
      ...parallel,
      '-t',
      exactName(skillUserTest, skillReaderTest),
      skillUser,
      skillReader,
    ]);
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(`${result.stdout}${result.stderr}`).toMatch(/^ 2 pass$/m);
    expect(startingWith(left, 'runner-affected-')).toEqual([]);
  });
}

test('どのテストにも当たらない絞り込みで走らせても、runner-affected-とrein-selection-properties-の一時ディレクトリを残さない', () => {
  const { result, left } = runInOwnTmpdir([
    '-t',
    '^どのテストにも当たらない名前$',
    skillUser,
    commitHook,
    selectionProperties,
  ]);
  expect(`${result.stdout}${result.stderr}`).toContain('matched 0 tests');
  expect(startingWith(left, 'runner-affected-', 'rein-selection-properties-')).toEqual([]);
});

test('1MiBを超えるcommitをするテストは、通ってrunner-affected-の一時ディレクトリを残さない', () => {
  const { result, left } = runInOwnTmpdir(['-t', exactName(largeCommitTest), commitHook]);
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  expect(startingWith(left, 'runner-affected-')).toEqual([]);
});

test('.rein/config.jsonのdependenciesは、スキルのヘルパーと子のbun testで走らせるテストファイルの全部を、過不足なくこのテストファイルに対応させる', () => {
  const inputs = config.dependencies
    .filter((entry) => entry.tests.includes('tests/temp-dirs.test.ts'))
    .flatMap((entry) => entry.inputs);
  expect(inputs.toSorted()).toEqual(
    ['tests/support/rein-skill.ts', ...childTestFiles.map((file) => join(file))].toSorted(),
  );
});

async function rejectionOf(promise: Promise<void>) {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }
    throw error;
  }
  throw new Error('fixtureが例外を投げませんでした');
}

test('fixtureの後片付けが一時ディレクトリを残すと、本体が通っても、残ったパスを示す例外を投げる', async () => {
  let root = '';
  try {
    const thrown = await rejectionOf(
      fixture(
        { 'a.txt': '' },
        ({ repo }) => {
          root = dirname(repo);
          return Promise.resolve();
        },
        () => Promise.resolve(),
      ),
    );
    expect(thrown.message).toContain(root);
    expect(thrown.cause).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fixtureの後片付けが一時ディレクトリを残すと、本体が例外を投げても、残ったパスを示す例外を投げ、本体の例外をcauseに入れる', async () => {
  let root = '';
  const failure = new Error('本体の例外');
  try {
    const thrown = await rejectionOf(
      fixture(
        { 'a.txt': '' },
        ({ repo }) => {
          root = dirname(repo);
          return Promise.reject(failure);
        },
        () => Promise.resolve(),
      ),
    );
    expect(thrown.message).toContain(root);
    expect(thrown.cause).toBe(failure);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fixtureの後片付けが一時ディレクトリを消すと、本体が投げた例外をそのまま投げる', async () => {
  let root = '';
  const failure = new Error('本体の例外');
  try {
    const thrown = await rejectionOf(
      fixture({ 'a.txt': '' }, ({ repo }) => {
        root = dirname(repo);
        return Promise.reject(failure);
      }),
    );
    expect(thrown).toBe(failure);
    expect(existsSync(root)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const linkedFixture = reusableFixture(
  (files, body) =>
    fixture(files, async (f) => {
      await symlink('a.txt', join(f.repo, 'link'));
      await body(f);
    }),
  { 'a.txt': 'initial' },
);

const copyTest = '複製したリポジトリはGitの自動保守を無効にし、相対リンクの参照先を保つ';

test(copyTest, async () => {
  await linkedFixture(async ({ repo }) => {
    expect(git(repo, 'config', '--local', 'maintenance.auto')).toBe('false');
    expect(git(repo, 'config', '--local', 'gc.auto')).toBe('0');
    expect(await readlink(join(repo, 'link'))).toBe('a.txt');
  });
});

test('複製元と複製先の一時ディレクトリをテスト終了後に残さない', () => {
  const { result, left } = runInOwnTmpdir(['-t', exactName(copyTest), import.meta.path]);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout + result.stderr).toMatch(/^ 1 pass$/m);
  expect(startingWith(left, 'runner-affected-', 'rein-template-')).toEqual([]);
});
