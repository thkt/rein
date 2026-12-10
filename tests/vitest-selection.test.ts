import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { appendFile, mkdir, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { mutatorVersion, skillSetup as setup, useGeneratedSkill } from './support/rein-skill.ts';
import { baseEnv, commitFixture, fixture, git } from './support/runner-affected.ts';
import type { Fixture } from './support/runner-affected.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import assert from 'node:assert/strict';
import { isRecord } from './support/json.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();
useGeneratedSkill();

const pinnedRealVitestModulesForDependencyGraph = resolve(import.meta.dir, '../node_modules');

function quality(name: string, imports = '') {
  return `import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
${imports}
test('${name}', () => {
  writeFileSync(join(process.env.RAN_DIR, '${name}'), '');
  expect(1).toBe(1);
});
`;
}

const sharedImport = "import '../src/shared.ts';";

const dependencies = [
  { inputs: ['src/shared.ts'], tests: ['test/explicit.test.ts'] },
  { inputs: ['data/mapped.json'], tests: ['test/data.test.ts'] },
];

const config = {
  runner: 'vitest',
  base: 'main',
  collect: [process.execPath, 'scripts/collect.ts'],
  testGlobs: ['test/*.test.ts'],
  assurance: ['test/assurance.test.ts'],
  prepare: [],
  testArgs: [],
  globalChanges: [],
  dependencies,
};

const files = {
  '.gitignore': 'node_modules\n',
  'package.json': JSON.stringify({
    private: true,
    type: 'module',
    packageManager: 'npm@11.0.0',
    scripts: { check: 'vitest run' },
    devDependencies: { '@mizchi/mutator': mutatorVersion },
  }),
  '.rein.json': JSON.stringify(config),
  'scripts/collect.ts':
    "import { readdirSync } from 'node:fs'; console.log(JSON.stringify(readdirSync('test').filter(p => p.endsWith('.test.ts')).map(p => 'test/' + p)));\n",
  'src/shared.ts': 'export const value = 1;\n',
  'src/orphan.ts': 'export const orphan = 1;\n',
  'data/mapped.json': '{"value":1}\n',
  'test/imported.test.ts': quality('imported', sharedImport),
  'test/explicit.test.ts': quality('explicit'),
  'test/data.test.ts': quality('data'),
  'test/unrelated.test.ts': quality('unrelated'),
  'test/assurance.test.ts': quality('assurance', `${sharedImport}\nimport './explicit.test.ts';`),
};

async function runAffected(f: Fixture, env = baseEnv(f), args: string[] = []) {
  await rm(f.signalsOutsideRepo, { recursive: true });
  await mkdir(f.signalsOutsideRepo);
  const result = spawnSync('npm', ['run', 'check:affected', ...args], {
    cwd: f.repo,
    encoding: 'utf8',
    timeout: 60000,
    env: { ...env, RAN_DIR: f.signalsOutsideRepo },
  });
  expect(result.error).toBeUndefined();
  return {
    code: result.status,
    output: result.stdout + result.stderr,
    ran: (await readdir(f.signalsOutsideRepo)).toSorted(),
  };
}

async function affected(f: Fixture) {
  const result = expectSuccess(await runAffected(f));
  return result;
}

async function configured(f: Fixture) {
  await symlink(pinnedRealVitestModulesForDependencyGraph, join(f.repo, 'node_modules'));
  const applied = spawnSync(
    process.execPath,
    [setup, 'apply', '--repo', f.repo, '--feedback-command', 'npm run check:affected'],
    { cwd: f.repo, encoding: 'utf8', timeout: 30000, env: baseEnv(f) },
  );
  expect(applied.status, applied.stdout + applied.stderr).toBe(0);
  commitFixture(f.repo, 'configured');
}

const configuredFixture: typeof fixture = (initialFiles, body) =>
  fixture(initialFiles, async (f) => {
    await configured(f);
    return body(f);
  });

test('Vitestは--baseで指定した比較元からの変更で、届くqualityを選ぶ', async () => {
  await configuredFixture(files, async (f) => {
    await writeFile(join(f.repo, 'src/shared.ts'), 'export const value = 2;\n');
    commitFixture(f.repo, 'sharedを変える');
    const comparedToMainAtCurrentCommit = expectFailure(await runAffected(f));
    expect(comparedToMainAtCurrentCommit.output).toContain('変更なし: テストを実行しません');

    const baseAfterDoubleDash = expectSuccess(
      await runAffected(f, baseEnv(f), ['--', '--base', 'HEAD~1']),
    );
    expect(baseAfterDoubleDash.output).toContain('比較元: HEAD~1（実行時の指定）');
    expect(
      baseAfterDoubleDash.output,
      'npmは--の後の引数だけをscriptへ渡す。記号を含む参照は、シェルへ貼れるよう引用する',
    ).toContain("再実行: npm run check:affected -- --base 'HEAD~1'");
    expect(baseAfterDoubleDash.ran, baseAfterDoubleDash.output).toEqual(['explicit', 'imported']);

    const baseWithoutDoubleDash = expectFailure(
      await runAffected(f, baseEnv(f), ['--base', 'HEAD~1']),
    );
    expect(baseWithoutDoubleDash.output).toContain(
      'npmが--baseを自分の設定として読み、参照だけを渡しました（HEAD~1）。',
    );
    expect(baseWithoutDoubleDash.ran, baseWithoutDoubleDash.output).toEqual([]);
  });
}, 120000);

test('Vitestは、設定や外側のscriptから引き継いだnpm_config_baseだけでは止めず、引数のない実行と同じqualityを選ぶ', async () => {
  await configuredFixture(files, async (f) => {
    await writeFile(join(f.repo, 'src/shared.ts'), 'export const value = 3;\n');
    const inherited = expectSuccess(
      await runAffected(f, { ...baseEnv(f), npm_config_base: 'true' }),
    );
    expect(inherited.ran, inherited.output).toEqual(['explicit', 'imported']);
  });
}, 120000);

test('到達先の照会でVitestが書き換えた環境変数は、テストの実行へ渡らない', async () => {
  const nodeEnv = `import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
${sharedImport}
test('node-env', () => {
  writeFileSync(join(process.env.RAN_DIR, 'node-env'), '');
  expect(process.env.NODE_ENV).toBe('test');
});
`;
  await configuredFixture({ ...files, 'test/node-env.test.ts': nodeEnv }, async (f) => {
    await writeFile(join(f.repo, 'src/shared.ts'), 'export const value = 2;\n');
    const userTerminalEnvWithoutNodeEnvSetByBunTest = baseEnv(f);
    delete userTerminalEnvWithoutNodeEnvSetByBunTest.NODE_ENV;
    const { code, output, ran } = await runAffected(f, userTerminalEnvWithoutNodeEnvSetByBunTest);
    expect(code, output).toBe(0);
    expect(ran, output).toEqual(['explicit', 'imported', 'node-env']);
    expect(output).not.toContain('quality全件の理由:');
  });
}, 120000);

test('Vitestの設定ファイルが除外したテストファイルを、testArgsの--excludeがあっても到達先の照会に含めない', async () => {
  const excludedFiles = {
    ...withConfig({
      assurance: [],
      testArgs: ['--exclude', 'unused/**'],
    }),
    'vitest.config.ts':
      "import { configDefaults, defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { exclude: [...configDefaults.exclude, 'excluded/**'] } });\n",
    'excluded/other.test.ts': quality('excluded', "import '../src/shared.ts';"),
  };
  await configuredFixture(excludedFiles, async (f) => {
    await writeFile(join(f.repo, 'src/shared.ts'), 'export const value = 2;\n');
    const { output, ran } = await affected(f);
    expect(ran, output).toEqual(['assurance', 'explicit', 'imported']);
    expect(output).not.toContain('quality全件の理由:');
  });
}, 120000);

test('repoとassuranceのパスにglobの記号があっても、--excludeのglobはそのassuranceに当たり、名前が文字の集合として当たるqualityを除かない', async () => {
  const bracketNamed = 'test/[c].test.ts';
  const withSymbols = {
    ...files,
    [bracketNamed]: quality('bracket-named', "import './explicit.test.ts';"),
    ['test/c.test.ts']: quality('c', sharedImport),
    '.rein.json': JSON.stringify({
      ...config,
      assurance: [...config.assurance, bracketNamed],
    }),
  };
  await fixture(withSymbols, async (initial) => {
    const repo = join(initial.repo, '..', `pr(o)j [c] {x} a+(b) @(c) !(d) e!f+g@h *|`);
    await rename(initial.repo, repo);
    const f = { ...initial, repo };
    await configured(f);
    await writeFile(join(f.repo, 'src/shared.ts'), 'export const value = 2;\n');
    const { output, ran } = await affected(f);
    expect(ran, output).toEqual(['c', 'explicit', 'imported']);
    expect(output).not.toContain('quality全件の理由:');
  });
}, 120000);

test('Vitestの到達先が0件でも、対応付けのある入力は全qualityへ広げない', async () => {
  await configuredFixture(files, async (f) => {
    await writeFile(join(f.repo, 'data/mapped.json'), '{"value":2}\n');
    const { output, ran } = await affected(f);
    expect(ran, output).toEqual(['data']);
    expect(output).not.toContain('quality全件の理由:');
  });
}, 120000);

test('Vitestの到達先が0件で対応付けのない入力は全qualityへ広げる', async () => {
  await configuredFixture(files, async (f) => {
    await writeFile(join(f.repo, 'src/orphan.ts'), 'export const orphan = 2;\n');
    const { output, ran } = await affected(f);
    expect(ran, output).toEqual(['data', 'explicit', 'imported', 'unrelated']);
    expect(output).toContain('quality全件の理由:');
  });
}, 120000);

const { collect: _collect, ...configWithoutCollect } = config;
const { 'scripts/collect.ts': _collector, ...filesWithoutCollect } = files;

function withoutCollect(extra: Record<string, unknown> = {}) {
  return {
    ...filesWithoutCollect,
    '.rein.json': JSON.stringify({ ...configWithoutCollect, ...extra }),
  };
}

function classify(f: Fixture) {
  const result = spawnSync('npm', ['run', 'check:classification'], {
    cwd: f.repo,
    encoding: 'utf8',
    timeout: 60000,
    env: baseEnv(f),
  });
  expect(result.error).toBeUndefined();
  return { code: result.status, output: result.stdout + result.stderr };
}

test('collectを持たないVitestは、Vitestが集めたテストファイルを収集の集合にして、届くqualityを選ぶ', async () => {
  await configuredFixture(withoutCollect(), async (f) => {
    await writeFile(join(f.repo, 'src/shared.ts'), 'export const value = 2;\n');

    const { output, ran } = await affected(f);

    expect(ran, output).toEqual(['explicit', 'imported']);
  });
}, 120000);

test('collectを持たないVitestは、Vitestが集めてtestGlobsに当たらないテストファイルがあると、そのパスとexcludeへ足す直し方を示して止まる', async () => {
  await configuredFixture(withoutCollect(), async (f) => {
    await mkdir(join(f.repo, 'other'));
    await writeFile(join(f.repo, 'other/outside.test.ts'), quality('outside'));

    const result = expectFailure(classify(f));

    expect(result.output).toContain('収集にあってtestGlobsに当たらない: ["other/outside.test.ts"]');
    expect(result.output).toContain('テストでなければ、Vitestの設定のexcludeへ足してください');
  });
}, 120000);

test('collectを持たないVitestは、testArgsの除外をテストファイルの収集にも渡す', async () => {
  await configuredFixture(withoutCollect({ testArgs: ['--exclude', 'other/**'] }), async (f) => {
    await mkdir(join(f.repo, 'other'));
    await writeFile(join(f.repo, 'other/outside.test.ts'), quality('outside'));

    expectSuccess(classify(f));
  });
}, 120000);

test('Vitestの到達先にcollect外のテストがあれば、未実行を成功にせず止める', async () => {
  await configuredFixture(
    { ...files, 'other/outside.test.ts': quality('outside', "import '../src/shared.ts';") },
    async (f) => {
      await writeFile(join(f.repo, 'src/shared.ts'), 'export const value = 2;\n');
      const { code, output, ran } = await runAffected(f);
      expect(code, output).not.toBe(0);
      expect(output).toContain('Vitestの到達先がquality集合と一致しません: other/outside.test.ts');
      expect(ran).toEqual([]);
    },
  );
}, 120000);

function withConfig(extra: Record<string, unknown>) {
  return { ...files, '.rein.json': JSON.stringify({ ...config, ...extra }) };
}

const ignoredOnly = '変更なし: ignoredChangesに当たる変更だけのため、テストを実行していません';
const reviewIgnored = 'ignoredChangesの指定を見直してください';

function reviewIgnoredLine(...paths: string[]) {
  return `ignoredChangesに当たりますが、テストに届くため選択に使いました。ignoredChangesの指定を見直してください: ${paths.join(', ')}`;
}

test('VitestはignoredChangesに当たる届かない変更だけなら、テストを実行せず終了0で終える', async () => {
  await configuredFixture(withConfig({ ignoredChanges: ['docs/**', '*.md'] }), async (f) => {
    await mkdir(join(f.repo, 'docs'));
    await writeFile(join(f.repo, 'docs/note.md'), 'memo\n');
    await writeFile(join(f.repo, 'README.md'), 'readme\n');
    const { output, ran } = await affected(f);
    expect(output).toContain(ignoredOnly);
    expect(output).not.toContain('quality全件の理由:');
    expect(output).not.toContain('選択したqualityが成功しました');
    expect(output).not.toContain(reviewIgnored);
    expect(ran).toEqual([]);
  });
}, 120000);

test('VitestはignoredChangesに当たる変更がimportでqualityに届くなら、そのテストを実行し、実行の前に宣言の見直しを案内する', async () => {
  await configuredFixture(
    {
      ...withConfig({ ignoredChanges: ['public/**'] }),
      'public/asset.ts': 'export const asset = 1;\n',
      'test/asset.test.ts': quality('asset', "import '../public/asset.ts';"),
    },
    async (f) => {
      await writeFile(join(f.repo, 'public/asset.ts'), 'export const asset = 2;\n');
      const { output, ran } = await affected(f);
      expect(ran, output).toEqual(['asset']);
      expect(output).not.toContain('quality全件の理由:');
      const lines = output.split('\n');
      const notice = lines.indexOf(reviewIgnoredLine('public/asset.ts'));
      expect(notice, output).toBeGreaterThanOrEqual(0);
      expect(notice, output).toBeLessThan(
        lines.findIndex((line) => line.includes('test/asset.test.ts')),
      );
    },
  );
}, 120000);

test('Vitestは壊し方の記録ファイルだけの変更なら、ignoredChangesに書かなくても、テストを実行せず終了0で終える', async () => {
  await configuredFixture(files, async (f) => {
    await writeFile(
      join(f.repo, 'mutator.accepted.json'),
      JSON.stringify({ k1x2y3: { reason: '理由' } }),
    );
    const { output, ran } = await affected(f);
    expect(output).toContain(
      '変更なし: 壊し方の記録ファイルの変更だけのため、テストを実行していません',
    );
    expect(output).not.toContain('quality全件の理由:');
    expect(ran).toEqual([]);
  });
}, 120000);

test('VitestはignoredChangesに当たる変更と届くソースを同時に変えたら、届くテストだけを実行する', async () => {
  await configuredFixture(withConfig({ ignoredChanges: ['docs/**'] }), async (f) => {
    await mkdir(join(f.repo, 'docs'));
    await writeFile(join(f.repo, 'docs/note.md'), 'memo\n');
    await writeFile(join(f.repo, 'src/shared.ts'), 'export const value = 2;\n');
    const { output, ran } = await affected(f);
    expect(ran, output).toEqual(['explicit', 'imported']);
    expect(output).not.toContain('quality全件の理由:');
  });
}, 120000);

test('VitestはignoredChangesに当たっても、globalChangesと明示依存の対応を優先する', async () => {
  const overlapping = { ignoredChanges: ['docs/**', 'data/**'], globalChanges: ['docs/**'] };
  await configuredFixture(withConfig(overlapping), async (f) => {
    await writeFile(join(f.repo, 'data/mapped.json'), '{"value":2}\n');
    const mapped = await affected(f);
    expect(mapped.ran, mapped.output).toEqual(['data']);
    expect(mapped.output).not.toContain('quality全件の理由:');
    expect(mapped.output.split('\n')).toContain(reviewIgnoredLine('data/mapped.json'));
    await mkdir(join(f.repo, 'docs'));
    await writeFile(join(f.repo, 'docs/note.md'), 'memo\n');
    const global = await affected(f);
    expect(global.ran, global.output).toEqual(['data', 'explicit', 'imported', 'unrelated']);
    expect(global.output).toContain('docs/note.md');
    expect(global.output.split('\n')).toContain(reviewIgnoredLine('data/mapped.json'));
  });
}, 120000);

test('VitestはignoredChangesに当たっても、明示依存の先がassuranceだけの変更は全qualityへ広げる', async () => {
  const assuranceOnly = {
    ignoredChanges: ['docs/**'],
    dependencies: [...dependencies, { inputs: ['docs/**'], tests: ['test/assurance.test.ts'] }],
  };
  await configuredFixture(withConfig(assuranceOnly), async (f) => {
    await mkdir(join(f.repo, 'docs'));
    await writeFile(join(f.repo, 'docs/note.md'), 'memo\n');
    const { output, ran } = await affected(f);
    expect(ran, output).toEqual(['data', 'explicit', 'imported', 'unrelated']);
    expect(output).toContain('docs/note.md');
  });
}, 120000);

test('VitestはignoredChangesに当たる追跡済みファイルの削除も、全qualityへ広げない', async () => {
  await configuredFixture(
    { ...withConfig({ ignoredChanges: ['docs/**'] }), 'docs/old.md': 'old\n' },
    async (f) => {
      await rm(join(f.repo, 'docs/old.md'));
      const { output, ran } = await affected(f);
      expect(output).toContain(ignoredOnly);
      expect(ran).toEqual([]);
    },
  );
}, 120000);

test('Vitestは明示依存で届くpnpm-lock.yamlの変更でも全qualityへ広げる', async () => {
  const lockfileMapped = {
    dependencies: [...dependencies, { inputs: ['pnpm-lock.yaml'], tests: ['test/data.test.ts'] }],
  };
  await configuredFixture(withConfig(lockfileMapped), async (f) => {
    const lockfileAddedAfterSetupToKeepNpmDetected = join(f.repo, 'pnpm-lock.yaml');
    await writeFile(lockfileAddedAfterSetupToKeepNpmDetected, "lockfileVersion: '9.0'\n");
    commitFixture(f.repo, 'lockfile');
    await writeFile(lockfileAddedAfterSetupToKeepNpmDetected, "lockfileVersion: '9.0'\n\n");
    const { output, ran } = await affected(f);
    expect(ran, output).toEqual(['data', 'explicit', 'imported', 'unrelated']);
    expect(output).toContain('quality全件の理由: 全件の入力: pnpm-lock.yaml');
  });
}, 120000);

test('Vitestは明示依存で届く入力でも、削除されていれば全qualityへ広げる', async () => {
  await configuredFixture(files, async (f) => {
    await rm(join(f.repo, 'data/mapped.json'));
    const { output, ran } = await affected(f);
    expect(ran, output).toEqual(['data', 'explicit', 'imported', 'unrelated']);
    expect(output).toContain('quality全件の理由: 削除: data/mapped.json');
  });
}, 120000);

const untrackedGuidance =
  '未追跡のファイルがどのテストにも届きません。テストが読まないファイルなら.gitignoreかignoredChangesに、テストが読むファイルならdependenciesに足してください';

const assuranceNotice =
  'assuranceのテストファイルは、このコマンドの実行対象に選びません。全体checkとCIで実行します: test/assurance.test.ts';

test('Vitestはassuranceのテストファイルの変更を全qualityへ広げず、届かない他の変更だけを全件の理由にする', async () => {
  await configuredFixture(files, async (f) => {
    await writeFile(join(f.repo, 'test/assurance.test.ts'), `${files['test/assurance.test.ts']}\n`);
    const only = await affected(f);
    expect(only.ran, only.output).toEqual([]);
    expect(only.output).toContain(assuranceNotice);
    expect(only.output).toContain(
      '変更なし: assuranceのテストファイルの変更だけのため、テストを実行していません',
    );
    expect(only.output).not.toContain('quality全件の理由:');

    await writeFile(join(f.repo, 'src/shared.ts'), 'export const value = 2;\n');
    const reached = await affected(f);
    expect(reached.ran, reached.output).toEqual(['explicit', 'imported']);
    expect(reached.output).toContain(assuranceNotice);
    expect(reached.output).not.toContain('quality全件の理由:');

    await writeFile(join(f.repo, 'src/orphan.ts'), 'export const orphan = 2;\n');
    const unreached = await affected(f);
    expect(unreached.ran, unreached.output).toEqual(['data', 'explicit', 'imported', 'unrelated']);
    expect(unreached.output.split('\n')).toContain('quality全件の理由: 依存先不明: src/orphan.ts');
    expect(unreached.output).not.toContain(untrackedGuidance);
    expect(unreached.output).toContain(assuranceNotice);
  });
}, 120000);

test('Vitestはどのテストにも届かない未追跡のファイルを未追跡の理由として表示し、扱い方を案内する', async () => {
  await configuredFixture(files, async (f) => {
    await writeFile(join(f.repo, 'debug.har'), '{}\n');
    const { output, ran } = await affected(f);
    expect(ran, output).toEqual(['data', 'explicit', 'imported', 'unrelated']);
    const lines = output.split('\n');
    expect(lines).toContain('quality全件の理由: 未追跡: debug.har');
    expect(lines[lines.indexOf('quality全件の理由: 未追跡: debug.har') + 1]).toBe(
      untrackedGuidance,
    );
    expect(output).not.toContain('依存先不明: ');
  });
}, 120000);

test('Vitestはassuranceのテストにしか届かない変更を全qualityへ広げず、届かない他の変更だけを全件の理由にする', async () => {
  const reachOnly =
    '変更なし: assuranceのテストにしか届かない変更だけのため、テストを実行していません';
  const reachNotice =
    'assuranceのテストにしか届かない変更は、このコマンドでは確かめません。全体checkとCIで実行します: src/guard-helper.ts';
  const guarded = {
    ...withConfig({
      assurance: [...config.assurance, 'test/guard.test.ts'],
      dependencies: [...dependencies, { inputs: ['src/mapped.ts'], tests: ['test/guard.test.ts'] }],
      ignoredChanges: ['fixtures/**'],
    }),
    'fixtures/sample.ts': 'export const sample = 1;\n',
    'src/guard-helper.ts': 'export const helper = 1;\n',
    'src/mapped.ts': 'export const mapped = 1;\n',
    'src/both.ts': 'export const both = 1;\n',
    'test/guard.test.ts': quality(
      'guard',
      "import '../src/guard-helper.ts';\nimport '../src/both.ts';\nimport '../src/mapped.ts';\nimport '../fixtures/sample.ts';",
    ),
    'test/both.test.ts': quality('both', "import '../src/both.ts';"),
  };
  await configuredFixture(guarded, async (f) => {
    await writeFile(join(f.repo, 'fixtures/sample.ts'), 'export const sample = 2;\n');
    const ignoredChangeImportedByAssurance = await affected(f);
    expect(ignoredChangeImportedByAssurance.ran, ignoredChangeImportedByAssurance.output).toEqual(
      [],
    );
    expect(ignoredChangeImportedByAssurance.output).toContain(ignoredOnly);
    await writeFile(join(f.repo, 'fixtures/sample.ts'), 'export const sample = 1;\n');

    await writeFile(join(f.repo, 'src/guard-helper.ts'), 'export const helper = 2;\n');
    const importedOnlyByAssurance = await affected(f);
    expect(importedOnlyByAssurance.ran, importedOnlyByAssurance.output).toEqual([]);
    expect(importedOnlyByAssurance.output).toContain(reachOnly);
    expect(importedOnlyByAssurance.output.split('\n')).toContain(reachNotice);
    expect(importedOnlyByAssurance.output).not.toContain('quality全件の理由:');

    const guardTest = guarded['test/guard.test.ts'];
    await writeFile(join(f.repo, 'test/guard.test.ts'), `${guardTest}\n`);
    const assuranceTestAndItsHelperTogether = await affected(f);
    expect(assuranceTestAndItsHelperTogether.ran, assuranceTestAndItsHelperTogether.output).toEqual(
      [],
    );
    expect(assuranceTestAndItsHelperTogether.output).toContain(
      '変更なし: assuranceのテストファイルの変更とassuranceのテストにしか届かない変更だけのため、テストを実行していません',
    );
    expect(assuranceTestAndItsHelperTogether.output.split('\n')).toContain(reachNotice);
    await writeFile(join(f.repo, 'test/guard.test.ts'), guardTest);

    await writeFile(join(f.repo, 'src/both.ts'), 'export const both = 2;\n');
    const importedByAssuranceAndQuality = await affected(f);
    expect(importedByAssuranceAndQuality.ran, importedByAssuranceAndQuality.output).toEqual([
      'both',
    ]);
    expect(importedByAssuranceAndQuality.output).not.toContain('quality全件の理由:');
    expect(
      importedByAssuranceAndQuality.output.split('\n'),
      'qualityを実行する場合も、確かめていない変更を表示する',
    ).toContain(reachNotice);
    await writeFile(join(f.repo, 'src/both.ts'), 'export const both = 1;\n');

    await writeFile(join(f.repo, 'src/mapped.ts'), 'export const mapped = 2;\n');
    const explicitInputReachingOnlyAssurance = await affected(f);
    expect(explicitInputReachingOnlyAssurance.output.split('\n')).toContain(
      'quality全件の理由: 依存先不明: src/mapped.ts',
    );
    await writeFile(join(f.repo, 'src/mapped.ts'), 'export const mapped = 1;\n');

    await writeFile(join(f.repo, 'src/orphan.ts'), 'export const orphan = 2;\n');
    const withUnreachedChangeAtSameTime = await affected(f);
    expect(withUnreachedChangeAtSameTime.ran, withUnreachedChangeAtSameTime.output).toEqual([
      'both',
      'data',
      'explicit',
      'imported',
      'unrelated',
    ]);
    expect(withUnreachedChangeAtSameTime.output.split('\n')).toContain(
      'quality全件の理由: 依存先不明: src/orphan.ts',
    );
    expect(withUnreachedChangeAtSameTime.output.split('\n')).toContain(reachNotice);
  });
}, 120000);

for (const { state, broken } of [
  { state: '存在しないファイルをimportしている', broken: "import '../src/not-yet-created.ts';" },
  { state: '構文エラーがある', broken: 'const unterminated = {;' },
]) {
  test(`Vitestが、${state}ために読み込めないassuranceのテストを、どの変更にも影響されるテストとして返しても、その到達を届く先の根拠にせず、どのテストにも届かない変更を全qualityへ広げる`, async () => {
    const brokenAssurance = {
      ...withConfig({
        assurance: [...config.assurance, 'test/guard.test.ts', 'test/healthy.test.ts'],
      }),
      'src/guard-helper.ts': 'export const helper = 1;\n',
      'src/healthy-helper.ts': 'export const healthy = 1;\n',
      'test/guard.test.ts': quality('guard', `import '../src/guard-helper.ts';\n${broken}`),
      'test/healthy.test.ts': quality('healthy', "import '../src/healthy-helper.ts';"),
    };
    await configuredFixture(brokenAssurance, async (f) => {
      await writeFile(join(f.repo, 'src/orphan.ts'), 'export const orphan = 2;\n');
      const { output, ran } = await affected(f);
      expect(ran, output).toEqual(['data', 'explicit', 'imported', 'unrelated']);
      expect(output.split('\n')).toContain('quality全件の理由: 依存先不明: src/orphan.ts');
      await writeFile(join(f.repo, 'src/orphan.ts'), files['src/orphan.ts']);

      await writeFile(join(f.repo, 'src/guard-helper.ts'), 'export const helper = 2;\n');
      const importedOnlyByUnloadableAssurance = await affected(f);
      expect(
        importedOnlyByUnloadableAssurance.output.split('\n'),
        '読み込めないassuranceだけがimportするファイルは、届く先を確かめられない',
      ).toContain('quality全件の理由: 依存先不明: src/guard-helper.ts');
      await writeFile(join(f.repo, 'src/guard-helper.ts'), 'export const helper = 1;\n');

      await writeFile(join(f.repo, 'src/healthy-helper.ts'), 'export const healthy = 2;\n');
      const reachingLoadableAssurance = await affected(f);
      expect(reachingLoadableAssurance.ran, reachingLoadableAssurance.output).toEqual([]);
      expect(reachingLoadableAssurance.output).toContain(
        '変更なし: assuranceのテストにしか届かない変更だけのため、テストを実行していません',
      );
    });
  }, 120000);
}

test('Vitestはqualityがimportするassuranceのテストファイルの変更で、importしているqualityを実行する', async () => {
  const importedAssurance = {
    ...withConfig({
      assurance: [...config.assurance, 'test/resource.test.ts'],
    }),
    'test/resource.test.ts':
      "import { expect, test } from 'vitest';\nexport const resource = 1;\ntest('resource', () => expect(resource).toBe(1));\n",
    'test/resource-user.test.ts': quality('resource-user', "import './resource.test.ts';"),
  };
  await configuredFixture(importedAssurance, async (f) => {
    await writeFile(
      join(f.repo, 'test/resource.test.ts'),
      `${importedAssurance['test/resource.test.ts']}\n`,
    );
    const { output, ran } = await affected(f);
    expect(ran, output).toEqual(['resource-user']);
    expect(output).toContain(
      'assuranceのテストファイルは、このコマンドの実行対象に選びません。全体checkとCIで実行します: test/resource.test.ts',
    );
    expect(output).not.toContain('quality全件の理由:');
  });
}, 120000);

const filesEnablingRecordDependencies = {
  ...withConfig({
    assurance: [...config.assurance, 'test/guard.test.ts'],
  }),
  '.gitignore': 'node_modules\n.vitest-cache\n',
  'vitest.config.ts':
    "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ cacheDir: '.vitest-cache', test: { experimental: { recordDependencies: true } } });\n",
  'src/guard-helper.ts': 'export const helper = 1;\n',
  'src/mid.ts': 'export const mid = 1;\n',
  'src/dyn.ts': 'export const dyn = 1;\n',
  'test/guard.test.ts': quality('guard', "import '../src/guard-helper.ts';"),
  'test/mid.test.ts': quality('mid', "import '../src/mid.ts';"),
  'test/dyn.test.ts': quality('dyn', "await import(['..', 'src', 'dyn.ts'].join('/'));"),
  'test/static.test.ts': quality('static', "import '../src/dyn.ts';"),
};

async function vitestRecords(f: Fixture) {
  const [path] = await Array.fromAsync(
    new Bun.Glob('.vitest-cache/vitest/*/dependencies.json').scan({ cwd: f.repo, dot: true }),
  );
  return path === undefined ? undefined : await Bun.file(join(f.repo, path)).text();
}

async function afterFullRunRecordsDependencies(
  run: (f: Fixture) => Promise<void>,
  seeded = filesEnablingRecordDependencies,
) {
  await configuredFixture(seeded, async (f) => {
    const full = spawnSync(
      'node',
      [join(pinnedRealVitestModulesForDependencyGraph, 'vitest/vitest.mjs'), 'run'],
      {
        cwd: f.repo,
        encoding: 'utf8',
        timeout: 60000,
        env: { ...baseEnv(f), RAN_DIR: f.signalsOutsideRepo },
      },
    );
    expect(full.status, full.stdout + full.stderr).toBe(0);
    expect(await vitestRecords(f), full.stdout + full.stderr).toContain('test/mid.test.ts');
    await run(f);
  });
}

async function pullMidImportingWithoutRunningTests(f: Fixture, module: 'guard-helper' | 'shared') {
  await writeFile(join(f.repo, 'src/mid.ts'), `import './${module}.ts';\nexport const mid = 1;\n`);
  commitFixture(f.repo, `midが${module}をimportする`);
}

async function pullNewQualityNeverRunLocally(f: Fixture) {
  await writeFile(join(f.repo, 'test/new.test.ts'), quality('new'));
  commitFixture(f.repo, '記録のないqualityが増える');
}

const reachOnlyByAssurance =
  '変更なし: assuranceのテストにしか届かない変更だけのため、テストを実行していません';

test('Vitestの依存記録が古く、記録ではassuranceにしか届かない変更でも、importで届くqualityを実行する', async () => {
  await afterFullRunRecordsDependencies(async (f) => {
    await pullMidImportingWithoutRunningTests(f, 'guard-helper');
    await writeFile(join(f.repo, 'src/guard-helper.ts'), 'export const helper = 2;\n');
    const result = await affected(f);
    expect(result.ran, result.output).toEqual(['mid']);
    expect(result.output).not.toContain(reachOnlyByAssurance);
  });
});

test('VitestのsinceLastRunが依存記録を有効にするrepoでも、記録が古ければimportで届くqualityを実行する', async () => {
  await afterFullRunRecordsDependencies(
    async (f) => {
      await pullMidImportingWithoutRunningTests(f, 'guard-helper');
      await writeFile(join(f.repo, 'src/guard-helper.ts'), 'export const helper = 2;\n');
      const result = await affected(f);
      expect(result.ran, result.output).toEqual(['mid']);
    },
    {
      ...filesEnablingRecordDependencies,
      'vitest.config.ts':
        "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ cacheDir: '.vitest-cache', test: { sinceLastRun: true } });\n",
    },
  );
});

test('Vitestの依存記録が古く、記録では別のqualityにしか届かない変更でも、importで届くqualityを実行する', async () => {
  await afterFullRunRecordsDependencies(async (f) => {
    await pullMidImportingWithoutRunningTests(f, 'shared');
    await writeFile(join(f.repo, 'src/shared.ts'), 'export const value = 2;\n');
    const result = await affected(f);
    expect(result.ran, result.output).toEqual(['explicit', 'imported', 'mid']);
  });
});

test('Vitestの依存記録だけが知る、実行時に組み立てたパスのimportで届くqualityを実行する', async () => {
  await afterFullRunRecordsDependencies(async (f) => {
    await writeFile(join(f.repo, 'src/dyn.ts'), 'export const dyn = 2;\n');
    const result = await affected(f);
    expect(result.ran, result.output).toEqual(['dyn', 'static']);
    expect(result.output).not.toContain('quality全件の理由:');
  });
});

test('Vitestの依存記録がそろっていれば、assuranceのテストにしか届かない変更を全qualityへ広げない', async () => {
  await afterFullRunRecordsDependencies(async (f) => {
    await writeFile(join(f.repo, 'src/guard-helper.ts'), 'export const helper = 2;\n');
    const result = await affected(f);
    expect(result.ran, result.output).toEqual([]);
    expect(result.output).toContain(reachOnlyByAssurance);
  });
});

test('Vitestの依存記録にないqualityがあっても、届く先のない変更を全qualityへ広げる', async () => {
  await afterFullRunRecordsDependencies(async (f) => {
    await pullNewQualityNeverRunLocally(f);
    await writeFile(join(f.repo, 'src/orphan.ts'), 'export const orphan = 2;\n');
    const result = await affected(f);
    expect(result.output).toContain('quality全件の理由: 依存先不明: src/orphan.ts');
    expect(result.ran, result.output).toEqual([
      'data',
      'dyn',
      'explicit',
      'imported',
      'mid',
      'new',
      'static',
      'unrelated',
    ]);
  });
});

test('Vitestの依存記録にないqualityがあれば、どのテストにも届かない未追跡のファイルを未追跡の理由として表示し、扱い方は案内しない', async () => {
  await afterFullRunRecordsDependencies(async (f) => {
    await pullNewQualityNeverRunLocally(f);
    await writeFile(join(f.repo, 'debug.har'), '{}\n');
    const result = await affected(f);
    expect(result.output.split('\n')).toContain('quality全件の理由: 未追跡: debug.har');
    expect(result.output).not.toContain(untrackedGuidance);
    expect(result.ran, result.output).toContain('new');
  });
});

test('Vitestの依存記録にないqualityがあれば、壊し方の記録ファイルだけの変更でも、そのqualityを実行する', async () => {
  await afterFullRunRecordsDependencies(async (f) => {
    await pullNewQualityNeverRunLocally(f);
    await writeFile(
      join(f.repo, 'mutator.accepted.json'),
      JSON.stringify({ k1x2y3: { reason: '理由' } }),
    );
    const result = await affected(f);
    expect(result.ran, result.output).toContain('new');
    expect(result.output).not.toContain('変更なし:');
  });
});

test('Vitestの依存記録がまだなければ全qualityを実行して記録し、assuranceに記録がなくても次からはimportで見分ける', async () => {
  await configuredFixture(filesEnablingRecordDependencies, async (f) => {
    await writeFile(join(f.repo, 'src/guard-helper.ts'), 'export const helper = 2;\n');
    const selectedRegardlessOfChangeWithoutRecords = await affected(f);
    expect(
      selectedRegardlessOfChangeWithoutRecords.ran,
      selectedRegardlessOfChangeWithoutRecords.output,
    ).toEqual(['data', 'dyn', 'explicit', 'imported', 'mid', 'static', 'unrelated']);
    expect(
      await vitestRecords(f),
      'check:affectedはassuranceを実行しないため、assuranceの記録はない',
    ).not.toContain('test/guard.test.ts');

    const withQualityRecordsButNoAssuranceRecord = await affected(f);
    expect(
      withQualityRecordsButNoAssuranceRecord.ran,
      withQualityRecordsButNoAssuranceRecord.output,
    ).toEqual([]);
    expect(withQualityRecordsButNoAssuranceRecord.output).toContain(reachOnlyByAssurance);
  });
});

const allQuality = ['data', 'explicit', 'imported', 'unrelated'];
const verifiedOnly = '変更なし: 全件で確かめた中身のままの変更だけのため、テストを実行していません';
const verifiedNotice = '全件で確かめた中身のままのため、全件の理由にしません。';

async function commitOnBranch(f: Fixture, change: () => Promise<void>) {
  git(f.repo, 'checkout', '-b', 'feature');
  await change();
  commitFixture(f.repo, 'featureの変更');
}

const changeOrphan = (f: Fixture) => () =>
  writeFile(join(f.repo, 'src/orphan.ts'), 'export const orphan = 2;\n');

test('Vitestは全件の実行で確かめた中身のままの届かない変更を、次の実行で全件の理由にせず、ほかに変更がなければテストを実行せず終了0で終える', async () => {
  await configuredFixture(files, async (f) => {
    await commitOnBranch(f, changeOrphan(f));
    const first = await affected(f);
    expect(first.ran, first.output).toEqual(allQuality);
    expect(first.output.split('\n')).toContain('quality全件の理由: 依存先不明: src/orphan.ts');

    const second = await affected(f);
    expect(second.ran, second.output).toEqual([]);
    expect(second.output).not.toContain('quality全件の理由:');
    expect(second.output.split('\n')).toContain(
      `${verifiedNotice}テストが子プロセスやファイル読込みで使うファイルなら、dependenciesで対応を指定してください: src/orphan.ts`,
    );
    expect(second.output).toContain(verifiedOnly);
  });
}, 120000);

test('Vitestは全件の実行の後に中身を変えた届かない変更を、次の実行でも全件の理由にする', async () => {
  await configuredFixture(files, async (f) => {
    await commitOnBranch(f, changeOrphan(f));
    expect((await affected(f)).ran).toEqual(allQuality);

    await writeFile(join(f.repo, 'src/orphan.ts'), 'export const orphan = 3;\n');
    const second = await affected(f);
    expect(second.ran, second.output).toEqual(allQuality);
    expect(second.output.split('\n')).toContain('quality全件の理由: 依存先不明: src/orphan.ts');
    expect(second.output).not.toContain(verifiedNotice);
  });
}, 120000);

test('Vitestは全件の実行で確かめた追跡済みファイルの削除を、次の実行で全件の理由にしない', async () => {
  await configuredFixture(files, async (f) => {
    await commitOnBranch(f, () => rm(join(f.repo, 'src/orphan.ts')));
    const first = await affected(f);
    expect(first.ran, first.output).toEqual(allQuality);
    expect(first.output.split('\n')).toContain('quality全件の理由: 削除: src/orphan.ts');

    const second = await affected(f);
    expect(second.ran, second.output).toEqual([]);
    expect(second.output).not.toContain('quality全件の理由:');
    expect(second.output).toContain(verifiedOnly);
  });
}, 120000);

test('Vitestは削除と届かない変更を同時に全件の実行で確かめたら、同じ中身のままの次の実行で全件の理由にしない', async () => {
  await configuredFixture(
    { ...files, 'src/retired.ts': 'export const retired = 1;\n' },
    async (f) => {
      await commitOnBranch(f, async () => {
        await rm(join(f.repo, 'src/retired.ts'));
        await changeOrphan(f)();
      });
      const first = await affected(f);
      expect(first.ran, first.output).toEqual(allQuality);
      expect(first.output.split('\n')).toContain('quality全件の理由: 削除: src/retired.ts');

      const second = await affected(f);
      expect(second.ran, second.output).toEqual([]);
      expect(second.output).not.toContain('quality全件の理由:');
      expect(second.output).toContain('src/orphan.ts, src/retired.ts');
      expect(second.output).toContain(verifiedOnly);
    },
  );
}, 120000);

test('Vitestは確かめた中身のままの変更と届くソースを同時に変えたら、届くテストだけを実行する', async () => {
  await configuredFixture(files, async (f) => {
    await commitOnBranch(f, changeOrphan(f));
    expect((await affected(f)).ran).toEqual(allQuality);

    await writeFile(join(f.repo, 'src/shared.ts'), 'export const value = 2;\n');
    const second = await affected(f);
    expect(second.ran, second.output).toEqual(['explicit', 'imported']);
    expect(second.output).not.toContain('quality全件の理由:');
    expect(second.output).toContain(verifiedNotice);
  });
}, 120000);

const failingQuality = `import { expect, test } from 'vitest';
test('switchable', () => {
  expect(process.env.FAIL_QUALITY).toBeUndefined();
});
`;

test('Vitestは全件の実行が失敗したら、同じ中身のままの次の実行でも届かない変更を全件の理由にする', async () => {
  await configuredFixture({ ...files, 'test/switchable.test.ts': failingQuality }, async (f) => {
    await commitOnBranch(f, changeOrphan(f));
    expectFailure(await runAffected(f, { ...baseEnv(f), FAIL_QUALITY: '1' }));

    const second = await affected(f);
    expect(second.ran, second.output).toEqual(allQuality);
    expect(second.output.split('\n')).toContain('quality全件の理由: 依存先不明: src/orphan.ts');
  });
}, 120000);

test('Vitestは全件の実行の後に比較元との分岐点が変わったら、同じ中身の届かない変更を全件の理由にする', async () => {
  await configuredFixture(files, async (f) => {
    await commitOnBranch(f, changeOrphan(f));
    expect((await affected(f)).ran).toEqual(allQuality);

    git(f.repo, 'checkout', 'main');
    await writeFile(join(f.repo, 'data/mapped.json'), '{"value":2}\n');
    commitFixture(f.repo, 'mainを進める');
    git(f.repo, 'checkout', 'feature');
    git(f.repo, 'rebase', 'main');
    const second = await affected(f);
    expect(second.ran, second.output).toEqual(allQuality);
    expect(second.output.split('\n')).toContain('quality全件の理由: 依存先不明: src/orphan.ts');
  });
}, 120000);

const verifiedFile = (f: Fixture) => join(f.repo, '.rein-records/verified.json');
const passedSelection = '選択したqualityが成功しました。全体checkの成功ではありません';

test('Vitestは全件の実行が成功した後に確かめた中身を記録できなくても、警告の行と成功の行を出して終了0で終える', async () => {
  await configuredFixture(files, async (f) => {
    await commitOnBranch(f, changeOrphan(f));
    await mkdir(verifiedFile(f), { recursive: true });
    const result = await affected(f);
    expect(result.ran, result.output).toEqual(allQuality);
    const lines = result.output.split('\n');
    const warning = lines.findIndex((line) =>
      line.startsWith(
        '全件で確かめた中身を記録できませんでした。次の実行で全件の理由が残ることがあります: ',
      ),
    );
    expect(warning, result.output).toBeGreaterThanOrEqual(0);
    expect(warning, result.output).toBeLessThan(lines.indexOf(passedSelection));
  });
}, 120000);

test('Vitestは一部のqualityを選んだ実行の後には中身を覚えず、届かなくなった同じ中身の変更を全件の理由にする', async () => {
  await configuredFixture(
    {
      ...files,
      'src/leaf.ts': 'export const leaf = 1;\n',
      'test/leaf.test.ts': quality('leaf', "import '../src/leaf.ts';"),
    },
    async (f) => {
      await writeFile(join(f.repo, 'src/leaf.ts'), 'export const leaf = 2;\n');
      const partial = await affected(f);
      expect(partial.ran, partial.output).toEqual(['leaf']);

      await writeFile(join(f.repo, 'test/leaf.test.ts'), quality('leaf'));
      const second = await affected(f);
      expect(second.ran, second.output).toEqual([...allQuality, 'leaf'].toSorted());
      expect(second.output.split('\n')).toContain('quality全件の理由: 依存先不明: src/leaf.ts');
      expect(second.output).not.toContain(verifiedNotice);
    },
  );
}, 120000);

test('Vitestは確かめた中身の記録の基点が今と違えば、同じ中身の届かない変更を全件の理由にする', async () => {
  await configuredFixture(files, async (f) => {
    await commitOnBranch(f, changeOrphan(f));
    expect((await affected(f)).ran).toEqual(allQuality);
    const saved: unknown = JSON.parse(await Bun.file(verifiedFile(f)).text());
    assert(isRecord(saved));
    await writeFile(verifiedFile(f), JSON.stringify({ ...saved, basis: 'other' }));

    const second = await affected(f);
    expect(second.ran, second.output).toEqual(allQuality);
    expect(second.output.split('\n')).toContain('quality全件の理由: 依存先不明: src/orphan.ts');
    expect(second.output).not.toContain(verifiedNotice);
  });
}, 120000);

test('Vitestは確かめた中身の記録の形が不正なら記録なしとして全件を実行し、終了コードは全件の実行の結果に従う', async () => {
  await configuredFixture({ ...files, 'test/switchable.test.ts': failingQuality }, async (f) => {
    await commitOnBranch(f, changeOrphan(f));
    expect((await affected(f)).ran).toEqual(allQuality);
    await writeFile(join(f.repo, '.rein-records/verified.json'), '{"version":1,"files":[]}');

    const failed = expectFailure(await runAffected(f, { ...baseEnv(f), FAIL_QUALITY: '1' }));
    expect(failed.output.split('\n')).toContain('quality全件の理由: 依存先不明: src/orphan.ts');

    await writeFile(join(f.repo, '.rein-records/verified.json'), 'not json');
    const passed = await affected(f);
    expect(passed.ran, passed.output).toEqual(allQuality);
    expect(passed.output.split('\n')).toContain('quality全件の理由: 依存先不明: src/orphan.ts');
  });
}, 120000);

async function describePackage(f: Fixture, description: string) {
  const path = join(f.repo, 'package.json');
  const manifest: unknown = JSON.parse(await Bun.file(path).text());
  assert(isRecord(manifest));
  await writeFile(path, JSON.stringify({ ...manifest, description }, null, 2));
}

const packageReason = 'quality全件の理由: 全件の入力: package.json';

test('Vitestは全件の実行で確かめた中身のままのpackage.jsonの変更を、次の実行で全件の理由にせず、テストを実行せず終了0で終える', async () => {
  await configuredFixture(files, async (f) => {
    await commitOnBranch(f, () => describePackage(f, 'first'));
    const first = await affected(f);
    expect(first.ran, first.output).toEqual(allQuality);
    expect(first.output.split('\n')).toContain(packageReason);

    const second = await affected(f);
    expect(second.ran, second.output).toEqual([]);
    expect(second.output).not.toContain('quality全件の理由:');
    expect(second.output.split('\n')).toContain(
      `${verifiedNotice}テストが子プロセスやファイル読込みで使うファイルなら、dependenciesで対応を指定してください: package.json`,
    );
    expect(second.output).toContain(verifiedOnly);
  });
}, 120000);

test('Vitestは確かめた中身のままのpackage.jsonの変更と届くソースを同時に変えたら、届く先を照会して届くテストだけを実行する', async () => {
  await configuredFixture(files, async (f) => {
    await commitOnBranch(f, () => describePackage(f, 'first'));
    expect((await affected(f)).ran).toEqual(allQuality);

    await writeFile(join(f.repo, 'src/shared.ts'), 'export const value = 2;\n');
    const second = await affected(f);
    expect(second.ran, second.output).toEqual(['explicit', 'imported']);
    expect(second.output).not.toContain('quality全件の理由:');
    expect(second.output).toContain(verifiedNotice);
  });
}, 120000);

test('Vitestは全件の実行の後にpackage.jsonの中身を変えたら、次の実行で全件の理由にする', async () => {
  await configuredFixture(files, async (f) => {
    await commitOnBranch(f, () => describePackage(f, 'first'));
    expect((await affected(f)).ran).toEqual(allQuality);

    await describePackage(f, 'second');
    const second = await affected(f);
    expect(second.ran, second.output).toEqual(allQuality);
    expect(second.output.split('\n')).toContain(packageReason);
    expect(second.output).not.toContain(verifiedNotice);
  });
}, 120000);

test('Vitestはtsconfig.jsonの変更を、全件で確かめた中身のままなら全件の理由にせず、中身を変えたら全件の理由にする', async () => {
  await configuredFixture(files, async (f) => {
    const tsconfig = join(f.repo, 'tsconfig.json');
    const tsconfigReason = 'quality全件の理由: 全件の入力: tsconfig.json';
    await commitOnBranch(f, () => writeFile(tsconfig, '{"compilerOptions":{"strict":true}}\n'));
    const first = await affected(f);
    expect(first.ran, first.output).toEqual(allQuality);
    expect(first.output.split('\n')).toContain(tsconfigReason);

    const second = await affected(f);
    expect(second.ran, second.output).toEqual([]);
    expect(second.output).not.toContain('quality全件の理由:');
    expect(second.output).toContain(
      `${verifiedNotice}テストが子プロセスやファイル読込みで使うファイルなら、dependenciesで対応を指定してください: tsconfig.json`,
    );
    expect(second.output).toContain(verifiedOnly);

    await writeFile(tsconfig, '{"compilerOptions":{"strict":false}}\n');
    const third = await affected(f);
    expect(third.ran, third.output).toEqual(allQuality);
    expect(third.output.split('\n')).toContain(tsconfigReason);
  });
}, 120000);

test('Vitestはpackage.jsonを変えた全件の実行が失敗したら、同じ中身のままの次の実行でも全件の理由にする', async () => {
  await configuredFixture({ ...files, 'test/switchable.test.ts': failingQuality }, async (f) => {
    await commitOnBranch(f, () => describePackage(f, 'first'));
    expectFailure(await runAffected(f, { ...baseEnv(f), FAIL_QUALITY: '1' }));

    const second = await affected(f);
    expect(second.ran, second.output).toEqual(allQuality);
    expect(second.output.split('\n')).toContain(packageReason);
  });
}, 120000);

const fullReason = 'quality全件の理由: REIN_FULLの指定';

function fullReasonLine(output: string) {
  return output.split('\n').find((line) => line.startsWith('quality全件の理由:'));
}

function fullEnv(f: Fixture) {
  return { ...baseEnv(f), REIN_FULL: '1' };
}

test('VitestはREIN_FULL=1なら、package.jsonを変えていても、全件の理由をREIN_FULLの指定だけにして全qualityを実行し、テストへ変数を渡さない', async () => {
  await configuredFixture(
    {
      ...files,
      'test/env.test.ts': `import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'vitest';
test('env', () => {
  writeFileSync(join(process.env.RAN_DIR, 'env-' + String(process.env.REIN_FULL)), '');
});
`,
    },
    async (f) => {
      await appendFile(join(f.repo, 'package.json'), '\n');
      const result = expectSuccess(await runAffected(f, fullEnv(f)));
      expect(fullReasonLine(result.output)).toBe(fullReason);
      expect(result.ran, result.output).toEqual([...allQuality, 'env-undefined'].toSorted());
    },
  );
}, 120000);

for (const { name, change } of [
  { name: '変更が無い', change: async () => {} },
  {
    name: 'ignoredChangesに当たる変更だけの',
    change: async (repo: string) => {
      await mkdir(join(repo, 'docs'));
      await writeFile(join(repo, 'docs/note.md'), 'memo\n');
    },
  },
  {
    name: '壊し方の記録ファイルだけの',
    change: (repo: string) =>
      writeFile(
        join(repo, 'mutator.accepted.json'),
        JSON.stringify({ k1x2y3: { reason: '理由' } }),
      ),
  },
  {
    name: 'assuranceのテストファイルだけの',
    change: (repo: string) => appendFile(join(repo, 'test/assurance.test.ts'), '\n'),
  },
]) {
  test(`Vitestは${name}ときも、REIN_FULL=1なら全qualityを実行して終了0になる`, async () => {
    await configuredFixture(withConfig({ ignoredChanges: ['docs/**'] }), async (f) => {
      await change(f.repo);
      const result = expectSuccess(await runAffected(f, fullEnv(f)));
      expect(fullReasonLine(result.output)).toBe(fullReason);
      expect(result.ran, result.output).toEqual(allQuality);
    });
  }, 120000);
}
