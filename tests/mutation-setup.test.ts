import { beforeAll, expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { improveLintPath } from '../src/installed.ts';
import {
  applyFeedback,
  cliConfig,
  cliFiles,
  fakePackageManager,
  runSetup as run,
  setup,
  snapshot,
} from './support/rein-batch.ts';
import type { Fixture } from './support/rein-batch.ts';
import { mutatorVersion, useGeneratedSkill } from './support/rein-skill.ts';
import { isRecord } from './support/json.ts';
import { commitFixture, fixture } from './support/runner-affected.ts';
import { vitestConfig } from './support/vitest.ts';
import { expectSuccess } from './support/command-exit.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();
useGeneratedSkill();

function npmRepo(config: Record<string, unknown>, dependencies: Record<string, unknown> = {}) {
  return {
    ...cliFiles,
    'package.json': JSON.stringify({
      private: true,
      type: 'module',
      packageManager: 'npm@11.0.0',
      scripts: { check: 'bun test test' },
      ...dependencies,
    }),
    '.rein.json': JSON.stringify(config),
  };
}

async function packageJson(f: Fixture) {
  const pkg: unknown = JSON.parse(await readFile(join(f.repo, 'package.json'), 'utf8'));
  assert(isRecord(pkg) && isRecord(pkg.scripts));
  return { scripts: pkg.scripts, devDependencies: pkg.devDependencies };
}

const improveTestsPath = 'scripts/rein/improve-tests.md';
let generatedProcedure: string;
let generatedPreload: string;
let generatedLintProcedure: string;
beforeAll(async () => {
  generatedLintProcedure = await readFile(join(setup, '../../references/improve-lint.md'), 'utf8');
  generatedProcedure = await readFile(join(setup, '../../references/improve-tests.md'), 'utf8');
  generatedPreload = await readFile(join(setup, '../mutation-preload.ts'), 'utf8');
});

async function placedProcedure(f: Fixture) {
  return readFile(join(f.repo, improveTestsPath), 'utf8');
}

const preloadPath = 'scripts/rein/mutation-preload.ts';
async function placedPreload(f: Fixture) {
  return readFile(join(f.repo, preloadPath), 'utf8');
}

async function applyWithFakeNpm(f: Fixture) {
  const { log, env } = await fakePackageManager(f, 'npm');
  const result = applyFeedback(f, 'npm run check:affected', (target, args) =>
    run(target, args, env),
  );
  return { result, log };
}

const npmInstall = ['install', '--save-dev', '--save-exact', `@mizchi/mutator@${mutatorVersion}`];
const bunMutation = 'bun --no-env-file scripts/rein/runtime.mjs mutation';
const vitestMutation = 'node scripts/rein/runtime.mjs mutation';

test('mutationを省略したBunテストのrepoでは、applyが@mizchi/mutatorをreinのpackage.jsonと同じ固定版で入れ、check:affectedと同じ実行系でmutationを接続し、preloadと改善の手順を生成した写しのまま置く', async () => {
  await fixture(npmRepo(cliConfig), async (f) => {
    const { result, log } = await applyWithFakeNpm(f);
    expect(result.code, result.output).toBe(0);
    expect(JSON.parse(await readFile(log, 'utf8'))).toEqual(npmInstall);
    const pkg = await packageJson(f);
    expect(pkg.devDependencies).toEqual({ '@mizchi/mutator': mutatorVersion });
    expect(pkg.scripts.mutation).toBe(bunMutation);
    expect(result.output).toContain(`"mutation":${JSON.stringify(bunMutation)}`);
    expect(await placedProcedure(f)).toBe(generatedProcedure);
    expect(await placedPreload(f)).toBe(generatedPreload);
  });
});

test('mutationを省略したVitestのrepoでは、applyが@mizchi/mutatorを同じ固定版で入れ、nodeでmutationを接続し、改善の手順を置き、preloadを置かない', async () => {
  await fixture(npmRepo(vitestConfig(cliConfig)), async (f) => {
    const { result, log } = await applyWithFakeNpm(f);
    expect(result.code, result.output).toBe(0);
    expect(JSON.parse(await readFile(log, 'utf8'))).toEqual(npmInstall);
    const pkg = await packageJson(f);
    expect(pkg.devDependencies).toEqual({ '@mizchi/mutator': mutatorVersion });
    expect(pkg.scripts.mutation).toBe(vitestMutation);
    expect(pkg.scripts['check:affected']).toBe('node scripts/rein/runtime.mjs affected');
    expect(await placedProcedure(f)).toBe(generatedProcedure);
    expect(existsSync(join(f.repo, preloadPath))).toBe(false);
  });
});

test('Vitestのrepoでmutationをtrueと明示すると、applyはmutationを接続し、apply --updateは改善の手順を置き直し、preloadを置かない', async () => {
  await fixture(npmRepo({ ...vitestConfig(cliConfig), mutation: true }), async (f) => {
    const { result } = await applyWithFakeNpm(f);
    expect(result.code, result.output).toBe(0);
    expect((await packageJson(f)).scripts.mutation).toBe(vitestMutation);
    commitFixture(f.repo, 'applied');
    await unlink(join(f.repo, improveTestsPath));
    commitFixture(f.repo, 'procedure removed');
    expectSuccess(run(f, [setup, 'apply', '--update', '--repo', f.repo]));
    expect(await placedProcedure(f)).toBe(generatedProcedure);
    expect(existsSync(join(f.repo, preloadPath))).toBe(false);
  });
});

for (const field of ['devDependencies', 'dependencies']) {
  test(`@mizchi/mutatorが${field}に同じ版で入っていれば、applyはpackage managerを起動せずにmutationを接続する`, async () => {
    await fixture(
      npmRepo(cliConfig, { [field]: { '@mizchi/mutator': mutatorVersion } }),
      async (f) => {
        const { result, log } = await applyWithFakeNpm(f);
        expect(result.code, result.output).toBe(0);
        expect(existsSync(log)).toBe(false);
        expect((await packageJson(f)).scripts.mutation).toBe(bunMutation);
      },
    );
  });
}

const runnerConfigs = [
  ['Bunテスト', cliConfig],
  ['Vitest', vitestConfig(cliConfig)],
] as const;

function expectRefusedApply(files: Record<string, string>, diagnostic: string) {
  return fixture(files, async (f) => {
    const before = await snapshot(f.repo);
    const { result, log } = await applyWithFakeNpm(f);
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain(diagnostic);
    expect(existsSync(log)).toBe(false);
    expect(await snapshot(f.repo)).toEqual(before);
  });
}

for (const [installed, [runner, runnerConfig]] of [
  [`^${mutatorVersion}`, runnerConfigs[0]],
  ['0.1.0', runnerConfigs[0]],
  ['0.1.0', runnerConfigs[1]],
] as const) {
  test(`${runner}のrepoで@mizchi/mutatorが${installed}で入っていれば、applyはどのファイルも変えずに止まり、版をそろえるかmutationをfalseにするよう示す`, async () => {
    await expectRefusedApply(
      npmRepo(runnerConfig, { devDependencies: { '@mizchi/mutator': installed } }),
      `setup-rein未完了: 既存のバージョンを置換しません: @mizchi/mutator=${installed}。${mutatorVersion}にそろえるか、.rein.jsonのmutationをfalseにしてください`,
    );
  });
}

const placedLine = '補助ファイルを配置しました';
const checkLine =
  '導入したブランチでcheck:affectedとcheck:feedbackを実行し、check:affectedが全qualityで成功してassuranceを実行しないこと、check:feedbackが全段通ることを確かめてください';
const mutationLine =
  'mutationを接続しました。qualityが読むソースを1つ選び、mutation <そのパス>を実行して、一覧のJSONを読めることを確かめてください';
const handoverLine = '静的検査・通常check・CIの接続は導入担当が完了してください';

const completionLineSet = new Set([placedLine, checkLine, mutationLine, handoverLine]);

function completionLines(output: string) {
  return output.split('\n').filter((line) => completionLineSet.has(line));
}

for (const [runner, runnerConfig] of runnerConfigs) {
  for (const [label, mutation, expected] of [
    ['省略した', undefined, [placedLine, checkLine, mutationLine, handoverLine]],
    ['falseにした', false, [placedLine, checkLine, handoverLine]],
  ] as const) {
    test(`${runner}のrepoでmutationを${label}とき、成功したapplyは${expected.length}つの完了の文をこの順で表示する`, async () => {
      await fixture(npmRepo({ ...runnerConfig, mutation }), async (f) => {
        const { result } = await applyWithFakeNpm(f);
        expect(result.code, result.output).toBe(0);
        expect(completionLines(result.output)).toEqual([...expected]);
      });
    });
  }
}

for (const [runner, runnerConfig] of runnerConfigs) {
  test(`${runner}のrepoでmutationがfalseなら、applyは@mizchi/mutatorを入れず、mutationを接続せず、改善の手順とpreloadを置かない`, async () => {
    await fixture(npmRepo({ ...runnerConfig, mutation: false }), async (f) => {
      const { result, log } = await applyWithFakeNpm(f);
      expect(result.code, result.output).toBe(0);
      expect(existsSync(log)).toBe(false);
      const pkg = await packageJson(f);
      expect(pkg.devDependencies).toBeUndefined();
      expect(pkg.scripts).not.toHaveProperty('mutation');
      expect(pkg.scripts).toHaveProperty('check:affected');
      expect(existsSync(join(f.repo, improveTestsPath))).toBe(false);
      expect(existsSync(join(f.repo, preloadPath))).toBe(false);
    });
  });
}

test('mutationを接続するrepoで、applyがlintの手順を置き、改善の手順とpreloadとlintの手順を消した後のapply --updateが3つを生成した写しのまま置く', async () => {
  await fixture(cliFiles, async (f) => {
    expectSuccess(applyFeedback(f, 'bun run check:affected', run));
    expect(await readFile(join(f.repo, improveLintPath), 'utf8')).toBe(generatedLintProcedure);
    await unlink(join(f.repo, improveTestsPath));
    await unlink(join(f.repo, preloadPath));
    await unlink(join(f.repo, improveLintPath));
    commitFixture(f.repo, 'installed before the procedure');
    const updated = expectSuccess(run(f, [setup, 'apply', '--update', '--repo', f.repo]));
    expect(updated.output).toContain(`配置: ${improveTestsPath}`);
    expect(updated.output).toContain(`配置: ${preloadPath}`);
    expect(updated.output).toContain(`配置: ${improveLintPath}`);
    expect(await placedProcedure(f)).toBe(generatedProcedure);
    expect(await placedPreload(f)).toBe(generatedPreload);
    expect(await readFile(join(f.repo, improveLintPath), 'utf8')).toBe(generatedLintProcedure);
  });
});

test('@mizchi/mutatorがdevDependenciesに同じ版、dependenciesに違う版で入っていれば、applyはどのファイルも変えずに止まる', async () => {
  await expectRefusedApply(
    npmRepo(cliConfig, {
      devDependencies: { '@mizchi/mutator': mutatorVersion },
      dependencies: { '@mizchi/mutator': '^0.150.0' },
    }),
    '既存のバージョンを置換しません: @mizchi/mutator=^0.150.0。',
  );
});

const bunfigWithPreload = '[install]\nexact = true\n\n[test]\npreload = ["./setup.ts"]\n';

test('Bunのrepoでmutationを接続するとき、bunfig.tomlが[install]のほかの設定を持てば、applyはどのファイルも変えずに止まり、preloadを移すかmutationをfalseにするよう示す', async () => {
  await expectRefusedApply(
    { ...npmRepo(cliConfig), 'bunfig.toml': bunfigWithPreload },
    'bunfig.tomlが[install]のほかの設定を持つため、mutationを接続できません。mutationは[install]だけのbunfig.tomlで動きます。テストが頼るpreloadは、bunfig.tomlの[test]から.rein.jsonのbunArgsへ、--preload=./<根からの相対パス>の形で移してください。移せなければ、.rein.jsonのmutationをfalseにしてください',
  );
});

const bunfigInstallOnly = '[install]\nexact = true\n';

for (const [name, config, bunfig] of [
  ['Bunのrepoでmutationがfalse', { ...cliConfig, mutation: false }, bunfigWithPreload],
  ['Vitestのrepo', vitestConfig(cliConfig), bunfigWithPreload],
  ['Bunのrepoでbunfig.tomlが[install]だけ', cliConfig, bunfigInstallOnly],
] as const) {
  test(`${name}なら、applyはbunfig.tomlの設定で止まらない`, async () => {
    await fixture({ ...npmRepo(config), 'bunfig.toml': bunfig }, async (f) => {
      const { result } = await applyWithFakeNpm(f);

      expect(result.code, result.output).toBe(0);
    });
  });
}

test('既存のscriptと衝突して止まるapplyは、@mizchi/mutatorを入れず、どのファイルも変えない', async () => {
  await expectRefusedApply(
    npmRepo(cliConfig, { scripts: { check: 'bun test test', 'check:affected': 'echo existing' } }),
    '既存コマンドと衝突しています: check:affected',
  );
});

test('生成するコマンドを含まないmutation scriptがあれば、applyは止まり、mutationをfalseにすれば接続しないと示す', async () => {
  await expectRefusedApply(
    npmRepo(cliConfig, { scripts: { check: 'bun test test', mutation: 'stryker run' } }),
    '既存コマンドと衝突しています: mutation。.rein.jsonのmutationをfalseにすると、mutationを接続しません',
  );
});

test('pnpmのworkspaceのrootでは、applyはworkspaceのrootへの追加を指定して@mizchi/mutatorを入れる', async () => {
  await fixture(
    {
      ...npmRepo(cliConfig),
      'package.json': JSON.stringify({
        private: true,
        type: 'module',
        packageManager: 'pnpm@10.0.0',
        scripts: { check: 'bun test test' },
      }),
      'pnpm-workspace.yaml': 'packages: []\n',
    },
    async (f) => {
      const { log, env } = await fakePackageManager(f, 'pnpm');
      const result = applyFeedback(f, 'pnpm run check:affected', (target, args) =>
        run(target, args, env),
      );
      expect(result.code, result.output).toBe(0);
      expect(JSON.parse(await readFile(log, 'utf8'))).toEqual([
        'add',
        '--save-dev',
        '--save-exact',
        '--workspace-root',
        `@mizchi/mutator@${mutatorVersion}`,
      ]);
    },
  );
});

test('mutationを接続していない導入済みのrepoで、applyを同じ引数で再実行すると、@mizchi/mutatorを入れてmutationを接続する', async () => {
  await fixture(npmRepo({ ...cliConfig, mutation: false }), async (f) => {
    const { log, env } = await fakePackageManager(f, 'npm');
    const apply = () =>
      applyFeedback(f, 'npm run check:affected', (target, args) => run(target, args, env));
    expectSuccess(apply());
    await writeFile(join(f.repo, '.rein.json'), JSON.stringify(cliConfig));
    expectSuccess(apply());
    expect(JSON.parse(await readFile(log, 'utf8'))).toEqual(npmInstall);
    expect((await packageJson(f)).scripts.mutation).toBe(bunMutation);
  });
});

const unpatchedSession = `function killGroup(child) {
    console.log(\`stopped \${child}\`);
}
export function createBunSession(name) {
    let startupMs = 0;
    const children = new Set();
    children.add(name);
    return {
        async close() {
            for (const child of children)
                killGroup(child);
        },
    };
}
`;

async function loadSessionWithPreload(session: string, scenario: string) {
  const directory = await mkdtemp(join(tmpdir(), 'mutator-bun-session-'));
  try {
    const dist = join(directory, 'node_modules/@mizchi/mutator-bun/dist');
    await mkdir(dist, { recursive: true });
    await writeFile(join(dist, 'session.js'), session);
    await writeFile(
      join(directory, 'main.mjs'),
      `import { createBunSession } from './node_modules/@mizchi/mutator-bun/dist/session.js';
${scenario}
process.exit(0);
`,
    );
    const result = spawnSync(
      process.execPath,
      ['--no-env-file', `--preload=${join(setup, '../mutation-preload.ts')}`, 'main.mjs'],
      {
        cwd: directory,
        encoding: 'utf8',
        env: {
          ...process.env,
          REIN_MUTATION_BUN_OPTIONS: 'null',
          MUTATOR_BUN_MANIFEST: undefined,
        },
      },
    );
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('mutationのpreloadは、mutatorの本体が終わるとき、@mizchi/mutator-bunの実行の部品が保持するテストを止め、closeで止めた部品は二度止めない', async () => {
  const exited = await loadSessionWithPreload(
    unpatchedSession,
    `for (let worker = 1; worker <= 12; worker++) createBunSession(\`w\${worker}\`);`,
  );
  expect(exited.code, exited.stderr).toBe(0);
  expect(exited.stdout.trim().split('\n').toSorted()).toEqual(
    Array.from({ length: 12 }, (_, index) => `stopped w${index + 1}`).toSorted(),
  );
  expect(exited.stderr).not.toContain('書き換えられませんでした');

  const closed = await loadSessionWithPreload(
    unpatchedSession,
    "await createBunSession('w1').close();",
  );
  expect(closed.code, closed.stderr).toBe(0);
  expect(closed.stdout).toBe('stopped w1\n');
});

test('mutationのpreloadは、@mizchi/mutator-bunの取消の処理の形が違えば、書き換えずに読み込み、書き換えられなかったことを示す', async () => {
  const result = await loadSessionWithPreload(
    unpatchedSession
      .replace('const children = new Set();', 'const workers = new Set();')
      .replaceAll('children', 'workers'),
    "createBunSession('w1');",
  );
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain(
    '@mizchi/mutator-bunの取消の処理を書き換えられませんでした。mutatorの版で取消の処理が変わっています。psを実行できない環境では、取消の後にテストのプロセスが残ることがあります',
  );
});
