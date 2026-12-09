import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { readConfig } from '../src/config.ts';
import { envWithoutOuterRecorder, fixture } from './support/runner-affected.ts';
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
  return `^(${names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`;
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
  test(`スキルを使う2つのテストファイルを1件ずつ選んで走らせると、${parallel.length === 0 ? '直列' : '並列'}でも通り、rein-skill-の一時ディレクトリを残さない`, () => {
    const { result, left } = runInOwnTmpdir([
      ...parallel,
      '-t',
      exactName(skillUserTest, skillReaderTest),
      skillUser,
      skillReader,
    ]);
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(`${result.stdout}${result.stderr}`).toMatch(/^ 2 pass$/m);
    expect(startingWith(left, 'rein-skill-')).toEqual([]);
  });
}

test('どのテストにも当たらない絞り込みで走らせても、rein-skill-とcommit-hook-とrein-selection-properties-の一時ディレクトリを残さない', () => {
  const { result, left } = runInOwnTmpdir([
    '-t',
    '^どのテストにも当たらない名前$',
    skillUser,
    commitHook,
    selectionProperties,
  ]);
  expect(`${result.stdout}${result.stderr}`).toContain('matched 0 tests');
  expect(startingWith(left, 'rein-skill-', 'commit-hook-', 'rein-selection-properties-')).toEqual(
    [],
  );
});

test('1MiBを超えるcommitをするテストは、通ってrunner-affected-の一時ディレクトリを残さない', () => {
  const { result, left } = runInOwnTmpdir(['-t', exactName(largeCommitTest), commitHook]);
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  expect(startingWith(left, 'runner-affected-')).toEqual([]);
});

const transpiler = new Bun.Transpiler({ loader: 'ts' });

function supportImports(source: string, prefix: './support/' | './') {
  return transpiler
    .scanImports(source)
    .map(({ path }) => path)
    .filter((path) => path.startsWith(prefix) && !path.slice(prefix.length).includes('/'))
    .map((path) => path.slice(prefix.length));
}

test('import を辿るときは、指定した接頭辞の直下のファイルだけを返し、テンプレートリテラルの中の行は数えない', () => {
  const source = [
    "import { useGeneratedSkill } from './support/rein-skill.ts';",
    'const body = `',
    "import { state } from './state.ts';",
    '`;',
  ].join('\n');
  expect(supportImports(source, './support/')).toEqual(['rein-skill.ts']);
  expect(supportImports(source, './')).toEqual([]);
});

function reachesSkill(module: string, seen = new Set<string>()): boolean {
  if (module === 'rein-skill.ts') {
    return true;
  }
  if (seen.has(module)) {
    return false;
  }
  seen.add(module);
  const source = readFileSync(join(import.meta.dir, 'support', module), 'utf8');
  return supportImports(source, './').some((imported) => reachesSkill(imported, seen));
}

test('生成したスキルを直接か間接に読み込むテストファイルは、最上位で、ほかのbeforeAllより前にuseGeneratedSkillを呼ぶ', () => {
  const users = readdirSync(import.meta.dir)
    .filter((name) => name.endsWith('.test.ts'))
    .filter((name) => {
      const source = readFileSync(join(import.meta.dir, name), 'utf8');
      return supportImports(source, './support/').some((imported) => reachesSkill(imported));
    });
  expect(users).toContain('config.test.ts');
  expect(users).toContain('standalone.test.ts');
  const missing = users.filter((name) => {
    const source = readFileSync(join(import.meta.dir, name), 'utf8');
    const call = source.search(/^useGeneratedSkill\(\);$/m);
    const firstBeforeAll = source.search(/^beforeAll\(/m);
    return call === -1 || (firstBeforeAll !== -1 && firstBeforeAll < call);
  });
  expect(missing).toEqual([]);
});

test('tests直下のテストファイルはすべて、最上位で、useGeneratedSkillとbeforeAllとtestとdescribeのどれよりも前にuseDefaultTimeoutを呼ぶ', () => {
  const testFiles = readdirSync(import.meta.dir).filter((name) => name.endsWith('.test.ts'));
  expect(testFiles).toContain('records-model.test.ts');
  const missing = testFiles.filter((name) => {
    const source = readFileSync(join(import.meta.dir, name), 'utf8');
    const call = source.search(/^useDefaultTimeout\(\);$/m);
    const firstUse = source.search(/^(?:useGeneratedSkill\(\);|beforeAll\(|test\(|describe\()/m);
    return call === -1 || (firstUse !== -1 && firstUse < call);
  });
  expect(missing).toEqual([]);
});

test('.rein.jsonのdependenciesは、スキルの生成と子のbun testで走らせるテストファイルの全部を、過不足なくこのテストファイルに対応させる', () => {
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
