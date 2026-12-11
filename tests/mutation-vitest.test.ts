import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  writeConfig,
  config,
  files,
  fixture,
  installed,
  installedFixtureWithModules,
  linkModules,
} from './support/rein-batch.ts';
import type { Fixture } from './support/rein-batch.ts';
import { isRecord } from './support/json.ts';
import {
  baselineFailureGuide,
  keyOf,
  leavingTest,
  leftLocations,
  leftLog,
  listed,
  narrowingItem,
  parseReport,
  prepareCount,
  temporaryEntries,
  withoutKeys,
} from './support/mutator.ts';
import { alive, waitFor } from './support/rein-cancellation.ts';
import { baseEnv, commitFixture, git } from './support/runner-affected.ts';
import { vitestConfig, vitestHeader } from './support/vitest.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { useGeneratedSkill } from './support/rein-skill.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();
useGeneratedSkill();

const rulesSource = `export function label(value: unknown): string {
  if (typeof value !== 'string') {
    return 'none';
  }
  return value.toUpperCase();
}

export function isAdult(age: number) {
  return age >= 18;
}

export function sum(a: number, b: number) {
  return a + b;
}
`;

const importsAndFails = `${vitestHeader}import { isAdult } from '../src/rules.ts';
test('must-not-run', () => expect(isAdult(1)).toBe('never'));
`;

const repoConfig = {
  ...vitestConfig(config),
  testArgs: [],
  assurance: ['test/assurance.test.ts'],
  prepare: [process.execPath, 'scripts/prepare.ts'],
};

const excludingConfig = `import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { exclude: ['other/**', '**/node_modules/**'] } });
`;

const vitestFiles = {
  ...files,
  '.gitignore': 'node_modules\n',
  '.rein.json': JSON.stringify(repoConfig),
  'vitest.config.ts': excludingConfig,
  'scripts/prepare.ts':
    "import { appendFileSync } from 'node:fs';\nappendFileSync(process.env.PREPARE_LOG ?? '/dev/null', 'prepared\\n');\n",
  'src/rules.ts': rulesSource,
  'test/a.test.ts': `${vitestHeader}test('a', () => expect(1).toBe(1));\n`,
  'test/b.test.ts': `${vitestHeader}test('b', () => expect(1).toBe(1));\n`,
  'test/rules.test.ts': `${vitestHeader}import { isAdult, label } from '../src/rules.ts';
test('upper', () => expect(label('ab')).toBe('AB'));
test('adult', () => expect(isAdult(30)).toBe(true));
`,
  'test/assurance.test.ts': importsAndFails,
  'other/excluded.test.ts': importsAndFails,
};

function mutation(f: Fixture, args: string[], env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync('node', ['scripts/rein/runtime.mjs', 'mutation', ...args], {
    cwd: f.repo,
    encoding: 'utf8',
    timeout: 120000,
    env: { ...baseEnv(f), PREPARE_LOG: join(f.signalsOutsideRepo, 'prepare.log'), ...env },
  });
  expect(result.error).toBeUndefined();
  return {
    code: result.status,
    output: result.stdout + result.stderr,
    stdout: result.stdout,
    stderr: result.stderr,
    report: parseReport(result.stdout),
  };
}

const sumItem = {
  path: 'src/rules.ts',
  line: 13,
  rule: 'ArithmeticOperator',
  original: 'a + b',
  replacement: 'a - b',
};

test('Vitestの導入先で、nodeで起こしたmutationは、assuranceと設定のexcludeだけで外したテストを走らせずに壊し方を判定し、Bunの導入先と同じ形のJSONと--keyの結果を書く', async () => {
  await installedFixtureWithModules(vitestFiles, async (f) => {
    const result = expectSuccess(mutation(f, ['src/rules.ts']));
    expect(prepareCount(f)).toBe(1);
    expect(listed(result.report, 'errors')).toEqual([]);
    expect(withoutKeys(listed(result.report, 'survived'))).toContainEqual(narrowingItem);
    const uncovered = listed(result.report, 'uncovered');
    expect(withoutKeys(uncovered)).toContainEqual(sumItem);
    expect(result.stderr).not.toContain('must-not-run');
    const sumKey = keyOf(uncovered, sumItem.original, sumItem.replacement);

    const notCaught = expectFailure(mutation(f, ['src/rules.ts', '--key', sumKey]));
    assert(isRecord(notCaught.report));
    expect([notCaught.report.key, notCaught.report.verdict]).toEqual([sumKey, 'uncovered']);

    await writeFile(
      join(f.repo, 'test/sum.test.ts'),
      `${vitestHeader}import { sum } from '../src/rules.ts';\ntest('sum', () => expect(sum(2, 1)).toBe(3));\n`,
    );
    const caught = expectSuccess(mutation(f, ['src/rules.ts', '--key', sumKey]));
    expect(caught.report).toEqual({ key: sumKey, ...sumItem, verdict: 'killed' });
    expect(git(f.repo, 'status', '--porcelain')).toBe('?? test/sum.test.ts');
  });
}, 300000);

test('Vitestの導入先で、一覧の実行で導入先のテストが一時ディレクトリに作ったものは、rein-tmp-のディレクトリの中に作られ、終わると渡したTMPDIRの直下に残らない', async () => {
  await installedFixtureWithModules(
    {
      ...vitestFiles,
      'test/left.test.ts': leavingTest(
        vitestHeader,
        "import { isAdult } from '../src/rules.ts';",
        'expect(isAdult(30)).toBe(true)',
      ),
    },
    async (f) => {
      expectSuccess(mutation(f, ['src/rules.ts'], { LEFT_LOG: leftLog(f) }));
      expect(temporaryEntries(f, ['left-', 'rein-tmp-'])).toEqual([]);
      expect(leftLocations(f)).toEqual(new Set(['rein-tmp-/left-']));
    },
  );
}, 300000);

const assuranceFiles = {
  ...vitestFiles,
  '.rein.json': JSON.stringify({
    ...repoConfig,
    assurance: ['test/assurance.test.ts', 'test/excluded.test.ts'],
  }),
  'vitest.config.ts': `import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { exclude: ['test/excluded.test.ts', '**/node_modules/**'] } });
`,
  'test/assurance.test.ts': `${vitestHeader}import { sum } from '../src/rules.ts';
test('sum', () => expect(sum(2, 1)).toBe(3));
`,
  'test/excluded.test.ts': importsAndFails,
};

test('Vitestの導入先で、--with-assuranceを渡すと、assuranceのテストだけが拾う壊し方を一覧でも--keyでもassuranceのテストで判定し、設定のexcludeに当たるassuranceは走らせない', async () => {
  await installedFixtureWithModules(assuranceFiles, async (f) => {
    const qualityOnly = expectSuccess(mutation(f, ['src/rules.ts']));
    const uncovered = listed(qualityOnly.report, 'uncovered');
    expect(withoutKeys(uncovered)).toContainEqual(sumItem);
    const sumKey = keyOf(uncovered, sumItem.original, sumItem.replacement);

    const withAssurance = expectSuccess(mutation(f, ['src/rules.ts', '--with-assurance']));
    expect(withAssurance.stderr).not.toContain('must-not-run');
    const listedKeys = (['survived', 'uncovered', 'timedOut', 'errors'] as const).flatMap((name) =>
      listed(withAssurance.report, name).map(({ key }) => key),
    );
    expect(listedKeys).not.toContain(sumKey);
    expect(withoutKeys(listed(withAssurance.report, 'survived'))).toContainEqual(narrowingItem);

    const caught = expectSuccess(
      mutation(f, ['src/rules.ts', '--key', sumKey, '--with-assurance']),
    );
    expect(caught.report).toEqual({ key: sumKey, ...sumItem, verdict: 'killed' });
  });
}, 300000);

test('Vitestの導入先で、tsconfig.jsonがあれば型検査に通らない壊し方を一覧から外し、--keyではerrorと型検査に通らないことを書く', async () => {
  await installedFixtureWithModules(
    {
      ...vitestFiles,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { strict: true, noEmit: true, allowImportingTsExtensions: true },
        include: ['src'],
      }),
    },
    async (f) => {
      const result = expectSuccess(mutation(f, ['src/rules.ts']));
      expect(withoutKeys(listed(result.report, 'survived'))).not.toContainEqual(narrowingItem);
      expect(withoutKeys(listed(result.report, 'uncovered'))).toContainEqual(sumItem);
      expect(listed(result.report, 'errors')).toEqual([]);

      await unlink(join(f.repo, 'tsconfig.json'));
      await rm(join(f.repo, '.mutator'), { recursive: true, force: true });
      const untyped = expectSuccess(mutation(f, ['src/rules.ts']));
      const narrowingKey = keyOf(
        listed(untyped.report, 'survived'),
        narrowingItem.original,
        narrowingItem.replacement,
      );

      git(f.repo, 'checkout', 'tsconfig.json');
      await rm(join(f.repo, '.mutator'), { recursive: true, force: true });
      const typeError = expectFailure(mutation(f, ['src/rules.ts', '--key', narrowingKey]));
      expect(typeError.report).toEqual({
        key: narrowingKey,
        ...narrowingItem,
        verdict: 'error',
        reason: '型検査に通りません',
      });
    },
  );
}, 300000);

const modeProbe = `${vitestHeader}import { isAdult } from '../src/rules.ts';
test('mode', () => {
  expect(isAdult(20)).toBe(true);
  expect(process.env.SEEN_MODE).toBe('test');
});
`;

const outerMutatorVariables = {
  MUTATOR_ACTIVE: 'outer-mutant',
  MUTATOR_BUN_MANIFEST: 'outer-manifest.json',
  MUTATOR_BUN_OUT: 'outer-out',
  MUTATOR_HIT_LIMIT: '1',
  MUTATOR_WATCH_PARENT: '1',
};

const outerVariablesProbe = `${vitestHeader}import { isAdult } from '../src/rules.ts';
test('outer-variables-absent', () => {
  expect(isAdult(20)).toBe(true);
  expect(${JSON.stringify(Object.keys(outerMutatorVariables))}.filter((name) => process.env[name] !== undefined)).toEqual([]);
});
`;

const knownNarrowingKey = '27of6fwbp8o';

const survivedNarrowing = { key: knownNarrowingKey, ...narrowingItem, verdict: 'survived' };

test('Vitestの導入先の設定が関数なら、Vitestが渡すenvで呼んだ結果を使い、外側のmutatorが起こしたテストの中から起こしても、外側の壊し方の環境変数をテストのプロセスへ渡さない', async () => {
  await installedFixtureWithModules(
    {
      ...vitestFiles,
      'vitest.config.ts': `import { defineConfig } from 'vitest/config';
export default defineConfig(async (env) => ({
  test: { exclude: ['other/**', '**/node_modules/**'], env: { SEEN_MODE: env.mode } },
}));
`,
      'test/mode.test.ts': modeProbe,
      'test/env.test.ts': outerVariablesProbe,
    },
    async (f) => {
      const result = expectSuccess(mutation(f, ['src/rules.ts'], outerMutatorVariables));
      const survived = listed(result.report, 'survived');
      expect(withoutKeys(survived)).toContainEqual(narrowingItem);
      expect(keyOf(survived, narrowingItem.original, narrowingItem.replacement)).toBe(
        knownNarrowingKey,
      );
      expect(result.stderr).not.toContain('must-not-run');
    },
  );
}, 300000);

test('Vitestの導入先のtestArgsが--config <パス>、--config=<パス>、-c <パス>、-c=<パス>で設定を指せば、最後に指した設定でqualityだけを走らせる', async () => {
  await installedFixtureWithModules(
    {
      ...vitestFiles,
      'vitest.config.ts': "export default { test: { setupFiles: ['./missing-setup.ts'] } };\n",
      'configs/mutation.config.ts': `import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { exclude: ['other/**'], env: { SEEN_MODE: 'test' } } });
`,
      'test/mode.test.ts': modeProbe,
    },
    async (f) => {
      for (const testArgs of [
        ['--config', 'configs/mutation.config.ts', '--pool', 'forks'],
        ['--config=configs/mutation.config.ts'],
        ['--config', 'vitest.config.ts', '-c', 'configs/mutation.config.ts'],
        [`-c=${join(f.repo, 'configs/mutation.config.ts')}`],
      ]) {
        await writeConfig(f, { ...repoConfig, testArgs });
        await rm(join(f.repo, '.mutator'), { recursive: true, force: true });
        const result = mutation(f, ['src/rules.ts', '--key', knownNarrowingKey]);
        expect(result.report, `${testArgs.join(' ')}\n${result.output}`).toEqual(survivedNarrowing);
      }
    },
  );
}, 300000);

test('Vitestの導入先のtestArgsの--configか-cにパスが無ければ、prepareの前に理由を標準エラーに出し、標準出力に何も書かずに非ゼロで終わる', async () => {
  await installedFixtureWithModules(vitestFiles, async (f) => {
    for (const [testArgs, flag] of [
      [['--pool', 'forks', '--config'], '--config'],
      [['--config='], '--config'],
      [['-c', '--pool', 'forks'], '-c'],
      [['-c='], '-c'],
    ] as const) {
      await writeConfig(f, { ...repoConfig, testArgs });
      const result = expectFailure(mutation(f, ['src/rules.ts']));
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain(
        `testArgs の ${flag} に、Vitest の設定ファイルのパスがありません`,
      );
    }
    expect(prepareCount(f)).toBe(0);
  });
}, 120000);

test('Vitestの導入先にVitestの設定ファイルが無ければ、Vitestが既定で集めるテストのうちqualityだけを走らせる', async () => {
  await installedFixtureWithModules(
    Object.fromEntries(Object.entries(vitestFiles).filter(([path]) => path !== 'vitest.config.ts')),
    async (f) => {
      const result = mutation(f, ['src/rules.ts', '--key', knownNarrowingKey]);
      expect(result.report, result.output).toEqual(survivedNarrowing);
      expect(result.stderr).not.toContain('must-not-run');
    },
  );
}, 120000);

for (const [setting, testOptions] of [
  ['projects', "projects: [{ test: { name: 'unit', include: ['test/**/*.test.ts'] } }]"],
  ['includeSource', "exclude: ['other/**'], includeSource: ['src/**/*.ts']"],
] as const) {
  test(`Vitestの導入先の設定がtest.${setting}を持てば、理由を標準エラーに出し、標準出力に何も書かずに非ゼロで終わる`, async () => {
    await installedFixtureWithModules(
      {
        ...vitestFiles,
        'vitest.config.ts': `import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { ${testOptions} } });
`,
      },
      async (f) => {
        const result = expectFailure(mutation(f, ['src/rules.ts']));
        expect(result.stdout).toBe('');
        expect(result.stderr).toContain(
          `test.${setting} を持つ Vitest の設定では、mutation を使えません`,
        );
      },
    );
  }, 120000);
}

test('Vitestの導入先で壊す前のテストが落ちると、落ちたテストの名前を標準エラーに出し、Bunの計測の下での確かめ方と直し方は出さず、標準出力に何も書かずに非ゼロで終わる', async () => {
  await installedFixtureWithModules(
    {
      ...vitestFiles,
      'test/broken.test.ts': `${vitestHeader}import { isAdult } from '../src/rules.ts';\ntest('broken-baseline', () => expect(isAdult(1)).toBe(true));\n`,
    },
    async (f) => {
      const result = expectFailure(mutation(f, ['src/rules.ts']));
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('broken-baseline');
      expect(result.stderr).not.toContain(baselineFailureGuide);
      expect(prepareCount(f)).toBe(1);
    },
  );
}, 120000);

test('Vitestの導入先でqualityが0件なら、mutatorを起こさずに、標準出力に何も書かず非ゼロで終わる', async () => {
  await installedFixtureWithModules(
    {
      ...vitestFiles,
      '.rein.json': JSON.stringify({
        ...repoConfig,
        assurance: ['a', 'b', 'rules', 'assurance'].map((name) => `test/${name}.test.ts`),
      }),
    },
    async (f) => {
      const result = expectFailure(mutation(f, ['src/rules.ts']));
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('候補0件');
      expect(prepareCount(f)).toBe(0);
      expect(existsSync(join(f.repo, '.mutator'))).toBe(false);
    },
  );
}, 120000);

test('Vitestの導入先のpackage.jsonがGitのルートより下にあり、mutatorが親のディレクトリのnode_modulesにあれば最後まで走る', async () => {
  const nested = Object.fromEntries(
    Object.entries(vitestFiles)
      .filter(([path]) => path !== '.gitignore')
      .map(([path, body]) => [`workspace/${path}`, body]),
  );
  await fixture({ ...nested, '.gitignore': 'node_modules\n' }, async (root) => {
    await linkModules(root.repo);
    const f = { ...root, repo: join(root.repo, 'workspace') };
    installed(f);
    const result = expectSuccess(mutation(f, ['src/rules.ts']));
    expect(withoutKeys(listed(result.report, 'survived'))).toContainEqual(narrowingItem);
    expect(prepareCount(f)).toBe(1);
  });
}, 300000);

const ageSource = `export function isAdult(age: number) {
  return age >= 18;
}

export function isChild(age: number) {
  return age < 13;
}
`;

const runCli = `const runCli = (age: string) =>
  JSON.parse(
    spawnSync(process.execPath, ['--experimental-strip-types', 'src/cli.ts', age], { encoding: 'utf8' }).stdout,
  );
`;

const cliTest = `${vitestHeader}import { spawnSync } from 'node:child_process';
${runCli}test('cli', () => expect(runCli('18')[0]).toBe(true));
`;

const childOnlyTest = `${vitestHeader}import { spawnSync } from 'node:child_process';
${runCli}test('child-only', () => expect(runCli('13')[1]).toBe(false));
`;

const ageFiles = {
  ...vitestFiles,
  'src/age.ts': ageSource,
  'src/cli.ts': `import { isAdult, isChild } from './age.ts';
const age = Number(process.argv[2]);
console.log(JSON.stringify([isAdult(age), isChild(age)]));
`,
  'test/cli.test.ts': cliTest,
};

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

function ageKeys(f: Fixture) {
  const list = expectSuccess(mutation(f, ['src/age.ts']));
  const items = [...listed(list.report, 'survived'), ...listed(list.report, 'uncovered')];
  const caught = keyOf(items, 'age >= 18', 'age > 18');
  const missed = keyOf(items, 'age < 13', 'age <= 13');
  expect(items.find((item) => item.key === caught)).toMatchObject({ childProcess: true });
  expect(items.find((item) => item.key === missed)).toMatchObject({ childProcess: true });
  return { caught, missed };
}

test('Vitestの導入先で、子プロセスが拾う壊し方の--keyは、assuranceと設定のexcludeで外したテストを走らせずにrepoの写しで判定してkilledにし、拾わない壊し方と子プロセスの印の無い壊し方はそのままにし、導入先のGitの状態とファイルを変えない', async () => {
  await installedFixtureWithModules(ageFiles, async (f) => {
    const { caught, missed } = ageKeys(f);

    const plain = expectFailure(keyReport(f, 'src/rules.ts', knownNarrowingKey));
    expect(plain.report).toEqual(survivedNarrowing);
    expect(existsSync(baselineFile(f))).toBe(false);

    const before = git(f.repo, 'status', '--porcelain');
    const killed = expectSuccess(keyReport(f, 'src/age.ts', caught));
    expect(killed.report).toMatchObject({ key: caught, verdict: 'killed', childProcess: true });
    expect(killed.report).not.toHaveProperty('unobserved');
    expect(existsSync(baselineFile(f))).toBe(true);

    const kept = expectFailure(keyReport(f, 'src/age.ts', missed));
    expect(kept.report).toMatchObject({ key: missed, childProcess: true });
    expect(String(kept.report.verdict)).toMatch(/^(survived|uncovered)$/);
    expect(kept.report).not.toHaveProperty('unobserved');

    expect(git(f.repo, 'status', '--porcelain')).toBe(before);
    expect(readFileSync(join(f.repo, 'src/age.ts'), 'utf8')).toBe(ageSource);
    expect(copiesLeft(f)).toEqual([]);
  });
}, 600000);

test('Vitestの導入先で、対象のファイルの全文をcommitした写しと比べるテストだけが落ちる壊し方は、killedにせずunobservedを付けて非ゼロで終わる', async () => {
  await installedFixtureWithModules(
    {
      ...ageFiles,
      'test/text.test.ts': `${vitestHeader}import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
test('text', () => {
  const committed = spawnSync('git', ['show', 'HEAD:src/age.ts'], { encoding: 'utf8' }).stdout;
  expect(readFileSync('src/age.ts', 'utf8')).toBe(committed);
});
`,
    },
    async (f) => {
      const { missed } = ageKeys(f);
      const result = expectFailure(keyReport(f, 'src/age.ts', missed));
      expect(String(result.report.verdict)).toMatch(/^(survived|uncovered)$/);
      expect(String(result.report.unobserved)).toContain('test/text.test.ts');
      expect(readFileSync(join(f.repo, 'src/age.ts'), 'utf8')).toBe(ageSource);
    },
  );
}, 600000);

test('Vitestの導入先で、Gitが無視するファイルを読むテストがあると、子プロセスが拾う壊し方にもunobservedを付け、理由にそのテストファイルを書き、基準の秒数を覚えない', async () => {
  await installedFixtureWithModules(
    {
      ...ageFiles,
      '.gitignore': 'node_modules\nlocal.txt\n',
      'local.txt': 'local\n',
      'test/local.test.ts': `${vitestHeader}import { readFileSync } from 'node:fs';\ntest('local', () => expect(readFileSync('local.txt', 'utf8')).toBe('local\\n'));\n`,
    },
    async (f) => {
      const { caught } = ageKeys(f);
      const result = expectFailure(keyReport(f, 'src/age.ts', caught));
      expect(String(result.report.verdict)).toMatch(/^(survived|uncovered)$/);
      expect(String(result.report.unobserved)).toContain('test/local.test.ts');
      expect(existsSync(baselineFile(f))).toBe(false);
      expect(copiesLeft(f)).toEqual([]);
    },
  );
}, 600000);

test('Vitestの導入先で、import した値をモジュールの一番外側で検査するテストが読み込みの時点で落ちるようになる壊し方は、killedにする', async () => {
  await installedFixtureWithModules(
    {
      ...ageFiles,
      'test/cli.test.ts': `${vitestHeader}import { spawnSync } from 'node:child_process';
${runCli}const [adultAtEighteen] = runCli('18');
if (adultAtEighteen !== true) {
  throw new Error('adult-at-load');
}
test('loaded', () => expect(runCli('30')[0]).toBe(true));
`,
    },
    async (f) => {
      const { caught } = ageKeys(f);
      const killed = expectSuccess(keyReport(f, 'src/age.ts', caught));
      expect(killed.report).toMatchObject({ key: caught, verdict: 'killed', childProcess: true });
    },
  );
}, 600000);

test('Vitestの導入先で、--with-assuranceを付けると、assuranceのテストだけが拾う子プロセスの壊し方を写しでkilledにし、付けなければ写しでもassuranceのテストを外して判定を変えない', async () => {
  await installedFixtureWithModules(
    { ...ageFiles, 'test/assurance.test.ts': childOnlyTest },
    async (f) => {
      const { missed } = ageKeys(f);
      const qualityOnly = expectFailure(keyReport(f, 'src/age.ts', missed));
      expect(String(qualityOnly.report.verdict)).toMatch(/^(survived|uncovered)$/);
      expect(qualityOnly.report).not.toHaveProperty('unobserved');

      const withAssurance = expectSuccess(
        keyReport(f, 'src/age.ts', missed, {}, ['--with-assurance']),
      );
      expect(withAssurance.report).toMatchObject({ key: missed, verdict: 'killed' });
    },
  );
}, 600000);

test('Vitestの導入先で、同じHEADで--keyを2回実行すると、assuranceを外す写しのパスが毎回変わっても、基準の実行は1回だけ走る', async () => {
  const countProbe = `${vitestHeader}import { appendFileSync, readFileSync } from 'node:fs';
test('count', () => {
  if (process.cwd().includes('rein-mutation-')) {
    const unchanged = readFileSync('src/age.ts', 'utf8') === ${JSON.stringify(ageSource)};
    appendFileSync(process.env.COUNT_LOG ?? '/dev/null', unchanged ? 'baseline\\n' : 'other\\n');
  }
});
`;
  await installedFixtureWithModules(
    { ...ageFiles, 'test/count.test.ts': countProbe },
    async (f) => {
      const log = join(f.signalsOutsideRepo, 'count.log');
      const baselines = () =>
        existsSync(log)
          ? readFileSync(log, 'utf8')
              .split('\n')
              .filter((line) => line === 'baseline').length
          : 0;
      const { missed } = ageKeys(f);
      for (let round = 0; round < 2; round++) {
        expectFailure(keyReport(f, 'src/age.ts', missed, { COUNT_LOG: log }));
      }
      expect(baselines()).toBe(1);
      await writeFile(join(f.repo, 'src/extra.txt'), 'extra\n');
      commitFixture(f.repo, 'extra');
      expectFailure(keyReport(f, 'src/age.ts', missed, { COUNT_LOG: log }));
      expect(baselines()).toBe(2);
    },
  );
}, 600000);

test('Vitestの導入先で、壊したコードの子が終わらず、テストが子を同期で待つと、--keyは時間の上限でテストのプロセスと子を止め、unobservedを付けて終わる', async () => {
  await installedFixtureWithModules(
    {
      ...vitestFiles,
      'src/countdown.ts':
        'export function countdown(n: number) {\n  while (n > 0) {\n    n--;\n  }\n  return n;\n}\n',
      'src/cli.ts': `import { appendFileSync, writeFileSync } from 'node:fs';
import { countdown } from './countdown.ts';
appendFileSync(process.env.PID_LOG ?? '/dev/null', \`\${process.pid}\\n\`);
writeFileSync(process.argv[2] ?? '', String(countdown(3)));
`,
      'test/cli.test.ts': `${vitestHeader}import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
test('cli', () => {
  appendFileSync(process.env.PID_LOG ?? '/dev/null', \`\${process.pid}\\n\`);
  const done = join(tmpdir(), \`done-\${process.pid}\`);
  spawn(process.execPath, ['--experimental-strip-types', 'src/cli.ts', done]);
  let written = '';
  while (written === '') {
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
