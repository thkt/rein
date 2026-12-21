import { pre, post } from './support/codex.ts';
import { expectOutputToContain, expectOutputNotToContain } from './support/command-output.ts';
import {
  writeConfig,
  cliClassification,
  applyFeedback,
  applyWithProbe as apply,
  fakePackageManager,
  cliConfig as config,
  cliFiles as files,
  runSetup as run,
  setup,
  snapshot,
} from './support/rein-batch.ts';
import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { mutatorVersion } from './support/rein-skill.ts';
import { isRecord } from './support/json.ts';
import { verifiedPath } from '../src/records.ts';
import { baseEnv, commitFixture, fixture, header } from './support/runner-affected.ts';
import type { Fixture } from './support/runner-affected.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

function object(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  assert(isRecord(parsed));
  return parsed;
}

function installedRuntimeBypassingScripts(operation: string) {
  return ['--no-env-file', join(import.meta.dir, '../src/runtime.ts'), operation];
}

test('setupは操作に使えないオプションをファイル変更前に拒否する', async () => {
  await fixture(
    {
      ...files,
      'package.json': JSON.stringify({
        packageManager: 'bun@1.4.4',
        scripts: { check: 'bun test test' },
        devDependencies: { oxlint: '1.89.0' },
      }),
    },
    async (f) => {
      const before = await snapshot(f.repo);
      const pkg = ['--package', 'oxlint@1.89.0'];
      const feedback = ['--feedback-command', 'x'];
      for (const [operation, args, options] of [
        ['inspect', [], [feedback, pkg]],
        ['install', pkg, [feedback]],
        [
          'apply',
          ['--feedback-command', 'bun run check:affected'],
          [pkg, ['--check-command', 'bun run check']],
        ],
        ['apply --update', ['--update'], [pkg]],
        ['compare-tests', [], [feedback, pkg]],
      ] as const) {
        const trailing = operation === 'compare-tests' ? ['--', 'bun', 'test', './test'] : [];
        for (const option of options) {
          const argv = [
            setup,
            operation.split(' ')[0] ?? '',
            ...args,
            '--repo',
            f.repo,
            ...option,
            ...trailing,
          ];
          const result = expectFailure(run(f, argv));
          expect(result.stderr).toContain(`${operation}では${option[0]}を指定できません`);
          expect(await snapshot(f.repo), result.stderr).toEqual(before);
        }
      }
    },
  );
});

test('setupは不正な引数に応じた診断を出し、導入先を変更しない', async () => {
  await fixture(files, async (f) => {
    const before = await snapshot(f.repo);
    const repo = ['--repo', f.repo];
    const unknown =
      '操作はinspect・install・apply・compare-tests・test-targets・unread-inputs・verify・toolsです';
    const required = '--repoにpackage.jsonがあるディレクトリの絶対パスが必要です';
    const compare = '--の後にbun testのargvが必要です';
    for (const [args, diagnostic] of [
      [['install', ...repo], '--package NAME@固定バージョンを指定してください'],
      [['apply', ...repo], '--feedback-commandに診断用コマンドを指定してください'],
      [['inspect', ...repo, '--'], 'inspectでは--を指定できません'],
      [['install', ...repo, '--package', 'oxlint@1.89.0', '--'], 'installでは--を指定できません'],
      [['apply', ...repo, '--feedback-command', 'x', '--'], 'applyでは--を指定できません'],
      [['apply', ...repo, '--update', '--'], 'apply --updateでは--を指定できません'],
      [['compare-tests', ...repo], compare],
      [['compare-tests', ...repo, '--', 'node', 'test'], compare],
      [['inspect', ...repo, '--repo', '/duplicate'], '--repoが重複しています'],
      [
        ['apply', ...repo, '--feedback-command', 'x', '--feedback-command', 'y'],
        '--feedback-commandが重複しています',
      ],
      [['inspect', ...repo, '--update'], 'inspectでは--updateを指定できません'],
      [['inspect', ...repo, '--unknown'], 'inspectでは--unknownを指定できません'],
      [['unknown', ...repo], unknown],
      [['update', ...repo], unknown],
      [['inspect', ...repo, ''], '空の引数は指定できません'],
      [['inspect', ...repo, '--', '-h'], 'inspectでは--を指定できません'],
      [
        ['apply', ...repo, '--feedback-command', '--update'],
        'apply --updateでは--feedback-commandを指定できません',
      ],
      [['inspect'], required],
      [['inspect', '--repo', 'relative'], required],
    ] as const) {
      const result = expectFailure(run(f, [setup, ...args]));
      expect(result.stderr, JSON.stringify(args)).toContain(diagnostic);
      expect(await snapshot(f.repo), JSON.stringify(args)).toEqual(before);
    }
  });
});

for (const { manager, expectedManager } of [
  { manager: 'bun@1.4.4', expectedManager: 'bun' },
  { manager: 'npm@11.0.0', expectedManager: 'npm' },
  { manager: 'pnpm@10.0.0', expectedManager: 'pnpm' },
]) {
  test(`inspectは${manager}の公開項目を読み、ローカル差分を書き換えない`, async () => {
    const tracked = {
      'package.json': JSON.stringify({
        packageManager: manager,
        scripts: { check: 'echo existing' },
        devDependencies: { eslint: '9.0.0' },
      }),
      'notes.txt': 'local',
      '.oxlintrc.json': '{}',
      '.oxfmtrc.json': '{}',
    };
    await fixture(tracked, async (f) => {
      await writeFile(join(f.repo, 'notes.txt'), 'uncommitted');
      const before = await snapshot(f.repo);
      const result = expectSuccess(run(f, [setup, 'inspect', '--repo', f.repo]));
      expect(JSON.parse(result.stdout)).toMatchObject({
        packageManager: expectedManager,
        scripts: { check: 'echo existing' },
        devDependencies: { eslint: '9.0.0' },
        configFiles: ['.oxfmtrc.json', '.oxlintrc.json'],
      });
      expect(await snapshot(f.repo)).toEqual(before);
    });
  });
}

const pinnedOxlint = {
  'package.json': JSON.stringify({
    packageManager: 'bun@1.4.4',
    devDependencies: { oxlint: '1.89.0' },
  }),
};

test('installは同じ固定版だけを受け入れ、既存版の置換とlatestを変更前に拒否する', async () => {
  await fixture(pinnedOxlint, async (f) => {
    const before = await snapshot(f.repo);
    expectSuccess(run(f, [setup, 'install', '--repo', f.repo, '--package', 'oxlint@1.89.0']));
    expect(await snapshot(f.repo)).toEqual(before);

    for (const { requested, diagnostic } of [
      { requested: 'oxlint@1.90.0', diagnostic: '既存のバージョンを置換しません: oxlint=1.89.0' },
      {
        requested: 'fallow@latest',
        diagnostic:
          '自動導入はoxlint・oxfmt・fallowの固定バージョンだけに対応します: fallow@latest',
      },
    ]) {
      const result = expectFailure(
        run(f, [setup, 'install', '--repo', f.repo, '--package', requested]),
      );
      expect(result.output).toContain(`setup-rein未完了: ${diagnostic}`);
      expect(await snapshot(f.repo)).toEqual(before);
    }
  });
});

test('applyは既存のscript・設定・ローカル差分を保ち、接続したcheck:feedbackが関連するqualityを実行する', async () => {
  await fixture(files, async (f) => {
    await writeFile(join(f.repo, 'local.txt'), 'keep local changes');
    apply(f);
    expect(object(await readFile(join(f.repo, 'package.json'), 'utf8'))).toMatchObject({
      scripts: {
        check: 'bun test test',
        'lint:fix': 'echo explicit-fix',
        'check:feedback': 'bun scripts/probe.ts && bun run check:affected',
      },
    });
    expect(await readFile(join(f.repo, '.rein.json'), 'utf8')).toBe(files['.rein.json']);
    const classified = expectSuccess(run(f, ['run', 'check:classification', '--json']));
    expect(JSON.parse(classified.stdout)).toEqual(cliClassification);
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
    const feedback = expectSuccess(run(f, ['run', 'check:feedback']));
    expectOutputToContain(feedback, 'QUALITY_A', 'QUALITY_B');
    expect(feedback.output).not.toContain('ASSURANCE_RAN');
    expect(await readFile(join(f.repo, 'local.txt'), 'utf8')).toBe('keep local changes');
  });
});

test('分類検査は既定で件数、--jsonで一覧を表示し、不正な引数は収集前に拒否する', async () => {
  await fixture(files, async (f) => {
    apply(f);
    const counted = expectSuccess(run(f, ['run', 'check:classification']));
    expect(counted.stdout).toContain(
      '分類: all 3件、quality 2件、assurance 1件（パスの一覧: bun run check:classification --json）',
    );
    expect(counted.stdout).not.toContain('test/a.test.ts');

    for (const args of [['--json'], ['--', '--json'], ['--json', '--json']]) {
      const listed = expectSuccess(
        run(f, [join(import.meta.dir, '../src/runtime.ts'), 'classification', ...args]),
      );
      expect(JSON.parse(listed.stdout), args.join(' ')).toEqual(cliClassification);
      expect(listed.stderr).toContain('再実行: bun run check:classification --json\n');
    }

    await writeFile(join(f.repo, 'scripts/collect.ts'), "throw new Error('COLLECT_RAN');\n");
    const before = await snapshot(f.repo);
    for (const args of [['--', 'value'], ['--json', 'value'], ['--json=true']]) {
      const result = expectFailure(
        run(f, [join(import.meta.dir, '../src/runtime.ts'), 'classification', ...args]),
      );
      expect(result.stderr).toContain(`classificationの指定は--jsonだけです: ${args.join(' ')}`);
      expect(result.stdout).toBe('');
      expectOutputNotToContain(result, 'COLLECT_RAN', 'QUALITY_A');
      expect(await snapshot(f.repo)).toEqual(before);
    }
  });
});

const duplicateAssurance = {
  ...config,
  assurance: ['test/assurance.test.ts', 'test/assurance.test.ts'],
};
const legacyAssurance = {
  ...config,
  assurance: [{ path: 'test/assurance.test.ts', reason: '中断時の復旧' }],
};

test('導入後の分類検査は集合外の指定と旧形式を拒否し、assuranceの重複は関連実行でも拒否する', async () => {
  await fixture(files, async (f) => {
    apply(f);
    const reject = async (
      changed: Record<string, unknown>,
      diagnostic: string,
      command = 'check:classification',
    ) => {
      await writeConfig(f, changed);
      const before = await snapshot(f.repo);
      const result = expectFailure(run(f, ['run', command]));
      expect(result.output).toContain(`rein未完了: ${diagnostic}`);
      expectOutputNotToContain(result, 'QUALITY_A', 'ASSURANCE_RAN');
      expect(await snapshot(f.repo)).toEqual(before);
    };
    await reject(duplicateAssurance, 'assurance指定が重複しています');
    await reject(duplicateAssurance, 'assurance指定が重複しています', 'check:affected');
    await reject(
      { ...config, assurance: ['src/input.ts'] },
      'assuranceに存在しないテストか集合外の指定があります',
    );
    await reject(legacyAssurance, 'assuranceは空でない文字列の配列で指定してください');
    await reject(
      {
        ...config,
        dependencies: [{ inputs: ['data/*.json'], tests: ['test/a.test.ts', 'test/gone.test.ts'] }],
      },
      '依存対応に集合外のテストがあります',
    );
  });
});

const collectExitCodeUntilReady = 23;
const collectFailingUntilReady =
  `import { existsSync } from 'node:fs'; if (!existsSync('collection-ready')) { console.error('COLLECTION_NOT_READY'); process.exit(${collectExitCodeUntilReady}); }\n` +
  files['scripts/collect.ts'];

async function failApplyAtCollectionThenRetryAsGuidedOnceCollectable(f: Fixture, feedback: string) {
  const before = await snapshot(f.repo);
  const failed = applyFeedback(f, feedback, run);
  expect(failed.code, failed.output).toBe(1);
  expect(failed.output).toContain('COLLECTION_NOT_READY');
  expect(
    failed.output.split('\n').filter((line) => line.includes('未完了')),
    failed.output,
  ).toEqual([`rein未完了: 検査失敗または取消: ${collectExitCodeUntilReady}`]);
  expect(await snapshot(f.repo)).toEqual(before);
  const retry = /再実行: ([^\r\n]+)/.exec(failed.output)?.[1];
  assert(retry !== undefined && retry !== '', failed.output);

  await writeFile(join(f.repo, 'collection-ready'), 'ready\n');
  const recovered = spawnSync('/bin/sh', ['-c', retry], {
    cwd: f.repo,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...baseEnv(f), npm_config_cache: join(f.runnerTmpdirOutsideRepo, 'npm-cache') },
  });
  expect(recovered.error).toBeUndefined();
  expect(recovered.signal).toBeNull();
  expect(recovered.status, recovered.stdout + recovered.stderr).toBe(0);
  const pkg = object(await readFile(join(f.repo, 'package.json'), 'utf8'));
  const anyString: unknown = expect.any(String);
  expect(pkg.scripts).toMatchObject({
    'check:feedback': feedback,
    'check:affected': anyString,
    'check:classification': anyString,
  });
  expect(existsSync(join(f.repo, 'scripts/rein/runtime.mjs'))).toBe(false);
}

for (const { manager, packageManager } of [
  { manager: 'bun', packageManager: 'bun@1.4.4' },
  { manager: 'npm', packageManager: 'npm@11.0.0' },
]) {
  test(`初回applyの収集失敗後は、案内どおりの再実行で${manager}管理の導入が完了する`, async () => {
    const feedback = `printf '%s\\n' "SETUP'S FEEDBACK" && ${manager} run check:affected`;
    await fixture(
      {
        ...files,
        'package.json': JSON.stringify({
          private: true,
          type: 'module',
          packageManager,
          scripts: { check: 'bun test test' },
          devDependencies: { '@mizchi/mutator': mutatorVersion },
        }),
        'scripts/collect.ts': collectFailingUntilReady,
      },
      async (f) => {
        await failApplyAtCollectionThenRetryAsGuidedOnceCollectable(f, feedback);
        const connected = spawnSync(manager, ['run', 'check:feedback'], {
          cwd: f.repo,
          encoding: 'utf8',
          timeout: 30000,
          env: { ...baseEnv(f), npm_config_cache: join(f.runnerTmpdirOutsideRepo, 'npm-cache') },
        });
        const output = connected.stdout + connected.stderr;
        expect(connected.status, output).toBe(0);
        expect(output).toContain("SETUP'S FEEDBACK");
        expect(output).toContain('QUALITY_A');
        expect(output).toContain('QUALITY_B');
        expect(output).not.toContain('ASSURANCE_RAN');
      },
    );
  });
}

test('空白と引用符を含むパスでも、初回applyの収集失敗後に案内どおりの再実行で導入が完了する', async () => {
  const feedback = `printf '%s\\n' "SETUP'S FEEDBACK" && bun run check:affected`;
  await fixture({ ...files, 'scripts/collect.ts': collectFailingUntilReady }, async (initial) => {
    const repo = join(initial.repo, '..', "project 'quoted' space");
    await rename(initial.repo, repo);
    const f = { ...initial, repo };
    await failApplyAtCollectionThenRetryAsGuidedOnceCollectable(f, feedback);
    const classified = expectSuccess(run(f, ['run', 'check:classification', '--json']));
    expect(JSON.parse(classified.stdout)).toMatchObject({
      quality: ['test/a.test.ts', 'test/b.test.ts'],
      assurance: ['test/assurance.test.ts'],
    });
  });
});

test('applyは不正なassuranceとallowSkippedや既存コマンドとの衝突を配置前に拒否する', async () => {
  await fixture(files, async (f) => {
    const reject = async (changed: Record<string, unknown>, diagnostic: string) => {
      await writeConfig(f, changed);
      const before = await snapshot(f.repo);
      const result = expectFailure(applyFeedback(f, 'bun scripts/probe.ts', run));
      expect(result.output).toContain(diagnostic);
      expect(await snapshot(f.repo)).toEqual(before);
    };
    await reject(duplicateAssurance, 'assurance指定が重複しています');
    await reject(legacyAssurance, 'assuranceは空でない文字列の配列で指定してください');
    for (const allowSkipped of ['false', null]) {
      await reject({ ...config, allowSkipped }, 'setup-rein未完了: allowSkippedはbooleanです');
    }
    const pkg = object(files['package.json']);
    await writeFile(
      join(f.repo, 'package.json'),
      JSON.stringify({
        ...pkg,
        scripts: {
          check: 'bun test test',
          'lint:fix': 'echo explicit-fix',
          'check:affected': 'echo local-command',
        },
      }),
    );
    await reject(config, '既存コマンドと衝突しています');
  });
});

test('applyは生成するコマンドを包んだ既存scriptを保持し、包んだ環境でテストを実行する', async () => {
  const wrapped = {
    'check:affected': 'env FEEDBACK_WRAPPED=1 rein affected',
    'check:classification': 'env FEEDBACK_WRAPPED=1 rein classification',
    mutation: 'env FEEDBACK_WRAPPED=1 rein mutation',
  };
  await fixture(
    {
      ...files,
      'package.json': JSON.stringify({
        private: true,
        type: 'module',
        packageManager: 'bun@1.4.4',
        scripts: { check: 'bun test test', ...wrapped },
        devDependencies: { '@mizchi/mutator': mutatorVersion },
      }),
      'test/b.test.ts': `${header}test('env', () => { console.log('QUALITY_B'); expect(process.env.FEEDBACK_WRAPPED).toBe('1'); });\n`,
    },
    async (f) => {
      const applied = expectSuccess(applyFeedback(f, 'bun run check:affected', run));
      const pkg = object(await readFile(join(f.repo, 'package.json'), 'utf8'));
      expect(pkg.scripts).toMatchObject(wrapped);
      expect(applied.output).toContain(JSON.stringify(wrapped['check:affected']));
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
      const affected = expectSuccess(run(f, ['run', 'check:affected']));
      expectOutputToContain(affected, 'QUALITY_B', '再実行: bun run check:affected');
      await rm(verifiedPath(f.repo), { force: true });
      expectFailure(run(f, installedRuntimeBypassingScripts('affected')));
      const updated = expectSuccess(run(f, [setup, 'apply', '--update', '--repo', f.repo]));
      expect(updated.output).not.toContain('差分: check:affected');
      expect(updated.output).not.toContain('差分: check:classification');
      expect(updated.output).not.toContain('差分: mutation');
    },
  );
});

test('--repoはシンボリックリンクでも受け付ける', async () => {
  await fixture(
    {
      ...files,
      'package.json': JSON.stringify({
        private: true,
        type: 'module',
        packageManager: 'bun@1.4.4',
        scripts: { check: 'bun test test' },
        devDependencies: { oxlint: '1.89.0', '@mizchi/mutator': mutatorVersion },
      }),
    },
    async (f) => {
      const link = join(f.signalsOutsideRepo, 'linked-repo');
      await symlink(f.repo, link);
      expectSuccess(run(f, [setup, 'inspect', '--repo', link]));
      expectSuccess(run(f, [setup, 'install', '--repo', link, '--package', 'oxlint@1.89.0']));
      const applied = run(f, [
        setup,
        'apply',
        '--repo',
        link,
        '--feedback-command',
        'bun run check:affected',
      ]);
      expect(applied.code, applied.output).toBe(0);
      expect(existsSync(join(f.repo, 'scripts/rein/runtime.mjs'))).toBe(false);
    },
  );
}, 60000);

test('再実行の案内は、package.jsonでruntimeを呼ぶscriptの名前を使う', async () => {
  await fixture(files, async (f) => {
    expectSuccess(applyFeedback(f, 'bun run check:affected', run));
    const pkg = object(await readFile(join(f.repo, 'package.json'), 'utf8'));
    assert(isRecord(pkg.scripts));
    const { 'check:affected': affected, ...others } = pkg.scripts;
    assert(typeof affected === 'string');
    const withScripts = (scripts: Record<string, unknown>) =>
      writeFile(join(f.repo, 'package.json'), JSON.stringify({ ...pkg, scripts }));
    const hints = (args: string[], env: NodeJS.ProcessEnv = {}) => {
      const result = expectSuccess(run(f, args, env));
      const found = Array.from(result.output.matchAll(/再実行: ([^\r\n]+)/g), (match) => match[1]);
      expect(found.length, result.output).toBeGreaterThan(0);
      return [...new Set(found)];
    };

    await withScripts({
      ...others,
      'check:affected': 'bun run raw:affected',
      'raw:affected': affected,
      'test:affected': affected,
      'check:feedback': affected,
      'check:nested': 'bun run check:affected',
      dev: 'echo dev',
    });
    expect(
      hints(['run', 'check:feedback']),
      'applyが接続する名前があれば、どのscriptから実行しても、その名前を案内する',
    ).toEqual(['bun run check:affected']);
    expect(
      hints(installedRuntimeBypassingScripts('affected')),
      'applyが接続する名前があれば、scriptを通さずに実行しても、その名前を案内する',
    ).toEqual(['bun run check:affected']);
    expect(
      hints(installedRuntimeBypassingScripts('classification')),
      'applyが接続する名前があれば、scriptを通さずに実行しても、その名前を案内する',
    ).toEqual(['bun run check:classification']);

    const { 'check:classification': classification, ...withoutConnectedNames } = others;
    assert(typeof classification === 'string');
    await withScripts({
      ...withoutConnectedNames,
      ci: `echo before && ${affected} && echo after`,
      classify: `${classification} && echo done`,
      'test:affected': affected,
    });
    expect(
      hints(installedRuntimeBypassingScripts('affected')),
      '接続する名前がない導入先では、同じ操作を呼ぶscriptのうち、改名前の名前をほかのscriptより先に選ぶ',
    ).toEqual(['bun run test:affected']);
    expect(
      hints(installedRuntimeBypassingScripts('classification')),
      '接続する名前がない導入先では、同じ操作を呼ぶscriptを探す',
    ).toEqual(['bun run classify']);
    expect(
      hints(['run', 'ci']),
      'package managerが実行したscriptが同じ操作を呼んでいれば、その名前を使う',
    ).toEqual(['bun run ci']);
    expect(
      hints(installedRuntimeBypassingScripts('affected'), {
        npm_lifecycle_event: 'classify',
      }),
      '外側のプロセスから引き継いだ名前は、同じ操作を呼ぶscriptでなければ使わない',
    ).toEqual(['bun run test:affected']);
    expect(
      hints(installedRuntimeBypassingScripts('affected'), { npm_lifecycle_event: 'npx' }),
      'npxが設定するnpxという名前は、同じ操作を呼ぶscriptでないので使わない',
    ).toEqual(['bun run test:affected']);

    const runtime = 'rein';
    assert(affected.includes(runtime), affected);
    await withScripts({
      ...withoutConnectedNames,
      'quoted:affected': affected.replace(runtime, `"${runtime}"`),
    });
    expect(
      hints(installedRuntimeBypassingScripts('affected')),
      '実行部のパスを引用して書いたscriptも、同じ操作を呼ぶscriptとして探す',
    ).toEqual(['bun run quoted:affected']);
  });
});

test('pnpm-lock.yamlだけのrepoはpnpmと判定し、再実行の案内をpnpm runにする', async () => {
  const pnpmFiles = {
    ...files,
    'package.json': JSON.stringify({
      private: true,
      type: 'module',
      scripts: { check: 'bun test test' },
      devDependencies: { '@mizchi/mutator': mutatorVersion },
    }),
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
  };
  await fixture(pnpmFiles, async (f) => {
    const inspected = expectSuccess(run(f, [setup, 'inspect', '--repo', f.repo]));
    expect(object(inspected.stdout)).toMatchObject({ packageManager: 'pnpm', diagnostics: [] });
    expectSuccess(applyFeedback(f, 'pnpm run check:affected', run));
    const classifiedDirectlyWithoutPnpmExecutable = expectSuccess(
      run(f, [join(import.meta.dir, '../src/runtime.ts'), 'classification']),
    );
    expect(classifiedDirectlyWithoutPnpmExecutable.stderr).toContain(
      '再実行: pnpm run check:classification',
    );
  });
});

const unmanaged = JSON.stringify({
  private: true,
  type: 'module',
  scripts: { check: 'bun test test' },
});
const namelessManaged = JSON.stringify({
  private: true,
  type: 'module',
  packageManager: '@4.0.0',
  scripts: { check: 'bun test test' },
});
const yarnManaged = JSON.stringify({
  private: true,
  type: 'module',
  packageManager: 'yarn@4.0.0',
  scripts: { check: 'bun test test' },
});

test('package managerを判定できない理由を示し、installもapplyも変更前に止まる', async () => {
  await fixture({ ...files, 'package.json': unmanaged }, async (f) => {
    const inspect = async (diagnostic: string) => {
      const before = await snapshot(f.repo);
      const result = expectSuccess(run(f, [setup, 'inspect', '--repo', f.repo]));
      expect(object(result.stdout)).toMatchObject({
        packageManager: null,
        diagnostics: [diagnostic],
      });
      expect(await snapshot(f.repo)).toEqual(before);
    };
    const missing =
      'package managerを判定できません。package.jsonのpackageManagerかlockfileが必要です';
    await inspect(missing);
    const before = await snapshot(f.repo);
    const reason = `package managerを選択できません: ${missing}`;
    const installed = expectFailure(
      run(f, [setup, 'install', '--package', 'oxlint@1.89.0', '--repo', f.repo]),
    );
    expect(installed.output).toContain(reason);
    const applied = run(f, [
      setup,
      'apply',
      '--feedback-command',
      'bun run check:affected',
      '--repo',
      f.repo,
    ]);
    expect(applied.code, applied.output).not.toBe(0);
    expect(applied.output).toContain(reason);
    expect(await snapshot(f.repo)).toEqual(before);
    const path = join(f.repo, 'package.json');
    await writeFile(path, namelessManaged);
    await inspect('package.jsonのpackageManagerの値「@4.0.0」からpackage managerを読み取れません');
    await writeFile(path, yarnManaged);
    await inspect('yarnには対応していません。対応するのはbun・npm・pnpmです');
    await writeFile(path, files['package.json']);
    for (const [file, manager] of [
      ['package-lock.json', 'npm'],
      ['yarn.lock', 'yarn'],
      ['pnpm-lock.yaml', 'pnpm'],
    ] as const) {
      await writeFile(join(f.repo, file), '{}');
      await inspect(`package managerの指定が競合しています: bun, ${manager}`);
      await rm(join(f.repo, file));
    }
  });
});

function managedRepo(manager: string) {
  return {
    'package.json': JSON.stringify({
      packageManager: `${manager}@1.4.4`,
      devDependencies: { oxlint: '1.89.0' },
    }),
  };
}

for (const { manager, expectedArgs } of [
  { manager: 'bun', expectedArgs: ['add', '--dev', '--exact', 'fallow@3.34.1'] },
  { manager: 'npm', expectedArgs: ['install', '--save-dev', '--save-exact', 'fallow@3.34.1'] },
  { manager: 'pnpm', expectedArgs: ['add', '--save-dev', '--save-exact', 'fallow@3.34.1'] },
]) {
  test(`${manager}で不足依存だけを開発用の固定バージョンとして導入する`, async () => {
    await fixture(managedRepo(manager), async (f) => {
      const { log, env } = await fakePackageManager(f, manager);
      const result = run(
        f,
        [
          setup,
          'install',
          '--repo',
          f.repo,
          '--package',
          'oxlint@1.89.0',
          '--package',
          'fallow@3.34.1',
        ],
        env,
      );
      expect(result.code, result.output).toBe(0);
      expect(JSON.parse(await readFile(log, 'utf8'))).toEqual(expectedArgs);
    });
  });
}

test('導入後のdevDependenciesが指定した固定バージョンと違えば失敗する', async () => {
  await fixture(managedRepo('bun'), async (f) => {
    const { env } = await fakePackageManager(f, 'bun');
    const mismatch = run(f, [setup, 'install', '--repo', f.repo, '--package', 'oxfmt@0.1.0'], {
      ...env,
      INSTALL_WRONG: '1',
    });
    expect(mismatch.code, mismatch.output).not.toBe(0);
    expect(mismatch.output).toContain(
      '導入後のdevDependenciesが指定した固定バージョンと一致しません',
    );
  });
});

test('旧名の.feedback-loop.jsonだけがあれば、調査は移行の手順を示し、applyは変更前にその手順を示して止まる', async () => {
  const { '.rein.json': legacy, ...rest } = files;
  await fixture({ ...rest, '.feedback-loop.json': legacy }, async (f) => {
    const before = await snapshot(f.repo);
    const migration = 'https://github.com/thkt/rein/blob/main/CHANGELOG.md#060';
    const inspected = expectSuccess(run(f, [setup, 'inspect', '--repo', f.repo]));
    const { diagnostics } = object(inspected.stdout);
    assert(Array.isArray(diagnostics));
    expect(diagnostics.join('\n')).toContain(migration);
    for (const args of [
      ['apply', '--update'],
      ['apply', '--feedback-command', 'bun run check:affected'],
    ]) {
      expect(expectFailure(run(f, [setup, ...args, '--repo', f.repo])).output).toContain(migration);
    }
    expect(await snapshot(f.repo)).toEqual(before);
  });
});

test('verifyは全qualityとfeedbackが通ったときだけ未観測の入力を返す', async () => {
  await fixture({ ...files, 'note.txt': '未観測' }, async (f) => {
    apply(f);
    const verify = () => run(f, [setup, 'verify', '--repo', f.repo]);
    const result = expectSuccess(verify());
    const inspected = object(expectSuccess(run(f, [setup, 'inspect', '--repo', f.repo])).stdout);
    expect(inspected.runtime).toBe('bun@1.4.4');
    expect(inspected.reinRuntime).toEqual(object(result.stdout).reinRuntime);
    expect(inspected.reinRuntime).toEqual({
      rein: resolve(import.meta.dir, '../bin/rein'),
      bun: process.execPath,
      bunVersion: Bun.version,
    });
    expect(object(result.stdout).unreadInputs).toContain('note.txt');
    expect(result.stderr).not.toContain('ASSURANCE_RAN');
    commitFixture(f.repo, '導入');
    expect(expectSuccess(verify()).stdout).toBe(result.stdout);
    await writeFile(join(f.repo, 'scripts/probe.ts'), 'process.exit(1);');
    expect(expectFailure(verify()).stdout).toBe('');
    await writeFile(join(f.repo, 'scripts/probe.ts'), '');
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 99;');
    expect(expectFailure(verify()).stdout).toBe('');
  });
});

test('共有版のverifyは対象のローカル版が代わりに起動したら実行先を示して止まる', async () => {
  await fixture(files, async (f) => {
    apply(f);
    const local = join(f.repo, 'node_modules/rein');
    for (const name of ['bin', 'src']) {
      await cp(resolve(import.meta.dir, '..', name), join(local, name), { recursive: true });
    }
    const bin = join(f.repo, 'node_modules/.bin');
    await mkdir(bin);
    await symlink('../rein/bin/rein', join(bin, 'rein'));
    const result = expectFailure(run(f, [setup, 'verify', '--repo', f.repo]));
    expect(result.stderr).toContain('check:classification');
    expect(result.stderr).toContain(join(local, 'bin/rein'));
    expect(result.stdout).toBe('');
  });
});

test('verifyは同じ実行先でもfeedbackに別のBunの版の記録が混ざれば拒否する', async () => {
  await fixture(files, async (f) => {
    await writeFile(
      join(f.repo, 'other-version.ts'),
      `import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
const key = createHash('sha256').update(process.cwd()).digest('hex');
const dir = join(process.env.REIN_VERIFY_RUNTIME_DIR, key, 'affected');
const actual = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8'));
writeFileSync(join(dir, 'other'), JSON.stringify({ ...actual, bunVersion: 'different' }));`,
    );
    expectSuccess(applyFeedback(f, 'bun run check:affected && bun other-version.ts'));
    const result = expectFailure(run(f, [setup, 'verify', '--repo', f.repo]));
    expect(result.stderr).toContain('check:feedback');
    expect(result.stderr).toContain('different');
    expect(result.stdout).toBe('');
  });
});

test('verifyはfeedbackで旧版と共有版のaffectedが混在しても旧版を検出する', async () => {
  await fixture(files, async (f) => {
    await writeFile(
      join(f.repo, 'legacy.ts'),
      `import { mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
const key = createHash('sha256').update(process.cwd()).digest('hex');
mkdirSync(process.env.REIN_VERIFY_DIR + '/' + key + '/affected', { recursive: true });`,
    );
    expectSuccess(applyFeedback(f, 'bun legacy.ts && bun run check:affected'));
    const result = expectFailure(run(f, [setup, 'verify', '--repo', f.repo]));
    expect(result.stderr).toContain('check:feedback');
    expect(result.stderr).toContain('旧版');
  });
});

test('共有CLIは対象のlintと型検査を順に実行し、失敗したら関連テストを始めない', async () => {
  const pkg = {
    packageManager: 'bun@1.5.0',
    scripts: {
      lint: 'bun scripts/lint.ts',
      typecheck: 'bun scripts/types.ts',
    },
  };
  await fixture(
    {
      ...files,
      'package.json': JSON.stringify(pkg),
      '.rein.json': JSON.stringify({ ...config, mutation: false }),
      'scripts/lint.ts': "console.log('PROJECT_LINT'); if(process.env.BAD_LINT) process.exit(1);",
      'scripts/types.ts':
        "console.log('PROJECT_TYPES'); if(process.env.BAD_TYPES) process.exit(1);",
    },
    async (f) => {
      expectSuccess(
        applyFeedback(f, 'bun run lint && bun run typecheck && bun run check:affected'),
      );
      const installed = object(await readFile(join(f.repo, 'package.json'), 'utf8'));
      expect(installed).toEqual({
        ...pkg,
        scripts: {
          ...pkg.scripts,
          'check:classification': 'rein classification',
          'check:affected': 'rein affected',
          'check:feedback': 'bun run lint && bun run typecheck && bun run check:affected',
        },
      });
      const feedback = (env: NodeJS.ProcessEnv) =>
        run(f, ['run', 'check:feedback'], { ...env, REIN_FULL: '1' });
      const lint = expectFailure(feedback({ BAD_LINT: '1' }));
      expect(lint.output).toContain('PROJECT_LINT');
      expect(lint.output).not.toContain('PROJECT_TYPES');
      const types = expectFailure(feedback({ BAD_TYPES: '1' }));
      expect(types.output).toContain('PROJECT_TYPES');
      expect(types.output).not.toContain('QUALITY_A');
      expect(expectSuccess(feedback({})).output).toContain('QUALITY_A');
    },
  );
});

test('verifyは必要な検査を省いた終了0を、分類・関連実行・feedbackの各段で拒否する', async () => {
  await fixture(files, async (original) => {
    apply(original);
    const installed = await readFile(join(original.repo, 'package.json'), 'utf8');
    for (const [script, command] of [
      ['check:classification', 'true'],
      ['check:affected', 'true'],
      ['check:feedback', 'touch untracked.txt && REIN_FULL= bun run check:affected'],
      ['check:feedback', 'git diff --check'],
      ['check:feedback', 'bun run check:classification'],
      ['check:feedback', 'REIN_FULL= bun run check:affected'],
    ] as const) {
      const f = { ...original, repo: join(original.repo, '..', 'verify') };
      await cp(original.repo, f.repo, { recursive: true });
      const path = join(f.repo, 'package.json');
      const pkg = object(installed);
      assert(isRecord(pkg.scripts));
      pkg.scripts[script] = command;
      await writeFile(path, JSON.stringify(pkg));
      commitFixture(f.repo, '導入');
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
      const result = expectFailure(run(f, [setup, 'verify', '--repo', f.repo]));
      expect(result.stdout).toBe('');
      expect(result.stderr, command).toContain(`${script}は終了0`);
      await rm(f.repo, { recursive: true });
    }
  });
});

test('verifyは出力を捨てる別のscriptを経由しても全qualityの成功を確認できる', async () => {
  await fixture(files, async (f) => {
    expectSuccess(applyFeedback(f, 'bun run check:affected > /dev/null'));
    expectSuccess(run(f, [setup, 'verify', '--repo', f.repo]));
  });
});

test('toolsは公開期限以内の安定版だけを新しい版から返し、候補なしや日時不明では止まる', async () => {
  await fixture(files, async (f) => {
    const path = join(f.signalsOutsideRepo, 'time.json');
    const before = '2026-10-01T00:00:00Z';
    const tools = (limit = before) =>
      run(f, [setup, 'tools', '--repo', f.repo, '--published', path, '--before', limit]);
    const published = {
      '1.9.0': before,
      '1.10.0': before,
      '2.0.0-rc.1': before,
      '2.0.0': '2026-10-01T00:00:01Z',
      modified: before,
    };
    await writeFile(path, JSON.stringify(published));
    const result = expectSuccess(tools());
    expect(object(result.stdout).versions).toEqual(['1.10.0', '1.9.0']);
    expect(expectSuccess(tools()).stdout).toBe(result.stdout);
    expectFailure(tools('2026-09-30T23:59:59Z'));
    expectFailure(tools('x'));
    await writeFile(path, JSON.stringify({ ...published, '1.10.1': 'unknown' }));
    expectFailure(tools());
  });
});

async function codexVerifier(f: Fixture) {
  apply(f);
  const command = join(f.signalsOutsideRepo, 'codex');
  const marker = join(f.signalsOutsideRepo, 'started');
  await writeFile(
    command,
    `#!${process.execPath}
import {writeFileSync} from 'node:fs';
writeFileSync(process.env.MARKER, '');
if (process.argv[2] !== 'app-server') process.exit(1);
for await (const line of console) {
  const {id, method, params} = JSON.parse(line);
  if (method === 'initialized') continue;
  const cwd = process.cwd();
  if (method !== 'initialize' && params.cwds[0] !== cwd) process.exit(1);
  const {hooks, plugin} = JSON.parse(process.env.RESPONSE);
  const results = {
    initialize: {},
    'hooks/list': {data: [{cwd, hooks, errors: []}]},
    'plugin/list': {marketplaces: [{plugins: [plugin]}]},
  };
  console.log(JSON.stringify({method: 'notification'}));
  console.log(JSON.stringify({id, result: results[method]}));
}`,
    { mode: 0o755 },
  );
  return {
    marker,
    verify: (hooks: unknown, plugin?: unknown, options = ['--codex']) =>
      run(f, [setup, 'verify', '--repo', f.repo, ...options], {
        PATH: f.signalsOutsideRepo + ':' + baseEnv(f).PATH,
        MARKER: marker,
        RESPONSE: JSON.stringify({ hooks, plugin }),
      }),
  };
}

test('verify --codexはcommit前後の承認と更新後の再承認を個別に再確認する', async () => {
  await fixture(files, async (f) => {
    const { verify } = await codexVerifier(f);
    const pending = { ...post, trustStatus: 'untrusted' };
    const both = expectFailure(verify([{ ...pre, trustStatus: 'untrusted' }, pending]));
    expect(both.stdout).toContain('commit前の検査は動きません');
    expect(both.stdout).toContain('commit後の検査は動きません');
    const partial = expectFailure(verify([pre, pending, { ...post, pluginId: 'other@rein' }]));
    expect(partial.stdout).not.toContain('commit前の検査は動きません');
    expect(partial.stdout).toContain('/hooks');
    expect(partial.stdout).toContain('Review hooks');
    expect(object(partial.stdout)).toMatchObject({
      projectPassed: true,
      codexHooks: {
        PreToolUse: { enabled: true, trustStatus: 'trusted' },
        PostToolUse: { enabled: true, trustStatus: 'untrusted' },
      },
    });
    expect(object(expectSuccess(verify([pre, post])).stdout).projectPassed).toBe(true);
    expect(expectFailure(verify([{ ...pre, trustStatus: 'modified' }, post])).stdout).toContain(
      '再承認',
    );
    expect(expectFailure(verify([pre, { ...post, enabled: false }])).stdout).toContain('無効');
    await writeFile(join(f.repo, 'scripts/probe.ts'), 'process.exit(1);');
    expect(object(expectFailure(verify([pre, post])).stdout)).toMatchObject({
      projectPassed: false,
      codexHooks: { ready: true },
    });
  });
});

test('verify --codexは未導入・無効・未検出・取得不能を区別する', async () => {
  await fixture(files, async (f) => {
    const { verify } = await codexVerifier(f);
    const installed = { id: 'rein@rein', installed: true, enabled: true };
    const other = [
      { ...pre, pluginId: 'other@rein' },
      { ...post, pluginId: 'other@rein' },
    ];
    expect(
      expectFailure(verify(other, { ...installed, installed: false, enabled: false })).stdout,
    ).toContain('未導入');
    expect(expectFailure(verify([], { ...installed, enabled: false })).stdout).toContain('無効');
    expect(expectFailure(verify([pre], installed)).stdout).toContain('未検出');
    for (const result of [
      verify([], { ...installed, id: 'other@rein' }),
      verify(null, installed),
    ]) {
      expect(expectFailure(result).stdout).toContain('取得不能');
      expect(result.stdout).not.toMatch(/未導入|未承認|Review hooks/);
    }
  });
});

test('verifyは対象外またはcommitHookがfalseならCodexを起動せずプロジェクトだけを検査する', async () => {
  await fixture(files, async (f) => {
    const { verify, marker } = await codexVerifier(f);
    expectSuccess(verify([], undefined, []));
    await writeConfig(f, { ...config, commitHook: false });
    const result = expectSuccess(verify([]));
    expect(result.stdout).not.toContain('codexHooks');
    await writeFile(join(f.repo, 'scripts/probe.ts'), 'process.exit(1);');
    expectFailure(verify([]));
    expect(existsSync(marker)).toBe(false);
  });
});
