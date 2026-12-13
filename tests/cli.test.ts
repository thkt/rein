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
import { readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mutatorVersion, useGeneratedSkill } from './support/rein-skill.ts';
import { isRecord } from './support/json.ts';
import { verifiedPath } from '../src/records.ts';
import { baseEnv, commitFixture, fixture, header } from './support/runner-affected.ts';
import type { Fixture } from './support/runner-affected.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();
useGeneratedSkill();

function object(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  assert(isRecord(parsed));
  return parsed;
}

function installedRuntimeBypassingScripts(operation: string) {
  return ['--no-env-file', 'scripts/rein/runtime.mjs', operation];
}

for (const [operation, args, option, value, trailing] of [
  ['inspect', ['inspect'], '--feedback-command', 'x', []],
  ['inspect', ['inspect'], '--package', 'oxlint@1.89.0', []],
  ['install', ['install', '--package', 'oxlint@1.89.0'], '--feedback-command', 'x', []],
  [
    'apply',
    ['apply', '--feedback-command', 'bun run check:affected'],
    '--package',
    'oxlint@1.89.0',
    [],
  ],
  [
    'apply',
    ['apply', '--feedback-command', 'bun run check:affected'],
    '--check-command',
    'bun run check',
    [],
  ],
  ['apply --update', ['apply', '--update'], '--package', 'oxlint@1.89.0', []],
  ['compare-tests', ['compare-tests'], '--feedback-command', 'x', ['--', 'bun', 'test', './test']],
  [
    'compare-tests',
    ['compare-tests'],
    '--package',
    'oxlint@1.89.0',
    ['--', 'bun', 'test', './test'],
  ],
] as const) {
  test(`setupの${operation}は無関係な${option}を変更前に拒否する`, async () => {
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
        const result = expectFailure(
          run(f, [setup, ...args, '--repo', f.repo, option, value, ...trailing]),
        );
        expect(result.stderr).toContain(`${operation}では${option}を指定できません`);
        expect(await snapshot(f.repo)).toEqual(before);
      },
    );
  });
}

for (const { args, diagnostic } of [
  { args: ['install'], diagnostic: '--package NAME@固定バージョンを指定してください' },
  { args: ['apply'], diagnostic: '--feedback-commandに診断用コマンドを指定してください' },
  { args: ['inspect', '--'], diagnostic: 'inspectでは--を指定できません' },
  {
    args: ['install', '--package', 'oxlint@1.89.0', '--'],
    diagnostic: 'installでは--を指定できません',
  },
  {
    args: ['apply', '--feedback-command', 'x', '--'],
    diagnostic: 'applyでは--を指定できません',
  },
  { args: ['apply', '--update', '--'], diagnostic: 'apply --updateでは--を指定できません' },
  { args: ['compare-tests'], diagnostic: '--の後にbun testのargvが必要です' },
  { args: ['compare-tests', '--', 'node', 'test'], diagnostic: '--の後にbun testのargvが必要です' },
  { args: ['inspect', '--repo', '/duplicate'], diagnostic: '--repoが重複しています' },
  {
    args: ['apply', '--feedback-command', 'x', '--feedback-command', 'y'],
    diagnostic: '--feedback-commandが重複しています',
  },
  { args: ['inspect', '--update'], diagnostic: 'inspectでは--updateを指定できません' },
  { args: ['inspect', '--unknown'], diagnostic: 'inspectでは--unknownを指定できません' },
  {
    args: ['unknown'],
    diagnostic:
      '操作はinspect・install・apply・compare-tests・test-targets・unread-inputs・verify・toolsです',
  },
  {
    args: ['update'],
    diagnostic:
      '操作はinspect・install・apply・compare-tests・test-targets・unread-inputs・verify・toolsです',
  },
  { args: ['inspect', ''], diagnostic: '空の引数は指定できません' },
  { args: ['inspect', '--', '-h'], diagnostic: 'inspectでは--を指定できません' },
  {
    args: ['apply', '--feedback-command', '--update'],
    diagnostic: 'apply --updateでは--feedback-commandを指定できません',
  },
]) {
  test(`setupは${args.join(' ')}を診断付きで変更前に拒否する`, async () => {
    await fixture(files, async (f) => {
      const before = await snapshot(f.repo);
      const [operation = '', ...options] = args;
      const result = expectFailure(run(f, [setup, operation, '--repo', f.repo, ...options]));
      expect(result.stderr).toContain(diagnostic);
      expect(await snapshot(f.repo)).toEqual(before);
    });
  });
}

for (const args of [[], ['--repo', 'relative']]) {
  test(`setupは絶対パスのrepoがない${args.join(' ')}を拒否する`, async () => {
    await fixture(files, async (f) => {
      const before = await snapshot(f.repo);
      const result = expectFailure(run(f, [setup, 'inspect', ...args]));
      expect(result.stderr).toContain('--repoにpackage.jsonがあるディレクトリの絶対パスが必要です');
      expect(await snapshot(f.repo)).toEqual(before);
    });
  });
}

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

test('installは導入済みと同じ固定バージョンなら、package.jsonを変更しない', async () => {
  await fixture(pinnedOxlint, async (f) => {
    const before = await snapshot(f.repo);
    expectSuccess(run(f, [setup, 'install', '--repo', f.repo, '--package', 'oxlint@1.89.0']));
    expect(await snapshot(f.repo)).toEqual(before);
  });
});

for (const { requested, diagnostic } of [
  { requested: 'oxlint@1.90.0', diagnostic: '既存のバージョンを置換しません: oxlint=1.89.0' },
  {
    requested: 'fallow@latest',
    diagnostic: '自動導入はoxlint・oxfmt・fallowの固定バージョンだけに対応します: fallow@latest',
  },
]) {
  test(`installは${requested}を変更前に拒否する`, async () => {
    await fixture(pinnedOxlint, async (f) => {
      const before = await snapshot(f.repo);
      const result = expectFailure(
        run(f, [setup, 'install', '--repo', f.repo, '--package', requested]),
      );
      expect(result.output).toContain(`setup-rein未完了: ${diagnostic}`);
      expect(await snapshot(f.repo)).toEqual(before);
    });
  });
}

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

test('分類検査は成功すると件数だけを表示し、パスの一覧を出す呼び方を案内する', async () => {
  await fixture(files, async (f) => {
    apply(f);
    const counted = expectSuccess(run(f, ['run', 'check:classification']));
    expect(counted.stdout).toContain(
      '分類: all 3件、quality 2件、assurance 1件（パスの一覧: bun run check:classification --json）',
    );
    expect(counted.stdout).not.toContain('test/a.test.ts');
  });
});

for (const { args, when } of [
  { args: ['--json'], when: '--jsonだけを渡す' },
  { args: ['--', '--json'], when: 'pnpmがscript名の後に書いた--をそのまま渡す' },
  { args: ['--json', '--json'], when: 'scriptに書いた--jsonへ実行時の--jsonが重なる' },
]) {
  test(`分類検査は引数「${args.join(' ')}」（${when}）で、件数の代わりにパスの一覧をJSONで出し、再実行の案内にも--jsonを含める`, async () => {
    await fixture(files, async (f) => {
      apply(f);
      const listed = expectSuccess(run(f, ['scripts/rein/runtime.mjs', 'classification', ...args]));
      expect(JSON.parse(listed.stdout)).toEqual(cliClassification);
      expect(listed.stderr).toContain('再実行: bun run check:classification --json\n');
    });
  });
}

for (const args of [['--', 'value'], ['--json', 'value'], ['--json=true']]) {
  test(`分類検査は--json以外の引数「${args.join(' ')}」を診断付きで拒否し、収集とテストへ進まない`, async () => {
    await fixture(files, async (f) => {
      apply(f);
      await writeFile(join(f.repo, 'scripts/collect.ts'), "throw new Error('COLLECT_RAN');\n");
      const before = await snapshot(f.repo);
      const result = expectFailure(run(f, ['scripts/rein/runtime.mjs', 'classification', ...args]));
      expect(result.stderr).toContain(`classificationの指定は--jsonだけです: ${args.join(' ')}`);
      expect(result.stdout).toBe('');
      expectOutputNotToContain(result, 'COLLECT_RAN', 'QUALITY_A');
      expect(await snapshot(f.repo)).toEqual(before);
    });
  });
}

const duplicateAssurance = {
  ...config,
  assurance: ['test/assurance.test.ts', 'test/assurance.test.ts'],
};
const legacyAssurance = {
  ...config,
  assurance: [{ path: 'test/assurance.test.ts', reason: '中断時の復旧' }],
};

for (const { scenario, command, changed, diagnostic, because } of [
  {
    scenario: 'duplicate',
    command: 'check:classification',
    changed: duplicateAssurance,
    diagnostic: 'assurance指定が重複しています',
  },
  {
    scenario: 'duplicate',
    command: 'check:affected',
    changed: duplicateAssurance,
    diagnostic: 'assurance指定が重複しています',
    because: '設定の検査は分類検査と同じ処理を通り、関連実行でもテストへ進まない',
  },
  {
    scenario: 'outside',
    command: 'check:classification',
    changed: { ...config, assurance: ['src/input.ts'] },
    diagnostic: 'assuranceに存在しないテストか集合外の指定があります',
  },
  {
    scenario: 'legacy-assurance',
    command: 'check:classification',
    changed: legacyAssurance,
    diagnostic: 'assuranceは空でない文字列の配列で指定してください',
  },
  {
    scenario: 'dependency-outside',
    command: 'check:classification',
    changed: {
      ...config,
      dependencies: [{ inputs: ['data/*.json'], tests: ['test/a.test.ts', 'test/gone.test.ts'] }],
    },
    diagnostic: '依存対応に集合外のテストがあります',
    because: '集合内のテストと並べても、集合外のテストが1つあれば拒否する',
  },
]) {
  const reason = because === undefined ? '' : `（${because}）`;
  test(`導入後の${scenario}は${command}で拒否する${reason}`, async () => {
    await fixture(files, async (f) => {
      apply(f);
      await writeConfig(f, changed);
      const before = await snapshot(f.repo);
      const result = expectFailure(run(f, ['run', command]));
      expect(result.output).toContain(`rein未完了: ${diagnostic}`);
      expectOutputNotToContain(result, 'QUALITY_A', 'ASSURANCE_RAN');
      expect(await snapshot(f.repo)).toEqual(before);
    });
  });
}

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
  expect(existsSync(join(f.repo, 'scripts/rein/runtime.mjs'))).toBe(true);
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

for (const { scenario, changed, packageJson, diagnostic } of [
  {
    scenario: 'duplicate',
    changed: duplicateAssurance,
    packageJson: files['package.json'],
    diagnostic: 'assurance指定が重複しています',
  },
  {
    scenario: 'legacy-assurance',
    changed: legacyAssurance,
    packageJson: files['package.json'],
    diagnostic: 'assuranceは空でない文字列の配列で指定してください',
  },
  {
    scenario: 'command-conflict',
    changed: config,
    packageJson: JSON.stringify({
      private: true,
      type: 'module',
      packageManager: 'bun@1.4.4',
      scripts: {
        check: 'bun test test',
        'lint:fix': 'echo explicit-fix',
        'check:affected': 'echo local-command',
      },
    }),
    diagnostic: '既存コマンドと衝突しています',
  },
]) {
  test(`applyは${scenario}を配置前に拒否する`, async () => {
    await fixture(files, async (f) => {
      await writeConfig(f, changed);
      await writeFile(join(f.repo, 'package.json'), packageJson);
      const before = await snapshot(f.repo);
      const result = expectFailure(applyFeedback(f, 'bun scripts/probe.ts', run));
      expect(result.output).toContain(diagnostic);
      expect(await snapshot(f.repo)).toEqual(before);
    });
  });
}

test('applyは生成するコマンドを包んだ既存scriptを保持し、包んだ環境でテストを実行する', async () => {
  const wrapped = {
    'check:affected': 'env FEEDBACK_WRAPPED=1 bun --no-env-file scripts/rein/runtime.mjs affected',
    'check:classification':
      'env FEEDBACK_WRAPPED=1 bun --no-env-file scripts/rein/runtime.mjs classification',
    mutation: 'env FEEDBACK_WRAPPED=1 bun --no-env-file scripts/rein/runtime.mjs mutation',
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

for (const { invalid, because } of [
  { invalid: 'false', because: '文字列はbooleanでない' },
  { invalid: null, because: 'nullは既定値のtrueへ置き換わらず、booleanでない値として扱う' },
]) {
  test(`allowSkippedが${JSON.stringify(invalid)}なら配置前に拒否する（${because}）`, async () => {
    await fixture(files, async (f) => {
      const changed = { ...config, allowSkipped: invalid };
      await writeConfig(f, changed);
      const before = await snapshot(f.repo);
      const result = expectFailure(applyFeedback(f, 'bun scripts/probe.ts', run));
      expect(result.output).toContain('setup-rein未完了: allowSkippedはbooleanです');
      expect(await snapshot(f.repo)).toEqual(before);
    });
  });
}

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
      expect(existsSync(join(f.repo, 'scripts/rein/runtime.mjs'))).toBe(true);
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
      const found = [...result.output.matchAll(/再実行: ([^\r\n]+)/g)].map((match) => match[1]);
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

    const runtime = 'scripts/rein/runtime.mjs';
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
      run(f, ['scripts/rein/runtime.mjs', 'classification']),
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

for (const { situation, repo, diagnostic } of [
  {
    situation: 'bunの指定とpackage-lock.jsonが競合する',
    repo: { ...files, 'package-lock.json': '{}' },
    diagnostic: 'package managerの指定が競合しています: bun, npm',
  },
  {
    situation: 'bunの指定とyarn.lockが競合する',
    repo: { ...files, 'yarn.lock': '{}' },
    diagnostic: 'package managerの指定が競合しています: bun, yarn',
  },
  {
    situation: 'bunの指定とpnpm-lock.yamlが競合する',
    repo: { ...files, 'pnpm-lock.yaml': '{}' },
    diagnostic: 'package managerの指定が競合しています: bun, pnpm',
  },
  {
    situation: '対応していないyarnを指定している',
    repo: { ...files, 'package.json': yarnManaged },
    diagnostic: 'yarnには対応していません。対応するのはbun・npm・pnpmです',
  },
  {
    situation: 'packageManagerの値に名前がない',
    repo: { ...files, 'package.json': namelessManaged },
    diagnostic: 'package.jsonのpackageManagerの値「@4.0.0」からpackage managerを読み取れません',
  },
  {
    situation: 'packageManagerもlockfileもない',
    repo: { ...files, 'package.json': unmanaged },
    diagnostic: 'package managerを判定できません。package.jsonのpackageManagerかlockfileが必要です',
  },
]) {
  test(`${situation}と、調査で理由を示す`, async () => {
    await fixture(repo, async (f) => {
      const before = await snapshot(f.repo);
      const inspected = expectSuccess(run(f, [setup, 'inspect', '--repo', f.repo]));
      expect(object(inspected.stdout)).toMatchObject({
        packageManager: null,
        diagnostics: [diagnostic],
      });
      expect(await snapshot(f.repo)).toEqual(before);
    });
  });
}

test('package managerを判定できなければ、installとapplyは調査と同じ理由で変更前に止まる', async () => {
  await fixture({ ...files, 'package.json': unmanaged }, async (f) => {
    const before = await snapshot(f.repo);
    const oneReasonOfThoseCheckedByInspectTable =
      'package managerを選択できません: package managerを判定できません。package.jsonのpackageManagerかlockfileが必要です';
    const installed = expectFailure(
      run(f, [setup, 'install', '--package', 'oxlint@1.89.0', '--repo', f.repo]),
    );
    expect(installed.output).toContain(oneReasonOfThoseCheckedByInspectTable);
    const applied = run(f, [
      setup,
      'apply',
      '--feedback-command',
      'bun run check:affected',
      '--repo',
      f.repo,
    ]);
    expect(applied.code, applied.output).not.toBe(0);
    expect(applied.output).toContain(oneReasonOfThoseCheckedByInspectTable);
    expect(await snapshot(f.repo)).toEqual(before);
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

for (const [script, command] of [
  ['check:classification', 'true'],
  ['check:affected', 'true'],
  ['check:feedback', 'touch untracked.txt && REIN_FULL= bun run check:affected'],
  ['check:feedback', 'git diff --check'],
  ['check:feedback', 'bun run check:classification'],
  ['check:feedback', 'REIN_FULL= bun run check:affected'],
] as const) {
  test(`verifyは${script}が「${command}」で成功しても必要な検査が完了しなければ拒否する`, async () => {
    await fixture(files, async (f) => {
      apply(f);
      const path = join(f.repo, 'package.json');
      const pkg = object(await readFile(path, 'utf8'));
      assert(isRecord(pkg.scripts));
      pkg.scripts[script] = command;
      await writeFile(path, JSON.stringify(pkg));
      commitFixture(f.repo, '導入');
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
      const result = expectFailure(run(f, [setup, 'verify', '--repo', f.repo]));
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain(`${script}は終了0`);
    });
  });
}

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
