import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { cp, mkdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import {
  writeConfig,
  config,
  files,
  fixture,
  header,
  installed,
  installedFixture,
  run,
  installedFixtureWithModules,
  linkModules,
} from './support/rein-batch.ts';
import type { Fixture } from './support/rein-batch.ts';
import { isRecord } from './support/json.ts';
import { baseEnv, commitFixture, git } from './support/runner-affected.ts';
import {
  keyOf,
  leavingTest,
  leftLocations,
  leftLog,
  listed,
  mutatorConfig,
  mutatorFiles,
  narrowingItem,
  parseReport,
  prepareCount,
  temporaryEntries,
  withoutKeys,
} from './support/mutator.ts';
import { alive, waitFor } from './support/rein-cancellation.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { useGeneratedSkill } from './support/rein-skill.ts';
import { mutationTestFiles } from '../src/classification.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();
useGeneratedSkill();

const rulesSource = `export function label(value: unknown): string {
  if (typeof value !== 'string') {
    return 'none';
  }
  console.log(\`長さ: \${value.length > 2}\`);
  return value.toUpperCase();
}

export function isAdult(age: number) {
  return age >= 18;
}

export function sum(a: number, b: number) {
  return a + b;
}
`;

const childProbe = `${header}import { spawnSync } from 'node:child_process';
test('child', () => {
  expect(process.env.FROM_ENV_FILE).toBeUndefined();
  expect(Reflect.get(globalThis, 'userPreloaded') ?? null).toBe(process.env.EXPECT_USER_PRELOAD === '1' ? true : null);
  const child = spawnSync(process.execPath, ['-e', 'console.log(JSON.stringify([process.env.BUN_OPTIONS ?? null, process.env.FROM_ENV_FILE ?? null, Reflect.get(globalThis, "userPreloaded") ?? null]))'], { encoding: 'utf8' });
  expect(JSON.parse(child.stdout)).toEqual([process.env.EXPECT_BUN_OPTIONS ?? null, '1', process.env.EXPECT_USER_PRELOAD === '1' ? true : null]);
});
`;

const failing = `${header}test('never', () => expect(1).toBe(2));\n`;

const mutationConfig = {
  ...mutatorConfig,
  assurance: ['test/assurance.test.ts', 'test/.hidden.test.ts'],
  prepare: [process.execPath, 'scripts/prepare.ts'],
};

const mutationFiles = {
  ...mutatorFiles,
  '.env': 'FROM_ENV_FILE=1\n',
  'bunfig.toml': '[install]\nexact = true\n',
  '.rein.json': JSON.stringify(mutationConfig),
  'scripts/prepare.ts':
    "import { appendFileSync } from 'node:fs';\nappendFileSync(process.env.PREPARE_LOG ?? '/dev/null', 'prepared\\n');\n",
  'scripts/user-preload.ts': "Reflect.set(globalThis, 'userPreloaded', true);\n",
  'src/rules.ts': rulesSource,
  'test/rules.test.ts': `${header}import { isAdult, label } from '../src/rules.ts';
test('upper', () => expect(label('ab')).toBe('AB'));
test('adult', () => expect(isAdult(30)).toBe(true));
`,
  'test/child.test.ts': childProbe,
  'test/assurance.test.ts': failing,
  'test/.hidden.test.ts': failing,
  'other/outside.test.ts': failing,
};

function mutation(f: Fixture, args: string[], env: NodeJS.ProcessEnv = {}) {
  const result = run(
    f,
    ['--no-env-file', 'scripts/rein/runtime.mjs', 'mutation', ...args],
    { PREPARE_LOG: join(f.signalsOutsideRepo, 'prepare.log'), ...env },
    120000,
  );
  return { ...result, report: parseReport(result.stdout) };
}

test('mutation中に別の作業ディレクトリで子Bunを起動しても判定まで完了する', async () => {
  await installedFixtureWithModules(
    {
      ...mutatorFiles,
      'src/adult.ts': 'export const adult = (age: number) => age >= 18;\n',
      'test/a.test.ts': `${header}import { adult } from '../src/adult.ts';
test('adult', async () => {
  const child = Bun.spawn([process.execPath, '-e', 'console.log(42)'], {
    cwd: import.meta.dir, stdout: 'pipe', stderr: 'pipe',
  });
  const [code, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
  expect(code, err).toBe(0);
  expect(out.trim()).toBe('42');
  expect(adult(19)).toBe(true);
});`,
    },
    async (f) => {
      const result = expectSuccess(run(f, ['run', 'mutation', 'src/adult.ts']));
      const survived = listed(parseReport(result.stdout), 'survived');
      expect(keyOf(survived, 'age >= 18', 'age > 18')).toBeTruthy();
    },
  );
});

test('子プロセスで動くかもしれない壊し方には、mutatorが観測できないことを一覧の項目に示す', async () => {
  await installedFixtureWithModules(
    {
      ...mutatorFiles,
      'src/adult.ts': 'export const adult = (age: number) => age >= 18;\n',
      'src/cli.ts':
        "import { adult } from './adult.ts';\nconsole.log(adult(Number(process.argv[2])));\n",
      'test/a.test.ts': `${header}import { adult } from '../src/adult.ts';
test('adult', () => expect(adult(30)).toBe(true));`,
      'test/cli.test.ts': `${header}import { spawnSync } from 'node:child_process';
test('cli', () => {
  const child = spawnSync(process.execPath, ['src/cli.ts', '30'], { encoding: 'utf8' });
  expect(child.stdout.trim()).toBe('true');
});`,
    },
    async (f) => {
      const result = expectSuccess(run(f, ['run', 'mutation', 'src/adult.ts']));
      const report = parseReport(result.stdout);
      const boundary = listed(report, 'survived').find(
        (item) => item.original === 'age >= 18' && item.replacement === 'age > 18',
      );
      expect(boundary, result.stdout).toMatchObject({ childProcess: true });
    },
  );
});

test('子プロセスを起動しないテストだけが届く壊し方には、子プロセスの印を付けない', async () => {
  await installedFixtureWithModules(
    {
      ...mutatorFiles,
      'src/adult.ts': 'export const adult = (age: number) => age >= 18;\n',
      'test/a.test.ts': `${header}import { adult } from '../src/adult.ts';
test('adult', () => expect(adult(30)).toBe(true));`,
    },
    async (f) => {
      const result = expectSuccess(run(f, ['run', 'mutation', 'src/adult.ts']));
      const survived = listed(parseReport(result.stdout), 'survived');
      expect(survived.length, result.stdout).toBeGreaterThan(0);
      expect(survived.filter((item) => 'childProcess' in item)).toEqual([]);
    },
  );
});

const userPreloadOption = '--preload=./scripts/import-target.ts';

const importedByPreloadFiles = {
  ...mutatorFiles,
  'src/adult.ts': 'export const adult = (age: number) => age >= 18;\n',
  'scripts/import-target.ts':
    "import { adult } from '../src/adult.ts';\nReflect.set(globalThis, 'adultAtPreload', adult(20));\n",
  ...Object.fromEntries(
    ['a', 'b', 'c'].map((name) => [
      `test/${name}.test.ts`,
      `${header}import { adult } from '../src/adult.ts';
test('${name}', () => {
  expect(Reflect.get(globalThis, 'adultAtPreload')).toBe(true);
  expect(adult(19)).toBe(true);
  expect(adult(17)).toBe(false);
});
`,
    ]),
  ),
};

function preloadConfig(bunWorkers: number, bunArgs: readonly string[]) {
  return JSON.stringify({ ...mutatorConfig, bunWorkers, bunArgs: [...config.bunArgs, ...bunArgs] });
}

test.each([
  { name: 'bunArgs', bunWorkers: 4, bunArgs: [userPreloadOption], env: {}, spaced: false },
  {
    name: 'BUN_OPTIONS',
    bunWorkers: 4,
    bunArgs: [],
    env: { BUN_OPTIONS: userPreloadOption },
    spaced: false,
  },
  {
    name: 'bunWorkersが1のbunArgs',
    bunWorkers: 1,
    bunArgs: [userPreloadOption],
    env: {},
    spaced: false,
  },
  {
    name: '根のパスが空白を含む導入先のbunArgs',
    bunWorkers: 4,
    bunArgs: [userPreloadOption],
    env: {},
    spaced: true,
  },
])(
  '利用者のpreloadを $name で渡し、壊す対象を読み込んでも、一覧と--keyは壊し方を実行して判定する',
  async ({ bunWorkers, bunArgs, env, spaced }) => {
    await installedFixtureWithModules(
      { ...importedByPreloadFiles, '.rein.json': preloadConfig(bunWorkers, bunArgs) },
      async (installedRepo) => {
        const f = spaced
          ? { ...installedRepo, repo: join(dirname(installedRepo.repo), 'with space', 'repo') }
          : installedRepo;
        if (spaced) {
          await cp(installedRepo.repo, f.repo, { recursive: true, verbatimSymlinks: true });
        }
        const listing = expectSuccess(mutation(f, ['src/adult.ts'], env));
        expect(listed(listing.report, 'uncovered'), listing.stdout).toEqual([]);
        const survived = listed(listing.report, 'survived');
        expect(withoutKeys(survived)).toEqual([
          {
            path: 'src/adult.ts',
            line: 1,
            rule: 'EqualityOperator',
            original: 'age >= 18',
            replacement: 'age > 18',
          },
        ]);

        const key = keyOf(survived, 'age >= 18', 'age > 18');
        const single = mutation(f, ['src/adult.ts', '--key', key], env);
        assert(isRecord(single.report), single.output);
        expect(single.report.verdict).toBe('survived');
      },
    );
  },
  240000,
);

const hookPreload = `import { afterEach, beforeEach } from 'bun:test';
import { adult } from '../src/adult.ts';
beforeEach(() => {
  Reflect.set(globalThis, 'adultPrepared', adult(20));
});
afterEach(() => {
  Reflect.set(globalThis, 'adultPrepared', false);
});
`;

function hookPreloadFiles(
  bunWorkers: number,
  preloads: Record<string, string>,
  expectedOrder: string[] | undefined,
) {
  const orderCheck =
    expectedOrder === undefined
      ? ''
      : `  expect(Reflect.get(globalThis, 'preloadOrder')).toEqual(${JSON.stringify(expectedOrder)});\n`;
  return {
    ...mutatorFiles,
    'src/adult.ts': 'export const adult = (age: number) => age >= 18;\n',
    ...preloads,
    '.rein.json': preloadConfig(
      bunWorkers,
      Object.keys(preloads).map((path) => `--preload=./${path}`),
    ),
    ...Object.fromEntries(
      ['a', 'b', 'c'].map((name) => [
        `test/${name}.test.ts`,
        `${header}import { adult } from '../src/adult.ts';
test('${name}', async () => {
  expect(Reflect.get(globalThis, 'adultPrepared')).toBe(true);
${orderCheck}  expect(adult(19)).toBe(true);
  expect(adult(17)).toBe(false);
${
  name === 'a'
    ? `  const child = Bun.spawn([process.execPath, '-e', 'console.log(1)'], { stdout: 'pipe', stderr: 'pipe' });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: '1\\n', stderr: '' });
`
    : ''
}});
`,
      ]),
    ),
  };
}

test.each<{
  name: string;
  bunWorkers: number;
  preloads: Record<string, string>;
  order: string[] | undefined;
}>([
  {
    name: 'bunWorkersが4',
    bunWorkers: 4,
    preloads: { 'scripts/setup.ts': hookPreload },
    order: undefined,
  },
  {
    name: 'bunWorkersが1',
    bunWorkers: 1,
    preloads: { 'scripts/setup.ts': hookPreload },
    order: undefined,
  },
  {
    name: '最上位のawaitの後でhookを登録するpreload',
    bunWorkers: 4,
    preloads: {
      'scripts/setup.ts': `import { afterEach, beforeEach } from 'bun:test';
await Bun.sleep(20);
const { adult } = await import('../src/adult.ts');
beforeEach(() => {
  Reflect.set(globalThis, 'adultPrepared', adult(20));
});
afterEach(() => {
  Reflect.set(globalThis, 'adultPrepared', false);
});
`,
    },
    order: undefined,
  },
  {
    name: '2つ目が1つ目の残した値に追記する2つのpreload',
    bunWorkers: 4,
    preloads: {
      'scripts/setup.ts': `${hookPreload}Reflect.set(globalThis, 'preloadOrder', ['setup']);\n`,
      'scripts/append.ts': "Reflect.get(globalThis, 'preloadOrder').push('append');\n",
    },
    order: ['setup', 'append'],
  },
])(
  'bunArgsのpreloadがbun:testのhookを呼ぶ導入先で、$name でも、一覧と--keyは壊し方を実行して判定し、テストが起こすテストでない子はそのpreloadを読まない',
  async ({ bunWorkers, preloads, order }) => {
    await installedFixtureWithModules(hookPreloadFiles(bunWorkers, preloads, order), async (f) => {
      const listing = expectSuccess(mutation(f, ['src/adult.ts']));
      expect(listed(listing.report, 'uncovered'), listing.stdout).toEqual([]);
      const survived = listed(listing.report, 'survived');
      expect(withoutKeys(survived)).toEqual([
        {
          path: 'src/adult.ts',
          line: 1,
          rule: 'EqualityOperator',
          original: 'age >= 18',
          replacement: 'age > 18',
        },
      ]);

      const key = keyOf(survived, 'age >= 18', 'age > 18');
      const single = mutation(f, ['src/adult.ts', '--key', key]);
      assert(isRecord(single.report), single.output);
      expect(single.report.verdict).toBe('survived');
    });
  },
  240000,
);

test('bunArgsの--preload=が存在しないファイルを指すと、mutationは標準出力に何も書かずに非ゼロで終わる', async () => {
  await installedFixtureWithModules(
    hookPreloadFiles(4, { 'scripts/setup.ts': hookPreload }, undefined),
    async (f) => {
      await writeConfig(
        f,
        JSON.parse(
          preloadConfig(4, ['--preload=./scripts/setup.ts', '--preload=./scripts/missing.ts']),
        ),
      );
      const result = expectFailure(mutation(f, ['src/adult.ts']));
      expect(result.stdout).toBe('');
    },
  );
}, 240000);

test('@mizchi/mutator-bunの計測のpreloadが無いと、prepareを起こさず、標準出力に何も書かず、見つからなかったものを標準エラーに書いて非ゼロで終わる', async () => {
  await installedFixture(
    {
      ...importedByPreloadFiles,
      '.rein.json': JSON.stringify({ ...mutatorConfig, prepare: mutationConfig.prepare }),
      'scripts/prepare.ts': mutationFiles['scripts/prepare.ts'],
    },
    async (f) => {
      const modules = join(f.repo, 'node_modules/@mizchi');
      await mkdir(join(modules, 'mutator/dist'), { recursive: true });
      await writeFile(
        join(modules, 'mutator/package.json'),
        JSON.stringify({ name: '@mizchi/mutator', type: 'module', exports: './dist/index.js' }),
      );
      await writeFile(join(modules, 'mutator/dist/index.js'), '');

      const unresolved = expectFailure(mutation(f, ['src/adult.ts']));
      expect(unresolved.stdout).toBe('');
      expect(unresolved.stderr).toContain('@mizchi/mutator-bun');

      await mkdir(join(modules, 'mutator-bun/dist'), { recursive: true });
      await writeFile(
        join(modules, 'mutator-bun/package.json'),
        JSON.stringify({
          name: '@mizchi/mutator-bun',
          type: 'module',
          exports: { '.': './dist/index.js' },
        }),
      );
      await writeFile(join(modules, 'mutator-bun/dist/index.js'), '');

      const missing = expectFailure(mutation(f, ['src/adult.ts']));
      expect(missing.stdout).toBe('');
      expect(missing.stderr).toContain('node_modules/@mizchi/mutator-bun/src/preload.js');
      expect(prepareCount(f)).toBe(0);
    },
  );
}, 120000);

const adultFiles = {
  ...mutatorFiles,
  'src/adult.ts': 'export const adult = (age: number) => age >= 18;\n',
  'test/a.test.ts': leavingTest(
    header,
    "import { adult } from '../src/adult.ts';",
    'expect(adult(30)).toBe(true)',
  ),
};

test('一覧の実行で導入先のテストが一時ディレクトリに作ったものは、mutationが用意したrein-tmp-のディレクトリの中に作られ、終わると渡したTMPDIRの直下に残らない', async () => {
  await installedFixtureWithModules(adultFiles, async (f) => {
    expectSuccess(run(f, ['run', 'mutation', 'src/adult.ts'], { LEFT_LOG: leftLog(f) }, 120000));
    expect(temporaryEntries(f, ['left-', 'rein-tmp-'])).toEqual([]);
    expect(leftLocations(f)).toEqual(new Set(['rein-tmp-/left-']));
  });
}, 120000);

test('prepareは、os.tmpdir()がrein-tmp-のディレクトリを指し、BUN_OPTIONSがreinを起動したときの値のままの環境で動く', async () => {
  await installedFixtureWithModules(
    {
      ...adultFiles,
      '.rein.json': JSON.stringify({
        ...mutatorConfig,
        prepare: [process.execPath, 'scripts/prepare.ts'],
      }),
      'scripts/prepare.ts':
        "import { writeFileSync } from 'node:fs';\nimport { tmpdir } from 'node:os';\nwriteFileSync(process.env.PREPARE_ENV ?? '/dev/null', JSON.stringify([tmpdir(), process.env.BUN_OPTIONS ?? null]));\n",
    },
    async (f) => {
      const written = join(f.signalsOutsideRepo, 'prepare-env.json');
      expectSuccess(
        run(
          f,
          ['run', 'mutation', 'src/adult.ts'],
          { PREPARE_ENV: written, BUN_OPTIONS: '--smol' },
          120000,
        ),
      );
      const prepared: unknown = JSON.parse(readFileSync(written, 'utf8'));
      expect(prepared).toEqual([expect.any(String), '--smol']);
      assert(Array.isArray(prepared) && typeof prepared[0] === 'string');
      expect(relative(f.runnerTmpdirOutsideRepo, prepared[0])).toMatch(/^rein-tmp-[^/]+$/);
    },
  );
}, 120000);

test('壊す前のテストが落ちて非ゼロで終わるときも、導入先のテストが一時ディレクトリに作ったものとrein-tmp-のディレクトリを、渡したTMPDIRの直下に残さない', async () => {
  await installedFixtureWithModules({ ...adultFiles, 'test/z.test.ts': failing }, async (f) => {
    const result = expectFailure(
      run(f, ['run', 'mutation', 'src/adult.ts'], { LEFT_LOG: leftLog(f) }, 120000),
    );
    expect(result.stderr).toContain('never');
    expect(temporaryEntries(f, ['left-', 'rein-tmp-'])).toEqual([]);
    expect(leftLocations(f)).toEqual(new Set(['rein-tmp-/left-']));
  });
}, 120000);

test('モジュールの壊し方をqualityだけで判定して標準出力のJSONに分け、ログ出力だけの文も判定し、型検査に通らない壊し方と記録した鍵を一覧から外し、追跡ファイルを変えない', async () => {
  await installedFixtureWithModules(mutationFiles, async (f) => {
    const userOptions = '--preload=./scripts/user-preload.ts';
    const env = {
      BUN_OPTIONS: userOptions,
      EXPECT_BUN_OPTIONS: userOptions,
      EXPECT_USER_PRELOAD: '1',
    };

    const untyped = expectSuccess(mutation(f, ['src/rules.ts'], env));
    expect(prepareCount(f)).toBe(1);
    assert(isRecord(untyped.report));
    expect(Object.keys(untyped.report).toSorted()).toEqual([
      'errors',
      'survived',
      'timedOut',
      'uncovered',
    ]);
    const survived = listed(untyped.report, 'survived');
    const uncovered = listed(untyped.report, 'uncovered');
    expect(listed(untyped.report, 'errors')).toEqual([]);
    expect(withoutKeys(survived)).toContainEqual({
      path: 'src/rules.ts',
      line: 5,
      rule: 'EqualityOperator',
      original: 'value.length > 2',
      replacement: 'value.length >= 2',
    });
    expect(withoutKeys(survived)).toContainEqual(narrowingItem);
    expect(withoutKeys(uncovered)).toContainEqual({
      path: 'src/rules.ts',
      line: 14,
      rule: 'ArithmeticOperator',
      original: 'a + b',
      replacement: 'a - b',
    });
    const narrowingKey = keyOf(survived, narrowingItem.original, narrowingItem.replacement);
    const logKey = keyOf(survived, 'value.length > 2', 'value.length >= 2');
    const sumKey = keyOf(uncovered, 'a + b', 'a - b');

    await writeFile(
      join(f.repo, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { strict: true, noEmit: true, allowImportingTsExtensions: true },
      }),
    );
    await writeFile(
      join(f.repo, 'mutator.accepted.json'),
      JSON.stringify({ [logKey]: { reason: 'ログの文言だけが変わる' } }),
    );
    git(f.repo, 'add', 'tsconfig.json');
    git(f.repo, 'commit', '-m', 'tsconfig');
    const before = {
      status: git(f.repo, 'status', '--porcelain'),
      source: readFileSync(join(f.repo, 'src/rules.ts'), 'utf8'),
    };

    const typed = expectSuccess(mutation(f, ['src/rules.ts'], env));
    const typedSurvived = listed(typed.report, 'survived');
    expect(typedSurvived.map(({ key }) => key)).not.toContain(narrowingKey);
    expect(typedSurvived.map(({ key }) => key)).not.toContain(logKey);
    expect(listed(typed.report, 'uncovered').map(({ key }) => key)).toContain(sumKey);
    expect(git(f.repo, 'status', '--porcelain')).toBe(before.status);
    expect(readFileSync(join(f.repo, 'src/rules.ts'), 'utf8')).toBe(before.source);
    expect(existsSync(join(f.repo, '.mutator'))).toBe(true);

    const typeError = expectFailure(mutation(f, ['src/rules.ts', '--key', narrowingKey], env));
    assert(isRecord(typeError.report));
    const { reason, ...typeErrorReport } = typeError.report;
    expect(typeErrorReport).toEqual({ key: narrowingKey, ...narrowingItem, verdict: 'error' });
    expect(String(reason)).toContain('18046');

    const accepted = expectFailure(mutation(f, ['src/rules.ts', '--key', logKey], env));
    expect(accepted.stdout).toBe('');
    expect(accepted.stderr).toContain(
      `この鍵はmutator.accepted.jsonに記録されています（ログの文言だけが変わる）。記録にある鍵は、壊し方を実行せずに止めます。記録から外すと、結果を標準出力に書きます: ${logKey}`,
    );
    expect(existsSync(join(f.repo, '.rein-records/mutator/report/mutation.json'))).toBe(false);

    const notCaught = expectFailure(mutation(f, ['src/rules.ts', '--key', sumKey], env));
    assert(isRecord(notCaught.report));
    expect([notCaught.report.key, notCaught.report.verdict]).toEqual([sumKey, 'uncovered']);

    await writeFile(
      join(f.repo, 'test/sum.test.ts'),
      `${header}import { sum } from '../src/rules.ts';\ntest('sum', () => expect(sum(2, 1)).toBe(3));\n`,
    );
    const caught = expectSuccess(mutation(f, ['src/rules.ts', '--key', sumKey], env));
    expect(caught.report).toEqual({
      key: sumKey,
      path: 'src/rules.ts',
      line: 14,
      rule: 'ArithmeticOperator',
      original: 'a + b',
      replacement: 'a - b',
      verdict: 'killed',
    });

    const unknown = expectFailure(mutation(f, ['src/rules.ts', '--key', 'no-such-key'], env));
    expect(unknown.stdout).toBe('');
    expect(unknown.stderr).toContain(
      '鍵に当たる壊し方が今のsrc/rules.tsから作られません: no-such-key',
    );
  });
}, 300000);

const extraSource = `export function drain(items: number[]) {
  let pending = true;
  let total = 0;
  while (pending) {
    total += items.length;
    pending = false;
  }
  return total;
}

export function spawned(flag: boolean) {
  return flag ? 'yes' : 'no';
}
`;

test('名前にglobの記号を含むモジュールで、終わらない壊し方はtimedOutに、テストが起こした子プロセスだけが実行する壊し方はuncoveredに入り、時間切れの--keyは終了0で終わる', async () => {
  await installedFixtureWithModules(
    {
      ...mutationFiles,
      'src/[id]/extra.ts': extraSource,
      'test/extra.test.ts': `${header}import { drain } from '../src/[id]/extra.ts';\ntest('drain', () => expect(drain([1, 2])).toBe(2));\n`,
      'test/spawn.test.ts': `${header}import { spawnSync } from 'node:child_process';
test('spawned', () => {
  const child = spawnSync(process.execPath, ['-e', "import('./src/[id]/extra.ts').then((m) => process.exit(m.spawned(true) === 'yes' ? 0 : 1))"]);
  expect(child.status).toBe(0);
});
`,
    },
    async (f) => {
      const result = expectSuccess(mutation(f, ['src/[id]/extra.ts']));
      expect(withoutKeys(listed(result.report, 'timedOut'))).toContainEqual({
        path: 'src/[id]/extra.ts',
        line: 6,
        rule: 'BooleanLiteral',
        original: 'false',
        replacement: 'true',
      });
      const uncovered = withoutKeys(listed(result.report, 'uncovered'));
      expect(uncovered).toContainEqual({
        path: 'src/[id]/extra.ts',
        line: 12,
        rule: 'ConditionalExpression',
        original: 'flag',
        replacement: 'false',
      });
      expect(uncovered.filter(({ line }) => line < 10)).toEqual([]);
      const loopKey = keyOf(listed(result.report, 'timedOut'), 'false', 'true');

      const key = expectSuccess(mutation(f, ['src/[id]/extra.ts', '--key', loopKey]));
      assert(isRecord(key.report));
      expect([key.report.key, key.report.verdict]).toEqual([loopKey, 'timedOut']);
    },
  );
}, 240000);

const workerProbe = `${header}import { appendFileSync } from 'node:fs';
test('overlap', async () => {
  const log = process.env.WORKER_LOG;
  if (log !== undefined) appendFileSync(log, \`\${Date.now()} 1\\n\`);
  await Bun.sleep(700);
  if (log !== undefined) appendFileSync(log, \`\${Date.now()} -1\\n\`);
});
`;

const pacingFiles = {
  ...files,
  '.gitignore': 'node_modules\n',
  'src/tiny.ts': 'export function isPositive(n: number) {\n  return n > 0;\n}\n',
  'test/tiny.test.ts': `${header}import { isPositive } from '../src/tiny.ts';
test('tiny', () => {
  expect(isPositive(1)).toBe(true);
  expect(isPositive(-1)).toBe(false);
});
`,
  'test/slow.test.ts': `${header}import { appendFileSync } from 'node:fs';
test('slow-baseline', async () => {
  const log = process.env.WORKER_LOG;
  if (log !== undefined) appendFileSync(log, \`\${Date.now()} 1\\n\`);
  await Bun.sleep(Number(process.env.SLOW_MS ?? '0'));
  if (log !== undefined) appendFileSync(log, \`\${Date.now()} -1\\n\`);
});
`,
  'test/w1.test.ts': workerProbe,
  'test/w2.test.ts': workerProbe,
  'test/w3.test.ts': workerProbe,
};

function maxOverlap(log: string) {
  const events = readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => line.split(' ').map(Number))
    .toSorted(([a = 0, da = 0], [b = 0, db = 0]) => a - b || da - db);
  let running = 0;
  let most = 0;
  for (const [, delta = 0] of events) {
    running += delta;
    most = Math.max(most, running);
  }
  return most;
}

test('mutatorへ、Bunの既定の5000の3倍の時間切れと、bunWorkersの並列数を渡し、bunWorkersの省略時は4を渡し、外側のmutatorが起こしたテストの中から起こしても同じものを渡す', async () => {
  await installedFixtureWithModules(pacingFiles, async (f) => {
    const log = join(f.signalsOutsideRepo, 'workers.log');
    const pace = async (
      settings: { bunWorkers?: number },
      slowMs: number,
      env: NodeJS.ProcessEnv = {},
    ) => {
      await writeConfig(f, { ...config, ...settings });
      await writeFile(log, '');
      await rm(join(f.repo, '.mutator'), { recursive: true, force: true });
      return mutation(f, ['src/tiny.ts'], { ...env, WORKER_LOG: log, SLOW_MS: String(slowMs) });
    };

    const spaced = expectSuccess(await pace({ bunWorkers: 1 }, 1500));
    expect(maxOverlap(log)).toBe(1);
    expect(spaced.stderr).toContain('total test worker limit: 1');

    const joined = expectSuccess(await pace({ bunWorkers: 2 }, 1500));
    expect(maxOverlap(log)).toBe(2);
    expect(joined.stderr).toContain('total test worker limit: 2');
    expect(joined.stderr).toContain('(2 sessions;');

    const defaults = expectSuccess(await pace({}, 6000));
    expect(defaults.stderr).toContain('total test worker limit: 4');

    const nested = await pace({}, 6000, {
      MUTATOR_BUN_MANIFEST: join(f.signalsOutsideRepo, 'outer-manifest.json'),
      MUTATOR_BUN_OUT: join(f.signalsOutsideRepo, 'outer-out'),
      MUTATOR_ACTIVE: 'outer-mutant',
    });
    expect(nested.code, nested.output).toBe(0);
    expect(nested.stderr).toContain('total test worker limit: 4');
    expect(nested.report).toEqual(defaults.report);
  });
}, 300000);

test('テストのファイルの本体でsetDefaultTimeoutに渡した値は、mutationが渡す時間切れで伸びず、壊す前のテストがその値で落ちると、やり直さずに落ちたテストの名前を標準エラーに出し、標準出力に何も書かずに非ゼロで終わる', async () => {
  await installedFixtureWithModules(
    {
      ...mutationFiles,
      'test/slow.test.ts': `${header}import { setDefaultTimeout } from 'bun:test';
setDefaultTimeout(100);
test('slow-baseline', async () => {\n  await Bun.sleep(1000);\n  expect(1).toBe(1);\n});\n`,
    },
    async (f) => {
      const result = expectFailure(mutation(f, ['src/rules.ts']));
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('slow-baseline');
      expect(prepareCount(f)).toBe(1);
    },
  );
}, 120000);

test('package.jsonがGitのルートより下にあり、mutatorが親のディレクトリのnode_modulesにあっても、nodeの無いPATHで最後まで走り、tsconfig.jsonが無ければ型検査をしない', async () => {
  const nested = Object.fromEntries(
    Object.entries(mutationFiles)
      .filter(([path]) => path !== '.gitignore')
      .map(([path, body]) => [`workspace/${path}`, body]),
  );
  await fixture({ ...nested, '.gitignore': 'node_modules\n' }, async (root) => {
    await linkModules(root.repo);
    const f = { ...root, repo: join(root.repo, 'workspace') };
    installed(f);
    const bin = join(root.signalsOutsideRepo, 'bin');
    await mkdir(bin);
    for (const command of ['bun', 'git']) {
      const found = spawnSync('which', [command], { encoding: 'utf8' }).stdout.trim();
      await symlink(command === 'bun' ? process.execPath : found, join(bin, command));
    }
    expect(spawnSync('node', ['--version'], { env: { PATH: bin } }).error).toBeDefined();

    const result = expectSuccess(mutation(f, ['src/rules.ts'], { PATH: bin }));
    expect(withoutKeys(listed(result.report, 'survived'))).toContainEqual(narrowingItem);
    expect(git(root.repo, 'status', '--porcelain')).toBe('');
  });
}, 180000);

const usage =
  'mutationは「mutation <モジュール> [--with-assurance]」か「mutation <モジュール> --key <鍵> [--with-assurance]」か「mutation --check-changes」の形で呼びます';

const assuranceFiles = {
  ...mutatorFiles,
  '.rein.json': JSON.stringify({
    ...mutatorConfig,
    assurance: ['test/assurance.test.ts'],
  }),
  'src/rules.ts': rulesSource,
  'test/rules.test.ts': `${header}import { isAdult, label } from '../src/rules.ts';
test('upper', () => expect(label('ab')).toBe('AB'));
test('adult', () => expect(isAdult(30)).toBe(true));
`,
  'test/assurance.test.ts': `${header}import { sum } from '../src/rules.ts';
test('sum', () => expect(sum(2, 1)).toBe(3));
`,
  'other/outside.test.ts': failing,
};

test('--with-assuranceを渡すと、assuranceのテストだけが拾う壊し方を、一覧でも--keyでもassuranceのテストで判定し、渡さなければqualityだけで判定する', async () => {
  await installedFixtureWithModules(assuranceFiles, async (f) => {
    const qualityOnly = expectSuccess(mutation(f, ['src/rules.ts']));
    const uncovered = listed(qualityOnly.report, 'uncovered');
    expect(withoutKeys(uncovered)).toContainEqual({
      path: 'src/rules.ts',
      line: 14,
      rule: 'ArithmeticOperator',
      original: 'a + b',
      replacement: 'a - b',
    });
    const sumKey = keyOf(uncovered, 'a + b', 'a - b');

    const withAssurance = expectSuccess(mutation(f, ['src/rules.ts', '--with-assurance']));
    expect(withAssurance.stderr).not.toContain('never');
    const listedKeys = (['survived', 'uncovered', 'timedOut', 'errors'] as const).flatMap((name) =>
      listed(withAssurance.report, name).map(({ key }) => key),
    );
    expect(listedKeys).not.toContain(sumKey);
    expect(listed(withAssurance.report, 'survived').map(({ key }) => key)).toContain(
      keyOf(listed(qualityOnly.report, 'survived'), 'value.length > 2', 'value.length >= 2'),
    );

    const notCaught = expectFailure(mutation(f, ['src/rules.ts', '--key', sumKey]));
    assert(isRecord(notCaught.report));
    expect([notCaught.report.key, notCaught.report.verdict]).toEqual([sumKey, 'uncovered']);

    for (const args of [
      ['src/rules.ts', '--key', sumKey, '--with-assurance'],
      ['src/rules.ts', '--with-assurance', '--key', sumKey],
    ]) {
      const caught = expectSuccess(mutation(f, args));
      assert(isRecord(caught.report));
      expect([caught.report.key, caught.report.verdict]).toEqual([sumKey, 'killed']);
    }
  });
}, 300000);

test('使えない呼び方と設定では、mutatorを起こさずに理由を示して非ゼロで終わる', async () => {
  await installedFixtureWithModules(mutationFiles, async (f) => {
    for (const [args, message] of [
      [['src/rules.ts', '--tests', 'test/rules.test.ts'], usage],
      [['--key', 'abc'], usage],
      [[], usage],
      [['--with-assurance'], usage],
      [['src/rules.ts', '--with-assurance', '--with-assurance'], usage],
      [['src/rules.ts', '--key', '--with-assurance'], usage],
      [['--check-changes', '--with-assurance'], usage],
      [['--with-assurance', '--check-changes'], usage],
      [['../outside.ts'], 'repo相対パスが必要です'],
      [['src/missing.ts'], '対象のモジュールがrepoの中のファイルではありません'],
    ] as const) {
      const result = expectFailure(mutation(f, [...args]));
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain(message);
    }

    for (const [bunArgs, offending] of [
      [['scripts/wrap.ts'], 'scripts/wrap.ts'],
      [['--env-file', '.env.test'], '.env.test'],
      [['--env-file=my env'], '--env-file=my env'],
    ] as const) {
      await writeConfig(f, { ...mutationConfig, bunArgs });
      const rejected = expectFailure(mutation(f, ['src/rules.ts']));
      expect(rejected.stdout).toBe('');
      expect(rejected.stderr).toContain(
        `bunArgsの「${offending}」は、mutationでは渡せません。壊し方を実行せずに止めます。bunArgsの各要素は-で始め、空白を含めず、値を取る引数は--env-file=.env.testのように=でつないでください。スクリプトなら、`,
      );
      expect(rejected.stderr).toContain('ファイルの配置と接続');
    }

    await writeConfig(f, mutationConfig);
    await writeFile(
      join(f.repo, 'bunfig.toml'),
      '[install]\nexact = true\n\n[test]\ntimeout = 1\n',
    );
    const bunfig = expectFailure(mutation(f, ['src/rules.ts']));
    expect(bunfig.stderr).toContain('bunfig.tomlが[install]のほかの設定を持つ');

    await writeFile(
      join(f.repo, 'bunfig.toml'),
      '[install]\nexact = true\n\n[test] # 見出しの後ろのコメント\ntimeout = 1\n',
    );
    const commented = expectFailure(mutation(f, ['src/rules.ts']));
    expect(commented.stderr).toContain('bunfig.tomlが[install]のほかの設定を持つ');

    await writeFile(join(f.repo, 'bunfig.toml'), '[install]\nexact = true\n');
    for (const record of [
      '{',
      '[]',
      '{"k1":"理由"}',
      '{"k1":{"reason":"理由"},"k2":"壊れた項目"}',
    ]) {
      await writeFile(join(f.repo, 'mutator.accepted.json'), record);
      const unreadable = expectFailure(mutation(f, ['src/rules.ts', '--key', 'k1']));
      expect(unreadable.stdout).toBe('');
      expect(unreadable.stderr, record).toContain(
        'mutator.accepted.jsonを読めません。{"<鍵>": {"reason": "<理由>"}}の形で書いてください',
      );
      const missing = expectFailure(mutation(f, ['src/missing.ts', '--key', 'k1']));
      expect(missing.stderr, record).toContain(
        '対象のモジュールがrepoの中のファイルではありません: src/missing.ts',
      );
      expect(missing.stderr, record).not.toContain('mutator.accepted.jsonを読めません');
    }
    expect(prepareCount(f)).toBe(4);
    await unlink(join(f.signalsOutsideRepo, 'prepare.log'));
    await unlink(join(f.repo, 'mutator.accepted.json'));

    await unlink(join(f.repo, 'node_modules'));
    for (const installOnly of [
      '[install]\nexact = true\n',
      'install.exact = true\n',
      '[install] # 見出しの後ろのコメント\nexact = true\n\n[install.cache] # 入れ子の表\ndisable = false\n',
    ]) {
      await writeFile(join(f.repo, 'bunfig.toml'), installOnly);
      const missing = expectFailure(mutation(f, ['src/rules.ts']));
      expect(missing.stderr, installOnly).toContain('@mizchi/mutatorを読み込めません');
    }
    expect(prepareCount(f)).toBe(0);
  });
}, 120000);

test('prepareが失敗するか、qualityが0件なら、mutatorを起こさずに、標準出力に何も書かず非ゼロで終わる', async () => {
  await installedFixtureWithModules(mutationFiles, async (f) => {
    await writeFile(
      join(f.repo, 'scripts/prepare.ts'),
      mutationFiles['scripts/prepare.ts'] + 'process.exit(1);\n',
    );
    const failed = expectFailure(mutation(f, ['src/rules.ts']));
    expect(failed.stdout).toBe('');
    expect(prepareCount(f)).toBe(1);
    expect(existsSync(join(f.repo, '.mutator'))).toBe(false);

    await writeFile(join(f.repo, 'scripts/prepare.ts'), mutationFiles['scripts/prepare.ts']);
    await writeConfig(f, {
      ...mutationConfig,
      assurance: Object.keys(mutationFiles).filter((path) => /^test\/[^/]+\.test\.ts$/.test(path)),
    });
    const empty = expectFailure(mutation(f, ['src/rules.ts']));
    expect(empty.stdout).toBe('');
    expect(empty.stderr).toContain('候補0件');
    expect(prepareCount(f)).toBe(1);
    expect(existsSync(join(f.repo, '.mutator'))).toBe(false);
  });
}, 120000);

test('mutationの再実行の案内は、scriptの名前ではなく、実行したコマンドをそのまま示す', async () => {
  await installedFixtureWithModules(mutationFiles, async (f) => {
    await writeFile(
      join(f.repo, 'scripts/prepare.ts'),
      mutationFiles['scripts/prepare.ts'] + 'process.exit(1);\n',
    );
    const failed = expectFailure(mutation(f, ['src/rules.ts']));
    expect(failed.output).toMatch(
      /再実行: \S+ \S*scripts\/rein\/runtime\.mjs mutation src\/rules\.ts\n/,
    );
  });
}, 120000);

test('pnpmがscriptの名前の後に書いた--をそのまま渡しても、mutationはモジュールを読んでprepareまで進む', async () => {
  await installedFixtureWithModules(mutationFiles, async (f) => {
    await writeFile(
      join(f.repo, 'scripts/prepare.ts'),
      mutationFiles['scripts/prepare.ts'] + 'process.exit(1);\n',
    );
    expectFailure(mutation(f, ['--', 'src/rules.ts']));
    expect(prepareCount(f)).toBe(1);
  });
}, 120000);

test('mutatorが壊し方を作らなかったモジュールは、空の一覧を書いて終了0で終わり、作らなかったことを示す', async () => {
  await installedFixtureWithModules(
    {
      ...mutationFiles,
      'src/types.ts': 'export type Age = number;\nexport interface Person {\n  age: Age;\n}\n',
      'src/ambient.d.ts': 'declare const ambient: number;\n',
    },
    async (f) => {
      for (const module of ['src/types.ts', 'src/ambient.d.ts']) {
        const result = expectSuccess(mutation(f, [module]));
        expect(result.report).toEqual({ survived: [], uncovered: [], timedOut: [], errors: [] });
        expect(result.stderr).toContain(
          `mutatorは${module}から壊し方を作りませんでした。mutatorが対象にしないファイルか、壊せるコードが無いファイルです`,
        );
        expect(result.stderr).toContain('テストをすり抜けた壊し方は0件です（時間切れ0件）');
      }
      const rules = expectSuccess(mutation(f, ['src/rules.ts']));
      expect(rules.stderr).not.toContain('から壊し方を作りませんでした');
    },
  );
}, 240000);

const fixedReportMutator = (
  reportFiles: Record<string, unknown>,
) => `import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const directory = process.argv[process.argv.indexOf('--report-dir') + 1];
mkdirSync(directory, { recursive: true });
writeFileSync(join(directory, 'mutation.json'), JSON.stringify({ files: ${JSON.stringify(reportFiles)} }));
`;

async function installFakeMutator(f: Fixture, cli: string) {
  const mutator = join(f.repo, 'node_modules/@mizchi/mutator');
  await mkdir(join(mutator, 'dist'), { recursive: true });
  await writeFile(join(mutator, 'package.json'), JSON.stringify({ name: '@mizchi/mutator' }));
  await writeFile(join(mutator, 'dist/cli.js'), cli);
  const mutatorBun = join(f.repo, 'node_modules/@mizchi/mutator-bun');
  await mkdir(join(mutatorBun, 'dist'), { recursive: true });
  await mkdir(join(mutatorBun, 'src'));
  await writeFile(
    join(mutatorBun, 'package.json'),
    JSON.stringify({ name: '@mizchi/mutator-bun', exports: { '.': './dist/index.js' } }),
  );
  await writeFile(join(mutatorBun, 'dist/index.js'), '');
  await writeFile(join(mutatorBun, 'src/preload.js'), '');
}

const pendingLocation = { start: { line: 10, column: 10 }, end: { line: 10, column: 19 } };
const reportingMutator = fixedReportMutator({
  'src/rules.ts': {
    source: rulesSource,
    mutants: [
      {
        id: 'pending-1',
        mutatorName: 'EqualityOperator',
        replacement: 'age > 18',
        status: 'Pending',
        statusReason: 'not run',
        location: pendingLocation,
      },
      {
        id: 'killed-1',
        mutatorName: 'EqualityOperator',
        replacement: 'age < 18',
        status: 'Killed',
        location: pendingLocation,
      },
    ],
  },
});

test('--keyの実行は、prepareが書いた後のmutator.accepted.jsonを読む', async () => {
  await installedFixtureWithModules(mutationFiles, async (f) => {
    await writeFile(
      join(f.repo, 'scripts/prepare.ts'),
      "import { writeFileSync } from 'node:fs';\nwriteFileSync('mutator.accepted.json', '{');\n",
    );
    const rewritten = expectFailure(mutation(f, ['src/rules.ts', '--key', 'k1']));
    expect(rewritten.stdout).toBe('');
    expect(rewritten.stderr).toContain('mutator.accepted.jsonを読めません');
  });
}, 120000);

test('mutatorが判定を返さなかった壊し方をerrorsに入れ、一覧を書いて非ゼロで終わる', async () => {
  await fixture(mutationFiles, async (f) => {
    await installFakeMutator(f, reportingMutator);
    installed(f);
    const result = expectFailure(mutation(f, ['src/rules.ts']));
    expect(result.report).toEqual({
      survived: [],
      uncovered: [],
      timedOut: [],
      errors: [
        {
          key: 'pending-1',
          path: 'src/rules.ts',
          line: 10,
          rule: 'EqualityOperator',
          original: 'age >= 18',
          replacement: 'age > 18',
          reason: 'mutatorが判定を返しませんでした（Pending: not run）',
        },
      ],
    });
    expect(result.stderr).toContain('mutatorが判定を返さなかった壊し方が1件あります');
  });
}, 120000);

test('mutatorの報告に項目が1つも無ければ、空の一覧を書いて終了0で終わる', async () => {
  await fixture(mutationFiles, async (f) => {
    await installFakeMutator(f, fixedReportMutator({}));
    installed(f);
    const result = expectSuccess(mutation(f, ['src/rules.ts']));
    expect(result.report).toEqual({ survived: [], uncovered: [], timedOut: [], errors: [] });
    expect(result.stderr).toContain('mutatorはsrc/rules.tsから壊し方を作りませんでした');
  });
}, 120000);

function checkChanges(f: Fixture) {
  return run(f, ['--no-env-file', 'scripts/rein/runtime.mjs', 'mutation', '--check-changes']);
}

const changeFiles = { ...files, 'mutator.accepted.json': '{}\n' };
const outsideMessage = '改善の処理が変えてよいファイルの外の変更があります: ';

test('--check-changesは、比較元にあるテストと記録ファイルの変更と、追跡外と追加した新しいファイルだけなら、終了0で終わる', async () => {
  await installedFixture(changeFiles, async (f) => {
    await writeFile(
      join(f.repo, 'test/a.test.ts'),
      `${header}test('a', () => expect(2).toBe(2));\n`,
    );
    await writeFile(join(f.repo, 'mutator.accepted.json'), '{\n  "abc": { "reason": "理由" }\n}\n');
    await mkdir(join(f.repo, 'test/fixtures'));
    await writeFile(join(f.repo, 'test/fixtures/helper.ts'), 'export const helper = 1;\n');
    await writeFile(join(f.repo, 'test/staged.json'), '{}\n');
    git(f.repo, 'add', 'test/staged.json');

    const result = expectSuccess(checkChanges(f));
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('改善の処理が変えてよいファイルの外の変更はありません');
  });
});

test('--check-changesは、比較元にあるテストでないファイルの変更、テストの削除、テストの改名を、パスを示して非ゼロで終わる', async () => {
  await installedFixture(changeFiles, async (f) => {
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 3;\n');
    await unlink(join(f.repo, 'test/b.test.ts'));
    git(f.repo, 'mv', 'test/a.test.ts', 'test/renamed.test.ts');
    await writeFile(join(f.repo, 'test/helper.ts'), 'export const helper = 1;\n');

    const result = expectFailure(checkChanges(f));
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(outsideMessage);
    for (const reported of [
      'src/input.ts（テストのファイルとmutator.accepted.jsonの外の変更）',
      'test/a.test.ts（比較元にあるファイルの削除）',
      'test/b.test.ts（比較元にあるファイルの削除）',
    ]) {
      expect(result.stderr).toContain(reported);
    }
    for (const allowed of ['test/renamed.test.ts', 'test/helper.ts']) {
      expect(result.stderr).not.toContain(allowed);
    }
  });
});

test('package.jsonがGitのルートより下にあるrepoでも、--check-changesはパスをpackage.jsonのディレクトリから読み、ディレクトリの外の変更と新しいファイルを外の変更とする', async () => {
  const nested = Object.fromEntries(
    Object.entries({
      ...changeFiles,
      '.rein.json': JSON.stringify({ ...config, testGlobs: ['**/*.test.ts'] }),
    }).map(([path, body]) => [`workspace/${path}`, body]),
  );
  const sibling = `${header}test('x', () => expect(1).toBe(1));\n`;
  await fixture(
    { ...nested, 'other/file.txt': 'outside\n', 'other/x.test.ts': sibling },
    async (root) => {
      const f = { ...root, repo: join(root.repo, 'workspace') };
      installed(f);
      await writeFile(
        join(f.repo, 'test/a.test.ts'),
        `${header}test('a', () => expect(2).toBe(2));\n`,
      );
      await writeFile(join(root.repo, 'other/file.txt'), 'changed\n');
      await writeFile(join(root.repo, 'other/new.txt'), 'new\n');
      await writeFile(join(root.repo, 'other/x.test.ts'), `${sibling}// changed\n`);

      const result = expectFailure(checkChanges(f));
      expect(result.stderr).toContain(outsideMessage);
      for (const reported of [
        '../other/file.txt（package.jsonのディレクトリの外の変更）',
        '../other/x.test.ts（package.jsonのディレクトリの外の変更）',
        '../other/new.txt（package.jsonのディレクトリの外の変更）',
      ]) {
        expect(result.stderr).toContain(reported);
      }
      expect(result.stderr).not.toContain('test/a.test.ts');
    },
  );
});

test('--check-changesは、branchへcommitしたテストでないファイルの変更も、比較元との分岐点から数えて外の変更とする', async () => {
  await installedFixture(changeFiles, async (f) => {
    git(f.repo, 'checkout', '-b', 'rein/improve-tests-1');
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 3;\n');
    git(f.repo, 'commit', '-am', 'change');

    const result = expectFailure(checkChanges(f));
    expect(result.stderr).toContain(
      `${outsideMessage}src/input.ts（テストのファイルとmutator.accepted.jsonの外の変更）`,
    );
  });
});

test('--check-changesは、.github/の下に足した新しいファイルを外の変更とする', async () => {
  await installedFixture(changeFiles, async (f) => {
    await mkdir(join(f.repo, '.github/workflows'), { recursive: true });
    await writeFile(join(f.repo, '.github/workflows/x.yml'), 'on: push\n');

    const result = expectFailure(checkChanges(f));
    expect(result.stderr).toContain(
      `${outsideMessage}.github/workflows/x.yml（.github/の下の変更）`,
    );
  });
});

test('mutationがBunの実行から外すテストの候補は、テストの名前を持つシンボリックリンクを含み、テストの名前でないファイルを含まない', async () => {
  await fixture({ 'test/real.test.ts': '', 'src/plain.ts': '' }, async (f) => {
    await symlink(join(f.repo, 'test/real.test.ts'), join(f.repo, 'test/linked.test.ts'));
    expect(mutationTestFiles(f.repo)).toEqual(['test/linked.test.ts', 'test/real.test.ts']);
  });
});

const childRules = `export function isAdult(age: number) {
  return age >= 18;
}

export function isChild(age: number) {
  return age < 13;
}
`;

const childFiles = {
  ...mutatorFiles,
  'src/rules.ts': childRules,
  'src/cli.ts': `import { isAdult, isChild } from './rules.ts';
const age = Number(process.argv[2]);
console.log(JSON.stringify([isAdult(age), isChild(age)]));
`,
  'test/cli.test.ts': `${header}import { spawnSync } from 'node:child_process';
test('cli', () => {
  const child = spawnSync(process.execPath, ['src/cli.ts', '18'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '' },
  });
  expect(JSON.parse(child.stdout)[0]).toBe(true);
});
`,
};

const childOnlyTest = `${header}import { spawnSync } from 'node:child_process';
test('child-only', () => {
  const child = spawnSync(process.execPath, ['src/cli.ts', '13'], { encoding: 'utf8' });
  expect(JSON.parse(child.stdout)[1]).toBe(false);
});
`;

function baselineFile(f: Fixture) {
  return join(f.repo, '.rein-records/mutator/copy-baseline.json');
}

function copiesLeft(f: Fixture) {
  return readdirSync(f.runnerTmpdirOutsideRepo).filter((name) => name.startsWith('rein-mutation-'));
}

function keyReport(
  f: Fixture,
  module: string,
  key: string,
  env: NodeJS.ProcessEnv = {},
  extra: string[] = [],
) {
  const result = mutation(f, [module, '--key', key, ...extra], env);
  assert(isRecord(result.report), result.output);
  return { ...result, report: result.report };
}

function childKeys(f: Fixture, env: NodeJS.ProcessEnv = {}) {
  const list = expectSuccess(mutation(f, ['src/rules.ts'], env));
  const items = [...listed(list.report, 'survived'), ...listed(list.report, 'uncovered')];
  return {
    items,
    caught: keyOf(items, 'age >= 18', 'age > 18'),
    missed: keyOf(items, 'age < 13', 'age <= 13'),
  };
}

function gitState(f: Fixture) {
  return ['status --porcelain', 'worktree list', 'remote -v', 'branch', 'ls-files -s'].map((args) =>
    git(f.repo, ...args.split(' ')),
  );
}

test('子プロセスが拾う壊し方の--keyは、環境を置き換えた子でも、commitしていないテストでも、repoの写しで判定してkilledにし、拾わない壊し方と子プロセスの印の無い壊し方と一覧はそのままにし、導入先のGitの状態とファイルを変えない', async () => {
  await installedFixtureWithModules(
    {
      ...childFiles,
      'src/sum.ts': 'export function sum(a: number, b: number) {\n  return a + b;\n}\n',
      'test/sum.test.ts': `${header}import { sum } from '../src/sum.ts';\ntest('sum', () => expect(sum(0, 0)).toBe(0));\n`,
    },
    async (f) => {
      const { items, caught, missed } = childKeys(f);
      expect(items.find((item) => item.key === caught)).toMatchObject({ childProcess: true });
      expect(items.find((item) => item.key === missed)).toMatchObject({ childProcess: true });
      expect(existsSync(baselineFile(f))).toBe(false);

      const sumList = expectSuccess(mutation(f, ['src/sum.ts']));
      const sumKey = keyOf(listed(sumList.report, 'survived'), 'a + b', 'a - b');
      const plain = expectFailure(keyReport(f, 'src/sum.ts', sumKey));
      expect(plain.report.verdict).toBe('survived');
      expect(plain.report).not.toHaveProperty('childProcess');
      expect(existsSync(baselineFile(f))).toBe(false);

      const before = gitState(f);
      const killed = expectSuccess(keyReport(f, 'src/rules.ts', caught));
      expect(killed.report).toMatchObject({ key: caught, verdict: 'killed', childProcess: true });
      expect(killed.report).not.toHaveProperty('unobserved');
      expect(existsSync(baselineFile(f))).toBe(true);

      const missedResult = expectFailure(keyReport(f, 'src/rules.ts', missed));
      expect(String(missedResult.report.verdict)).toMatch(/^(survived|uncovered)$/);
      expect(missedResult.report).not.toHaveProperty('unobserved');
      expect(missedResult.stderr).toContain('テストは、この壊し方を拾いません');

      expect(gitState(f)).toEqual(before);
      expect(readFileSync(join(f.repo, 'src/rules.ts'), 'utf8')).toBe(childRules);
      expect(copiesLeft(f)).toEqual([]);

      await writeFile(join(f.repo, 'src/notes.txt'), 'staged\n');
      git(f.repo, 'add', 'src/notes.txt');
      const staged = gitState(f);
      const index = { GIT_INDEX_FILE: join(f.repo, '.git/index') };
      expectSuccess(keyReport(f, 'src/rules.ts', caught, index));
      expect(gitState(f)).toEqual(staged);

      await writeFile(join(f.repo, 'test/child-only.test.ts'), childOnlyTest);
      const untracked = expectSuccess(keyReport(f, 'src/rules.ts', missed));
      expect(untracked.report).toMatchObject({ key: missed, verdict: 'killed' });
      expect(readFileSync(join(f.repo, 'src/rules.ts'), 'utf8')).toBe(childRules);
      expect(copiesLeft(f)).toEqual([]);
    },
  );
}, 600000);

test('写しでの判定で導入先のテストが一時ディレクトリに作ったものは、写しのディレクトリのtmpの中に作られ、終わると渡したTMPDIRの直下に残らない', async () => {
  await installedFixtureWithModules(
    {
      ...childFiles,
      'test/left.test.ts': leavingTest(
        header,
        "import { isAdult } from '../src/rules.ts';",
        'expect(isAdult(30)).toBe(true)',
      ),
    },
    async (f) => {
      const env = { LEFT_LOG: leftLog(f) };
      const { caught } = childKeys(f, env);
      const killed = expectSuccess(keyReport(f, 'src/rules.ts', caught, env));
      expect(killed.report).toMatchObject({ key: caught, verdict: 'killed' });
      expect(temporaryEntries(f, ['left-', 'rein-tmp-', 'rein-mutation-'])).toEqual([]);
      expect(leftLocations(f)).toEqual(new Set(['rein-tmp-/left-', 'rein-mutation-/tmp/left-']));
    },
  );
}, 600000);

const gitProbe = `${header}import { spawnSync } from 'node:child_process';
const out = (...args: string[]) => spawnSync('git', args, { encoding: 'utf8' }).stdout.trim();
test.skipIf(process.env.EXPECT_HEAD === undefined)('git', () => {
  expect(out('branch', '--show-current')).toBe(process.env.EXPECT_BRANCH ?? '');
  expect(out('rev-parse', 'HEAD')).toBe(process.env.EXPECT_HEAD ?? '');
  expect(out('ls-files', '-s')).toBe(process.env.EXPECT_INDEX ?? '');
});
`;

function expectChildVerdicts(f: Fixture, env: NodeJS.ProcessEnv = {}) {
  const { caught, missed } = childKeys(f, env);
  const killed = expectSuccess(keyReport(f, 'src/rules.ts', caught, env));
  expect(killed.report).toMatchObject({ key: caught, verdict: 'killed', childProcess: true });
  const kept = expectFailure(keyReport(f, 'src/rules.ts', missed, env));
  expect(String(kept.report.verdict)).toMatch(/^(survived|uncovered)$/);
  expect(kept.report).not.toHaveProperty('unobserved');
}

test('導入先のHEADが既定でないbranchを指していても、branchを指していなくても、branchとHEADとindexを読むテストは写しで通り、子プロセスが拾う壊し方だけをkilledにする', async () => {
  await installedFixtureWithModules({ ...childFiles, 'test/git.test.ts': gitProbe }, async (f) => {
    git(f.repo, 'checkout', '--quiet', '-b', 'feature');
    const expected = (branch: string) => ({
      EXPECT_BRANCH: branch,
      EXPECT_HEAD: git(f.repo, 'rev-parse', 'HEAD'),
      EXPECT_INDEX: git(f.repo, 'ls-files', '-s'),
    });
    expectChildVerdicts(f, expected('feature'));
    git(f.repo, 'checkout', '--quiet', '--detach');
    expectChildVerdicts(f, expected(''));
  });
}, 600000);

test('package.jsonがGitのルートより下にあっても、子プロセスが拾う壊し方を写しで判定してkilledにする', async () => {
  const nested = Object.fromEntries(
    Object.entries(childFiles)
      .filter(([path]) => path !== '.gitignore')
      .map(([path, body]) => [`workspace/${path}`, body]),
  );
  await fixture({ ...nested, '.gitignore': 'node_modules\n' }, async (root) => {
    await linkModules(root.repo);
    const f = { ...root, repo: join(root.repo, 'workspace') };
    installed(f);
    expectChildVerdicts(f);
    expect(git(root.repo, 'status', '--porcelain')).toBe('');
  });
}, 600000);

test('prepareが作るファイルを子プロセスが動かすとき、子が拾う壊し方を写しのprepareの後に判定してkilledにする', async () => {
  await installedFixtureWithModules(
    {
      ...childFiles,
      '.gitignore': 'node_modules\nbuild\n',
      '.rein.json': JSON.stringify({
        ...mutatorConfig,
        prepare: [process.execPath, 'scripts/prepare.ts'],
      }),
      'scripts/prepare.ts':
        "import { mkdirSync, writeFileSync } from 'node:fs';\nmkdirSync('build', { recursive: true });\nwriteFileSync('build/run.ts', \"import '../src/cli.ts';\\n\");\n",
      'test/cli.test.ts': childFiles['test/cli.test.ts'].replace("'src/cli.ts'", "'build/run.ts'"),
    },
    async (f) => {
      const { caught } = childKeys(f);
      const killed = expectSuccess(keyReport(f, 'src/rules.ts', caught));
      expect(killed.report).toMatchObject({ key: caught, verdict: 'killed', childProcess: true });
    },
  );
}, 600000);

const textProbe = `${header}import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
test('text', () => {
  const committed = spawnSync('git', ['show', 'HEAD:src/rules.ts'], { encoding: 'utf8' }).stdout;
  expect(readFileSync('src/rules.ts', 'utf8')).toBe(committed);
});
`;

for (const [name, source] of [
  ['改行で終わる', childRules],
  ['改行で終わらない', childRules.trimEnd()],
] as const) {
  test(`対象のファイルの全文をcommitした写しと比べるテストだけが落ちる壊し方は、対象が${name}ときも、killedにせずunobservedを付けて非ゼロで終わる`, async () => {
    await installedFixtureWithModules(
      { ...childFiles, 'src/rules.ts': source, 'test/text.test.ts': textProbe },
      async (f) => {
        const { missed } = childKeys(f);
        const result = expectFailure(keyReport(f, 'src/rules.ts', missed));
        expect(String(result.report.verdict)).toMatch(/^(survived|uncovered)$/);
        expect(String(result.report.unobserved)).toContain('test/text.test.ts');
        expect(result.stderr).toContain(
          '既存のテストがこの壊し方を拾っているかを判定できませんでした',
        );
        expect(result.stderr).not.toContain('テストは、この壊し方を拾いません');
        expect(readFileSync(join(f.repo, 'src/rules.ts'), 'utf8')).toBe(source);
      },
    );
  }, 600000);
}

test('Gitが無視するファイルを読むテストがあると、子プロセスが拾う壊し方にもunobservedを付け、理由にそのテストファイルを書き、基準の秒数を覚えない', async () => {
  await installedFixtureWithModules(
    {
      ...childFiles,
      '.gitignore': 'node_modules\nlocal.txt\n',
      'local.txt': 'local\n',
      'test/local.test.ts': `${header}import { readFileSync } from 'node:fs';\ntest('local', () => expect(readFileSync('local.txt', 'utf8')).toBe('local\\n'));\n`,
    },
    async (f) => {
      const { caught } = childKeys(f);
      const result = expectFailure(keyReport(f, 'src/rules.ts', caught));
      expect(String(result.report.verdict)).toMatch(/^(survived|uncovered)$/);
      expect(String(result.report.unobserved)).toContain('test/local.test.ts');
      expect(existsSync(baselineFile(f))).toBe(false);
      expect(copiesLeft(f)).toEqual([]);
    },
  );
}, 600000);

test('壊したコードの子が終わらず、テストが子を同期で待つと、--keyは時間の上限でテストのプロセスと子を止め、unobservedを付けて終わる', async () => {
  await installedFixtureWithModules(
    {
      ...mutatorFiles,
      'src/countdown.ts':
        'export function countdown(n: number) {\n  while (n > 0) {\n    n--;\n  }\n  return n;\n}\n',
      'src/cli.ts': `import { appendFileSync, writeFileSync } from 'node:fs';
import { countdown } from './countdown.ts';
appendFileSync(process.env.PID_LOG ?? '/dev/null', \`\${process.pid}\\n\`);
writeFileSync(process.argv[2] ?? '', String(countdown(3)));
`,
      'test/cli.test.ts': `${header}import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
test('cli', () => {
  appendFileSync(process.env.PID_LOG ?? '/dev/null', \`\${process.pid}\\n\`);
  const done = join(tmpdir(), \`done-\${process.pid}\`);
  Bun.spawn([process.execPath, 'src/cli.ts', done]);
  let written = '';
  while (written === '') {
    // 子が書くまで、イベントループに戻らずに待つ。ファイルができてから中身が入るまでの間は、空として読める
    written = existsSync(done) ? readFileSync(done, 'utf8') : '';
  }
  expect(written).toBe('0');
});
`,
    },
    async (f) => {
      const pidLog = join(f.signalsOutsideRepo, 'pids.log');
      const list = expectSuccess(mutation(f, ['src/countdown.ts']));
      const items = [...listed(list.report, 'survived'), ...listed(list.report, 'uncovered')];
      const loop = keyOf(items, 'n--', 'n++');
      await rm(pidLog, { force: true });
      const result = expectFailure(keyReport(f, 'src/countdown.ts', loop, { PID_LOG: pidLog }));
      expect(String(result.report.unobserved)).toContain('時間の上限');
      const pids = readFileSync(pidLog, 'utf8').split('\n').filter(Boolean).map(Number);
      expect(pids.length).toBeGreaterThanOrEqual(4);
      await waitFor(
        () => pids.every((pid) => !alive(pid)),
        () => `時間の上限の後も動いているプロセス: ${pids.filter(alive).join(', ')}`,
      );
      expect(copiesLeft(f)).toEqual([]);
    },
  );
}, 600000);

test('基準の実行は、同じHEADとprepareとテストのコマンドなら覚えた秒数を使い、HEADが変わるか、--with-assuranceを付けるか、覚えたファイルをJSONとして読めなければ走らせ直す', async () => {
  const countProbe = `${header}import { appendFileSync, readFileSync } from 'node:fs';
test('count', () => {
  if (process.cwd().includes('rein-mutation-')) {
    const unchanged = readFileSync('src/rules.ts', 'utf8') === ${JSON.stringify(childRules)};
    appendFileSync(process.env.COUNT_LOG ?? '/dev/null', unchanged ? 'baseline\\n' : 'other\\n');
  }
});
`;
  await installedFixtureWithModules(
    {
      ...childFiles,
      '.rein.json': JSON.stringify({ ...mutatorConfig, assurance: ['test/assurance.test.ts'] }),
      'test/assurance.test.ts': `${header}test('assured', () => expect(1).toBe(1));\n`,
      'test/count.test.ts': countProbe,
    },
    async (f) => {
      const log = join(f.signalsOutsideRepo, 'count.log');
      const env = { COUNT_LOG: log };
      const baselines = () =>
        existsSync(log)
          ? readFileSync(log, 'utf8')
              .split('\n')
              .filter((line) => line === 'baseline').length
          : 0;
      const { missed } = childKeys(f);
      const judge = (extra: string[] = []) =>
        expectFailure(keyReport(f, 'src/rules.ts', missed, env, extra));

      judge();
      expect(baselines()).toBe(1);
      judge();
      expect(baselines()).toBe(1);
      await writeFile(join(f.repo, 'src/extra.txt'), 'extra\n');
      commitFixture(f.repo, 'extra');
      judge();
      expect(baselines()).toBe(2);
      judge(['--with-assurance']);
      expect(baselines()).toBe(3);
      judge(['--with-assurance']);
      expect(baselines()).toBe(3);
      await writeFile(baselineFile(f), '{');
      judge(['--with-assurance']);
      expect(baselines()).toBe(4);
    },
  );
}, 600000);

test('判定のテストの実行中にSIGTERMを送ると、テストのプロセスを止め、対象のファイルを変えず、写しを消して非ゼロで終わる', async () => {
  const beatProbe = `${header}import { appendFileSync, readFileSync } from 'node:fs';
test('beat', async () => {
  const mutated = readFileSync('src/rules.ts', 'utf8') !== ${JSON.stringify(childRules)};
  for (let count = 0; mutated && count < 200; count++) {
    appendFileSync(process.env.BEAT_LOG ?? '/dev/null', 'x');
    await Bun.sleep(100);
  }
}, 30000);
`;
  await installedFixtureWithModules(
    { ...childFiles, 'test/beat.test.ts': beatProbe },
    async (f) => {
      const { missed } = childKeys(f);
      const beat = join(f.signalsOutsideRepo, 'beat.log');
      const child = spawn(
        process.execPath,
        ['--no-env-file', 'scripts/rein/runtime.mjs', 'mutation', 'src/rules.ts', '--key', missed],
        { cwd: f.repo, env: { ...baseEnv(f), BEAT_LOG: beat }, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stdout = '';
      child.stdout.on('data', (chunk) => (stdout += String(chunk)));
      let stderr = '';
      child.stderr.on('data', (chunk) => (stderr += String(chunk)));
      const closed = new Promise<number | null>((done) =>
        child.once('close', (code) => done(code)),
      );
      try {
        for (let waited = 0; !existsSync(beat) && waited < 120000; waited += 100) {
          await Bun.sleep(100);
        }
        expect(existsSync(beat), stderr).toBe(true);
        expect(copiesLeft(f).length).toBeGreaterThan(0);
        child.kill('SIGTERM');
        expect(await closed).not.toBe(0);
        expect(stdout).toBe('');
        await Bun.sleep(1500);
        const settled = statSync(beat).size;
        await Bun.sleep(1500);
        expect(statSync(beat).size).toBe(settled);
        expect(readFileSync(join(f.repo, 'src/rules.ts'), 'utf8')).toBe(childRules);
        expect(copiesLeft(f)).toEqual([]);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await closed;
        }
      }
    },
  );
}, 600000);
