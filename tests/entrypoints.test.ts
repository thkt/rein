import { expectOutputToContain, expectOutputNotToContain } from './support/command-output.ts';
import {
  vitestConfig as createVitestConfig,
  vitestModules,
  vitestHeader,
} from './support/vitest.ts';
import { mutatorVersion, useGeneratedSkill } from './support/rein-skill.ts';
import {
  applyFeedback,
  applyWithProbe as apply,
  cliConfig as config,
  cliFiles as files,
  runSetup as run,
  snapshot,
} from './support/rein-batch.ts';
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { baseEnv, commitFixture, fixture, git, header } from './support/runner-affected.ts';
import { verifiedPath } from '../src/records.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';

useGeneratedSkill();

for (const [manager, runner] of [
  ['bun', 'bun'],
  ['npm', 'vitest'],
  ['npm', 'bun'],
  ['bun', 'vitest'],
] as const) {
  test(`生成入口は${manager}管理・${runner} runnerに対応する再実行方法を案内する`, async () => {
    const otherManager = manager === 'bun' ? 'npm' : 'bun';
    const packageManager = manager === 'bun' ? 'bun@1.4.4' : 'npm@11.0.0';
    const runnerConfig = runner === 'bun' ? config : createVitestConfig(config);
    const testHeader = runner === 'bun' ? header : vitestHeader;
    const targetConfig = {
      ...runnerConfig,
      runner,
      prepare: [process.execPath, 'scripts/prepare.ts'],
    };
    await fixture(
      {
        ...files,
        'package.json': JSON.stringify({
          private: true,
          type: 'module',
          packageManager,
          scripts: { check: 'echo existing' },
          devDependencies: { '@mizchi/mutator': mutatorVersion },
        }),
        '.rein.json': JSON.stringify(targetConfig),
        'scripts/prepare.ts': "console.log('PREPARE_RAN');\n",
        '.gitignore': 'node_modules\n',
        'test/a.test.ts': `${testHeader}test('a', () => { console.log('QUALITY_A'); expect(1).toBe(1); });\n`,
        'test/b.test.ts': `${testHeader}test('b', () => { console.log('QUALITY_B'); expect(1).toBe(1); });\n`,
        'test/assurance.test.ts': `${testHeader}test('cleanup', () => { console.log('ASSURANCE_RAN'); expect(1).toBe(1); });\n`,
      },
      async (f) => {
        await symlink(vitestModules, join(f.repo, 'node_modules'));
        expectSuccess(applyFeedback(f, `${manager} run check:affected`, run));
        const runScript = (script: string) => {
          const result = spawnSync(manager, ['run', script], {
            cwd: f.repo,
            encoding: 'utf8',
            timeout: 30000,
            env: baseEnv(f),
          });
          expect(result.error).toBeUndefined();
          expect(result.signal).toBeNull();
          const output = result.stdout + result.stderr;
          expect(result.status, output).toBe(0);
          return output;
        };
        const classified = runScript('check:classification');
        expect(classified).toContain(`再実行: ${manager} run check:classification`);
        expect(classified).not.toContain(`再実行: ${otherManager} run`);
        const separatorAfterWhichNpmPassesArgsToScript = manager === 'npm' ? ' --' : '';
        const guidedListing = `${manager} run check:classification${separatorAfterWhichNpmPassesArgsToScript} --json`;
        expect(classified).toContain(
          `分類: all 3件、quality 2件、assurance 1件（パスの一覧: ${guidedListing}）`,
        );
        const listedAsGuided = spawnSync('/bin/sh', ['-c', guidedListing], {
          cwd: f.repo,
          encoding: 'utf8',
          timeout: 30000,
          env: baseEnv(f),
        });
        expect(listedAsGuided.status, listedAsGuided.stdout + listedAsGuided.stderr).toBe(0);
        const jsonAfterScriptEchoedByPackageManager = listedAsGuided.stdout.slice(
          listedAsGuided.stdout.indexOf('{'),
        );
        expect(JSON.parse(jsonAfterScriptEchoedByPackageManager)).toMatchObject({
          assurance: ['test/assurance.test.ts'],
        });
        const affected = runScript('check:affected');
        expect(affected).toContain(`再実行: ${manager} run check:affected`);
        expect(affected).not.toContain(`再実行: ${otherManager} run`);
        expect(affected).toContain('PREPARE_RAN');
        expect(affected).toContain('QUALITY_A');
        expect(affected).toContain('quality選択: 2');
      },
    );
  });
}

test('生成入口は準備を一度だけ完了してからテストを実行し、準備失敗を伝える', async () => {
  await fixture(
    {
      ...files,
      '.rein.json': JSON.stringify({
        ...config,
        prepare: [process.execPath, '--no-env-file', 'scripts/prepare.ts'],
      }),
      'scripts/prepare.ts': `import { appendFileSync, writeFileSync } from 'node:fs';
appendFileSync(process.env.PREPARE_LOG!, 'prepare\\n');
if (process.env.PREPARE_FAIL === '1') {
  console.error('PREPARE_DIAGNOSTIC: fixed dependencies or Python syntax; rerun: bun run check:feedback');
  process.exit(9);
}
writeFileSync(process.env.PREPARE_READY!, 'ready');
`,
      'test/a.test.ts':
        header +
        `import { appendFileSync, readFileSync } from 'node:fs';
test('prepared', () => {
  expect(readFileSync(process.env.PREPARE_READY!, 'utf8')).toBe('ready');
  appendFileSync(process.env.PREPARE_LOG!, 'test\\n');
  console.log('PREPARED_QUALITY');
});
`,
    },
    async (f) => {
      const log = join(f.signalsOutsideRepo, 'prepare.log');
      const ready = join(f.signalsOutsideRepo, 'ready');
      const env = { PREPARE_LOG: log, PREPARE_READY: ready };
      await writeFile(log, '');
      apply(f);
      expectSuccess(run(f, ['run', 'check:classification'], env));
      expect(await readFile(log, 'utf8')).toBe('');
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
      const feedback = async (prepareFail: string) => {
        await writeFile(log, '');
        await writeFile(ready, 'not ready');
        await rm(verifiedPath(f.repo), { force: true });
        return run(f, ['run', 'check:feedback'], { ...env, PREPARE_FAIL: prepareFail });
      };

      const prepared = expectSuccess(await feedback('0'));
      expectOutputToContain(prepared, 'PREPARED_QUALITY', 'QUALITY_B');
      expect(await readFile(log, 'utf8')).toBe('prepare\ntest\n');

      const failed = await feedback('1');
      expect(failed.code, failed.output).toBe(1);
      expectOutputToContain(failed, 'PREPARE_DIAGNOSTIC', 'rerun: bun run check:feedback');
      expectOutputNotToContain(failed, 'PREPARED_QUALITY', 'QUALITY_B');
      expect(await readFile(log, 'utf8')).toBe('prepare\n');

      const preparedAgainAfterFailure = expectSuccess(await feedback('0'));
      expectOutputToContain(preparedAgainAfterFailure, 'PREPARED_QUALITY', 'QUALITY_B');
      expect(await readFile(log, 'utf8')).toBe('prepare\ntest\n');
    },
  );
});

test('生成入口は、最初の全件実行で依存記録を作った後に、新規qualityを収集し、未知入力を既知依存と混ぜても全qualityへ広げる', async () => {
  await fixture(files, async (f) => {
    apply(f);
    commitFixture(f.repo, 'configured');
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
    expectSuccess(run(f, ['run', 'check:affected']));
    await writeFile(
      join(f.repo, 'test/new.test.ts'),
      header + "test('new', () => { console.log('NEW_QUALITY'); expect(1).toBe(1); });\n",
    );
    await writeFile(join(f.repo, 'unknown.txt'), 'unmapped input');
    const mixed = expectSuccess(run(f, ['run', 'check:affected']));
    expect(mixed.stdout.split('\n')).toContain('quality全件の理由: 未追跡: unknown.txt');
    expectOutputToContain(mixed, 'QUALITY_A', 'QUALITY_B', 'NEW_QUALITY');
    expect(mixed.output).not.toContain('ASSURANCE_RAN');
  });
});

for (const { scenario, command, source, wholeDiagnosticLine, because } of [
  {
    scenario: '失敗',
    command: 'check:classification',
    source: "console.error('COLLECTION_FAILURE'); process.exit(7);\n",
    wholeDiagnosticLine: /^COLLECTION_FAILURE$[\s\S]*^rein未完了: 検査失敗または取消: 7$/m,
  },
  {
    scenario: '失敗',
    command: 'check:affected',
    source: "console.error('COLLECTION_FAILURE'); process.exit(7);\n",
    wholeDiagnosticLine: /^COLLECTION_FAILURE$[\s\S]*^rein未完了: 検査失敗または取消: 7$/m,
  },
  {
    scenario: 'JSONでない出力',
    command: 'check:classification',
    source: "console.log('not JSON');\n",
    wholeDiagnosticLine:
      /^rein未完了: 収集用コマンドの標準出力をJSONとして読めません。標準出力にはJSONの文字列配列だけを出し、診断は標準エラーへ出してください。理由: .+。標準出力の先頭: "not JSON\\n"$/m,
  },
  {
    scenario: '空の出力',
    command: 'check:classification',
    source: '\n',
    wholeDiagnosticLine:
      /^rein未完了: 収集用コマンドの標準出力をJSONとして読めません。.+。標準出力の先頭: ""$/m,
  },
  {
    scenario: '長い出力',
    because: '標準出力は、先頭と末尾の200文字だけを表示する。理由も200文字までにする',
    command: 'check:classification',
    source: "console.log('x'.repeat(200) + 'MIDDLE'.repeat(100) + 'y'.repeat(199));\n",
    wholeDiagnosticLine:
      /^rein未完了: 収集用コマンドの標準出力をJSONとして読めません。標準出力にはJSONの文字列配列だけを出し、診断は標準エラーへ出してください。理由: [^\n]{1,200}。標準出力の先頭: "x{200}"。標準出力の末尾: "y{199}\\n"$/m,
  },
  {
    scenario: 'ちょうど200文字の出力',
    because: '改行を含めてちょうど200文字の出力は、先頭だけで全体が見えるので、末尾を示さない',
    command: 'check:classification',
    source: "console.log('x'.repeat(199));\n",
    wholeDiagnosticLine:
      /^rein未完了: 収集用コマンドの標準出力をJSONとして読めません。.+。標準出力の先頭: "x{199}\\n"$/m,
  },
  {
    scenario: '201文字の出力',
    command: 'check:classification',
    source: "console.log('x'.repeat(200));\n",
    wholeDiagnosticLine:
      /^rein未完了: 収集用コマンドの標準出力をJSONとして読めません。.+。標準出力の先頭: "x{200}"。標準出力の末尾: "x{199}\\n"$/m,
  },
  {
    scenario: '制御文字で始まる出力',
    because:
      'Bunの理由の文は、読めなかった文字を含む。色付きの警告のエスケープ文字も、診断の行を崩さない',
    command: 'check:classification',
    source: "console.log('\\u001b[33mwarn\\u001b[0m');\n",
    wholeDiagnosticLine:
      /^rein未完了: 収集用コマンドの標準出力をJSONとして読めません。[^\p{Cc}]+$/mu,
  },
  {
    scenario: 'repoの外を指すパス',
    command: 'check:classification',
    source: `console.log('["test/a.test.ts","test/b.test.ts","test/assurance.test.ts","../outside.test.ts"]');\n`,
    wholeDiagnosticLine: /^rein未完了: repo相対パスが必要です: \.\.\/outside\.test\.ts$/m,
  },
  {
    scenario: '配列でないJSON',
    because:
      'JSONとして読めても、空でない文字列だけの配列でなければ、混ざった出力とは別の診断にする',
    command: 'check:classification',
    source: "console.log('{}');\n",
    wholeDiagnosticLine:
      /^rein未完了: 収集用コマンドの標準出力はJSONですが、空でない文字列だけの配列ではありません。標準出力の先頭: "\{\}\\n"$/m,
  },
  {
    scenario: '空の文字列を含む配列',
    command: 'check:classification',
    source: `console.log('[""]');\n`,
    wholeDiagnosticLine:
      /^rein未完了: 収集用コマンドの標準出力はJSONですが、空でない文字列だけの配列ではありません。標準出力の先頭: "\[\\"\\"\]\\n"$/m,
  },
  {
    scenario: '重複したパス',
    command: 'check:classification',
    source: `console.log('["test/a.test.ts","test/b.test.ts","test/assurance.test.ts","test/a.test.ts"]');\n`,
    wholeDiagnosticLine: /^rein未完了: 収集結果が重複しています$/m,
  },
]) {
  const reason = because === undefined ? '' : `（${because}）`;
  test(`導入後の収集が${scenario}なら、${command}を成功扱いしない${reason}`, async () => {
    await fixture(files, async (f) => {
      apply(f);
      await writeFile(join(f.repo, 'scripts/collect.ts'), source);
      const before = await snapshot(f.repo);
      const result = expectFailure(run(f, ['run', command]));
      expect(result.output).toMatch(wholeDiagnosticLine);
      expectOutputNotToContain(result, 'QUALITY_A', 'ASSURANCE_RAN');
      expect(await snapshot(f.repo)).toEqual(before);
    });
  });
}

for (const { allowSkipped, setting } of [
  { allowSkipped: undefined, setting: '既定のtrue' },
  { allowSkipped: false, setting: 'false' },
]) {
  const mixedCode = allowSkipped === false ? 1 : 0;
  const forbidden = '許可されていないskipがあります';
  const mixedDiagnostic = allowSkipped === false ? forbidden : '選択したqualityが成功しました';
  const noneDiagnostic =
    allowSkipped === false ? forbidden : '未実行: 選択したテストがすべてskipされています';
  for (const kind of ['skip', 'todo']) {
    const unexecuted = header + `test.${kind}('unexecuted', () => expect(1).toBe(2));\n`;
    test(`Bun生成入口はallowSkipped=${setting}で、${kind}を含む実行と全件の未実行を区別し、全件の未実行は許可していても成功にしない`, async () => {
      await fixture(
        {
          ...files,
          '.rein.json': JSON.stringify({ ...config, allowSkipped }),
        },
        async (f) => {
          apply(f);
          await writeFile(join(f.repo, 'test/b.test.ts'), unexecuted);
          const mixed = run(f, ['run', 'check:feedback']);
          expect(mixed.output).toContain('QUALITY_A');
          expect(mixed.code, mixed.output).toBe(mixedCode);
          expect(mixed.output).toContain(mixedDiagnostic);

          await writeFile(join(f.repo, 'test/a.test.ts'), unexecuted);
          const none = expectFailure(run(f, ['run', 'check:feedback']));
          expect(none.output).toContain(noneDiagnostic);
          expectOutputNotToContain(none, 'QUALITY_A', 'ASSURANCE_RAN');
        },
      );
    });
  }
}

test('明示依存の入力とquality自身を同時に変更しても、変更したテストを実行する', async () => {
  await fixture(files, async (f) => {
    const changedTest =
      header + "test('changed', () => { console.log('CHANGED_QUALITY_B'); expect(1).toBe(2); });\n";
    apply(f);
    commitFixture(f.repo, 'configured');
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
    const recorded = expectSuccess(run(f, ['run', 'check:affected']));
    expectOutputToContain(recorded, 'QUALITY_A', 'QUALITY_B');
    await writeFile(join(f.repo, 'src/input.ts'), files['src/input.ts']);
    await writeFile(join(f.repo, 'data/value.json'), '{"value":2}\n');
    const control = expectSuccess(run(f, ['run', 'check:feedback']));
    expect(control.output).toContain('QUALITY_A');
    await writeFile(
      join(f.repo, 'test/b.test.ts'),
      header +
        "test('changed', () => { console.log('CHANGED_QUALITY_B_SUCCESS'); expect(1).toBe(1); });\n",
    );
    const successfulMixed = expectSuccess(run(f, ['run', 'check:feedback']));
    expect(successfulMixed.output).toContain('QUALITY_A');
    expect(successfulMixed.output).toContain('CHANGED_QUALITY_B_SUCCESS');
    expect(successfulMixed.output).toContain('quality選択: 2');
    expectOutputNotToContain(successfulMixed, 'quality全件の理由:', 'ASSURANCE_RAN');
    await writeFile(join(f.repo, 'test/b.test.ts'), changedTest);
    const mixed = run(f, ['run', 'check:feedback']);
    expect(mixed.output).toContain('CHANGED_QUALITY_B');
    expect(mixed.output).not.toContain('ASSURANCE_RAN');
    expect(mixed.code, mixed.output).toBe(1);
    const testFailureReasonLines = mixed.output
      .split('\n')
      .filter((line) => line.includes('未完了'));
    expect(testFailureReasonLines, mixed.output).toEqual(['rein未完了: 検査失敗または取消: 1']);
    await writeFile(join(f.repo, 'test/b.test.ts'), files['test/b.test.ts'] + '// changed\n');
    const repaired = expectSuccess(run(f, ['run', 'check:feedback']));
    expectOutputToContain(repaired, 'QUALITY_A', 'QUALITY_B');
  });
}, 60000);

const valueJsonMappedToB = { inputs: ['data/value.json'], tests: ['test/b.test.ts'] };
const renameDestinationMappedToA = { inputs: ['data/moved.json'], tests: ['test/a.test.ts'] };
const bRequiringValueJsonToExist =
  header +
  "import { existsSync } from 'node:fs'; test('required input', () => { console.log('OLD_PATH_QUALITY'); expect(existsSync('data/value.json')).toBe(true); });\n";
const oldPathFiles = {
  ...files,
  '.rein.json': JSON.stringify({
    ...config,
    dependencies: [valueJsonMappedToB, renameDestinationMappedToA],
  }),
  'test/b.test.ts': bRequiringValueJsonToExist,
};

for (const [action, oldPath] of [
  ['削除', '削除した'],
  ['改名', '改名前の'],
] as const) {
  test(`入力を${action}すると、${oldPath}パスに対応するqualityも実行して失敗を返す`, async () => {
    await fixture(oldPathFiles, async (f) => {
      apply(f);
      commitFixture(f.repo, '旧パスの依存を設定');
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
      const recorded = expectSuccess(run(f, ['run', 'check:affected']));
      expectOutputToContain(recorded, 'QUALITY_A', 'OLD_PATH_QUALITY');

      if (action === '削除') {
        await unlink(join(f.repo, 'data/value.json'));
      } else {
        await rename(join(f.repo, 'data/value.json'), join(f.repo, 'data/moved.json'));
        const renameStagedSoFullRunForUnknownInputCannotHideOldPath = [
          'data/value.json',
          'data/moved.json',
        ];
        git(f.repo, 'add', ...renameStagedSoFullRunForUnknownInputCannotHideOldPath);
      }
      const affected = run(f, ['run', 'check:feedback']);
      expectOutputToContain(affected, 'QUALITY_A', 'OLD_PATH_QUALITY');
      expect(affected.output).not.toContain('ASSURANCE_RAN');
      expect(affected.code, affected.output).toBe(1);

      await writeFile(join(f.repo, 'data/value.json'), files['data/value.json']);
      expectSuccess(run(f, ['run', 'check:feedback']));
    });
  }, 60000);
}

test('未commitの設定Bで取得した記録を、設定Aへ戻して部分選択の根拠にしない', async () => {
  await fixture(files, async (f) => {
    apply(f);
    commitFixture(f.repo, 'configuration A');
    const configurationBWhereBIsAlsoAssurance = {
      ...config,
      assurance: [...config.assurance, 'test/b.test.ts'],
    };
    await writeFile(
      join(f.repo, '.rein.json'),
      JSON.stringify(configurationBWhereBIsAlsoAssurance),
    );
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
    const recordedWithB = expectSuccess(run(f, ['run', 'check:affected']));
    expect(recordedWithB.output).toContain('QUALITY_A');
    expectOutputNotToContain(recordedWithB, 'QUALITY_B', 'ASSURANCE_RAN');
    await writeFile(join(f.repo, '.rein.json'), files['.rein.json']);
    const diffNoLongerShowingConfigChange = git(f.repo, 'diff', '--name-only');
    expect(diffNoLongerShowingConfigChange).toBe('src/input.ts');
    const restoredToAWithRecordStillFromB = expectSuccess(run(f, ['run', 'check:feedback']));
    expectOutputToContain(restoredToAWithRecordStillFromB, 'QUALITY_A', 'QUALITY_B');
    expect(restoredToAWithRecordStillFromB.output).not.toContain('ASSURANCE_RAN');
    expect(restoredToAWithRecordStillFromB.output).toContain('quality全件の理由:');
  });
}, 60000);

test('bunArgsの--no-env-fileを生成入口でも保ち、外側のBunによる先行読込みを防ぐ', async () => {
  const sentinel = 'REIN_ENV_SENTINEL';
  await fixture(
    {
      ...files,
      '.env': `${sentinel}=fixture_only_no_secret\n`,
      '.rein.json': JSON.stringify({
        ...config,
        collect: [process.execPath, '--no-env-file', 'scripts/collect.ts'],
        globalChanges: ['scripts/**', 'src/**'],
      }),
      'scripts/collect.ts':
        `if (process.env.${sentinel}) throw new Error('COLLECT_ENV_LEAK');\n` +
        files['scripts/collect.ts'],
      'test/b.test.ts':
        header +
        `test('env', () => { console.log('ENV_QUALITY'); expect(process.env.${sentinel}).toBeUndefined(); });\n`,
    },
    async (f) => {
      const env = { [sentinel]: undefined };
      const unprotectedBunReadingEnv = run(f, ['test', './test/b.test.ts'], env);
      expect(unprotectedBunReadingEnv.code, unprotectedBunReadingEnv.output).toBe(1);
      expect(unprotectedBunReadingEnv.output).toContain('fixture_only_no_secret');
      apply(f, ['--no-env-file']);
      commitFixture(f.repo, 'protected entrypoints');
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
      const classified = expectSuccess(
        run(f, ['--no-env-file', 'run', 'check:classification'], env),
      );
      expect(classified.output).not.toContain('COLLECT_ENV_LEAK');

      for (const command of ['check:affected', 'check:feedback']) {
        await rm(verifiedPath(f.repo), { force: true });
        const result = expectSuccess(run(f, ['--no-env-file', 'run', command], env));
        expect(result.output).not.toContain('COLLECT_ENV_LEAK');
        expectOutputToContain(result, 'QUALITY_A', 'ENV_QUALITY');
        expect(result.output).not.toContain('ASSURANCE_RAN');
      }
    },
  );
}, 60000);
