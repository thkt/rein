import { rejects } from 'node:assert/strict';
import { classification } from '../src/classification.ts';
import { readConfig } from '../src/config.ts';
import { expectOutputToContain, expectOutputNotToContain } from './support/command-output.ts';
import { vitestConfig as createVitestConfig, linkVitest, vitestHeader } from './support/vitest.ts';
import { mutatorVersion } from './support/rein-skill.ts';
import {
  applyFeedback,
  applyWithProbe as apply,
  cliClassification,
  cliConfig as config,
  cliFiles as files,
  runSetup as run,
  snapshot,
} from './support/rein-batch.ts';
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { cp, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { baseEnv, commitFixture, fixture, git, header } from './support/runner-affected.ts';
import { verifiedPath } from '../src/records.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

for (const [manager, runner] of [
  ['bun', 'bun'],
  ['npm', 'vitest'],
  ['npm', 'bun'],
  ['bun', 'vitest'],
] as const) {
  test(`共有CLIは${manager}管理・${runner} runnerに対応する再実行方法を案内する`, async () => {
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
        '.rein/config.json': JSON.stringify(targetConfig),
        'scripts/prepare.ts': "console.log('PREPARE_RAN');\n",
        '.gitignore': 'node_modules\n',
        'test/a.test.ts': `${testHeader}test('a', () => { console.log('QUALITY_A'); expect(1).toBe(1); });\n`,
        'test/b.test.ts': `${testHeader}test('b', () => { console.log('QUALITY_B'); expect(1).toBe(1); });\n`,
        'test/assurance.test.ts': `${testHeader}test('cleanup', () => { console.log('ASSURANCE_RAN'); expect(1).toBe(1); });\n`,
      },
      async (f) => {
        await linkVitest(f.repo);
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
        const guidedListing = `${manager} run check:classification${manager === 'npm' ? ' --' : ''} --json`;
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
        expect(
          JSON.parse(listedAsGuided.stdout.slice(listedAsGuided.stdout.indexOf('{'))),
        ).toMatchObject({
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

test('共有CLIは準備を一度だけ完了してからテストを実行し、準備失敗を伝える', async () => {
  await fixture(
    {
      ...files,
      '.rein/config.json': JSON.stringify({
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

test('共有CLIは、最初の全件実行で依存記録を作った後に、新規qualityを収集し、未知入力を既知依存と混ぜても全qualityへ広げる', async () => {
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

test('収集が失敗すると分類検査も関連実行もテスト前に止まり、終了コードを示す', async () => {
  await fixture(files, async (f) => {
    apply(f);
    await writeFile(
      join(f.repo, 'scripts/collect.ts'),
      "console.error('COLLECTION_FAILURE'); process.exit(7);\n",
    );
    const before = await snapshot(f.repo);
    for (const command of ['check:classification', 'check:affected']) {
      const result = expectFailure(run(f, ['run', command]));
      expect(result.output).toMatch(
        /^COLLECTION_FAILURE$[\s\S]*^rein未完了: 検査失敗または取消: 7$/m,
      );
      expectOutputNotToContain(result, 'QUALITY_A', 'ASSURANCE_RAN');
      expect(await snapshot(f.repo)).toEqual(before);
    }
    await writeFile(join(f.repo, 'scripts/collect.ts'), "console.log('not JSON');\n");
    const invalid = await snapshot(f.repo);
    const result = expectFailure(run(f, ['run', 'check:classification']));
    expect(result.output).toMatch(
      /^rein未完了: 収集用コマンドの標準出力をJSONとして読めません。標準出力にはJSONの文字列配列だけを出し、診断は標準エラーへ出してください。理由: .+。標準出力の先頭: "not JSON\\n"$/m,
    );
    expectOutputNotToContain(result, 'QUALITY_A', 'ASSURANCE_RAN');
    expect(await snapshot(f.repo)).toEqual(invalid);
  });
});

test('収集結果の型・相対パス・重複を検査し、出力の先頭と200文字を超えた場合の末尾を1行に収める', async () => {
  await fixture(files, async (f) => {
    const settings = readConfig(f.repo);
    for (const [stdout, diagnostic] of [
      ['', /^収集用コマンドの標準出力をJSONとして読めません。.+。標準出力の先頭: ""$/m],
      [
        'x'.repeat(200) + 'MIDDLE'.repeat(100) + 'y'.repeat(199) + '\n',
        /^収集用コマンドの標準出力をJSONとして読めません。標準出力にはJSONの文字列配列だけを出し、診断は標準エラーへ出してください。理由: [^\n]{1,200}。標準出力の先頭: "x{200}"。標準出力の末尾: "y{199}\\n"$/m,
      ],
      [
        'x'.repeat(199) + '\n',
        /^収集用コマンドの標準出力をJSONとして読めません。.+。標準出力の先頭: "x{199}\\n"$/m,
      ],
      [
        'x'.repeat(200) + '\n',
        /^収集用コマンドの標準出力をJSONとして読めません。.+。標準出力の先頭: "x{200}"。標準出力の末尾: "x{199}\\n"$/m,
      ],
      [
        '\u001b[33mwarn\u001b[0m\n',
        /^収集用コマンドの標準出力をJSONとして読めません。[^\p{Cc}]+$/mu,
      ],
      [
        '["test/a.test.ts","test/b.test.ts","test/assurance.test.ts","../outside.test.ts"]\n',
        /^repo相対パスが必要です: \.\.\/outside\.test\.ts$/m,
      ],
      [
        '{}\n',
        /^収集用コマンドの標準出力はJSONですが、空でない文字列だけの配列ではありません。標準出力の先頭: "\{\}\\n"$/m,
      ],
      [
        '[""]\n',
        /^収集用コマンドの標準出力はJSONですが、空でない文字列だけの配列ではありません。標準出力の先頭: "\[\\"\\"\]\\n"$/m,
      ],
      [
        '["test/a.test.ts","test/b.test.ts","test/assurance.test.ts","test/a.test.ts"]\n',
        /^収集結果が重複しています$/m,
      ],
    ] as const) {
      await rejects(
        classification(f.repo, settings, async () => ({
          stdout,
          stderr: '',
          code: 0,
          signal: null,
          timedOut: false,
        })),
        { message: diagnostic },
        stdout,
      );
    }
  });
});

for (const { allowSkipped, setting } of [
  { allowSkipped: undefined, setting: '既定のtrue' },
  { allowSkipped: false, setting: 'false' },
]) {
  const mixedCode = allowSkipped === false ? 1 : 0;
  const forbidden = '許可されていないskipがあります';
  const mixedDiagnostic = allowSkipped === false ? forbidden : '選択したqualityが成功しました';
  const noneDiagnostic =
    allowSkipped === false ? forbidden : '未実行: 選択したテストがすべてskipされています';
  test(`Bun共有CLIはallowSkipped=${setting}でskipとtodoの混在と全件未実行を区別する`, async () => {
    await fixture(
      { ...files, '.rein/config.json': JSON.stringify({ ...config, allowSkipped }) },
      async (f) => {
        apply(f);
        for (const kind of ['skip', 'todo']) {
          const unexecuted = header + `test.${kind}('unexecuted', () => expect(1).toBe(2));\n`;
          await writeFile(join(f.repo, 'test/b.test.ts'), unexecuted);
          const mixed = run(f, ['run', 'check:feedback']);
          expect(mixed.output).toContain('QUALITY_A');
          expect(mixed.code, mixed.output).toBe(mixedCode);
          expect(mixed.output).toContain(mixedDiagnostic);

          await writeFile(join(f.repo, 'test/a.test.ts'), unexecuted);
          const none = expectFailure(run(f, ['run', 'check:feedback']));
          expect(none.output).toContain(noneDiagnostic);
          expectOutputNotToContain(none, 'QUALITY_A', 'ASSURANCE_RAN');
          await writeFile(join(f.repo, 'test/a.test.ts'), files['test/a.test.ts']);
          await rm(join(f.repo, '.rein/records'), { recursive: true, force: true });
        }
      },
    );
  });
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
    expect(
      mixed.output.split('\n').filter((line) => line.includes('未完了')),
      mixed.output,
    ).toEqual(['rein未完了: 検査失敗または取消: 1']);
    await writeFile(join(f.repo, 'test/b.test.ts'), files['test/b.test.ts'] + '// changed\n');
    const repaired = expectSuccess(run(f, ['run', 'check:feedback']));
    expectOutputToContain(repaired, 'QUALITY_A', 'QUALITY_B');
  });
}, 60000);

const oldPathFiles = {
  ...files,
  '.rein/config.json': JSON.stringify({
    ...config,
    dependencies: [
      { inputs: ['data/value.json'], tests: ['test/b.test.ts'] },
      { inputs: ['data/moved.json'], tests: ['test/a.test.ts'] },
    ],
  }),
  'test/b.test.ts':
    header +
    "import { existsSync } from 'node:fs'; test('required input', () => { console.log('OLD_PATH_QUALITY'); expect(existsSync('data/value.json')).toBe(true); });\n",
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
        git(f.repo, 'add', 'data/value.json', 'data/moved.json');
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
      join(f.repo, '.rein/config.json'),
      JSON.stringify(configurationBWhereBIsAlsoAssurance),
    );
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
    const recordedWithB = expectSuccess(run(f, ['run', 'check:affected']));
    expect(recordedWithB.output).toContain('QUALITY_A');
    expectOutputNotToContain(recordedWithB, 'QUALITY_B', 'ASSURANCE_RAN');
    await writeFile(join(f.repo, '.rein/config.json'), files['.rein/config.json']);
    expect(git(f.repo, 'diff', '--name-only')).toBe('src/input.ts');
    const restoredToAWithRecordStillFromB = expectSuccess(run(f, ['run', 'check:feedback']));
    expectOutputToContain(restoredToAWithRecordStillFromB, 'QUALITY_A', 'QUALITY_B');
    expect(restoredToAWithRecordStillFromB.output).not.toContain('ASSURANCE_RAN');
    expect(restoredToAWithRecordStillFromB.output).toContain('quality全件の理由:');
  });
}, 60000);

test('bunArgsの--no-env-fileを共有CLIでも保ち、外側のBunによる先行読込みを防ぐ', async () => {
  const sentinel = 'REIN_ENV_SENTINEL';
  await fixture(
    {
      ...files,
      '.env': `${sentinel}=fixture_only_no_secret\n`,
      '.rein/config.json': JSON.stringify({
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

test('分類・変更ファイルの取得・affectedのヘルプは、改善・変異検査・Bun実行・依存記録の実装がなくても使える', async () => {
  await fixture(files, async (f) => {
    const omitted = new Set(['improve.ts', 'mutator.ts', 'bun.ts', 'records.ts']);
    const src = join(f.signalsOutsideRepo, 'src');
    await cp(join(import.meta.dir, '../src'), src, {
      recursive: true,
      filter: (path) => !omitted.has(basename(path)),
    });
    const cli = (...args: string[]) =>
      expectSuccess(run(f, ['--no-env-file', join(src, 'runtime.ts'), ...args])).stdout;
    expect(JSON.parse(cli('classification', '--json'))).toEqual(cliClassification);
    expect(cli('affected', '--help')).toContain('bun run check:affected');
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;');
    expect(
      cli(
        'changed',
        '--ext',
        '.ts',
        '--',
        process.execPath,
        '-e',
        'console.log(process.argv.at(-1))',
      ),
    ).toEndWith('\nsrc/input.ts\n');
  });
});

test('共有のruntime.tsは起動先のpackageManagerと親のlockfileから再実行方法を選ぶ', async () => {
  const runtime = join(import.meta.dir, '../src/runtime.ts');
  await fixture(
    {
      'pnpm-lock.yaml': '',
      'packages/a/package.json': '{}',
      'packages/b/package.json': JSON.stringify({ packageManager: 'npm@11.0.0' }),
    },
    async (f) => {
      for (const [directory, expected] of [
        ['a', 'pnpm run check:affected ['],
        ['b', 'npm run check:affected -- ['],
      ] as const) {
        const result = spawnSync(
          process.execPath,
          ['--no-env-file', runtime, 'affected', '--help'],
          { cwd: join(f.repo, 'packages', directory), encoding: 'utf8', env: baseEnv(f) },
        );
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain(expected);
      }
      expect(git(f.repo, 'status', '--porcelain')).toBe('');
    },
  );
});

test('共有CLIは実行先のプロジェクトにBunテストの依存記録を保存する', async () => {
  await fixture(
    {
      'package.json': JSON.stringify({ packageManager: 'bun@1.5.0' }),
      '.rein/config.json': JSON.stringify({
        runner: 'bun',
        base: 'main',
        testGlobs: ['test/*.test.ts'],
        mutation: false,
      }),
      'src/input.ts': 'export const input = 1;',
      'test/example.test.ts':
        header + "import {input} from '../src/input.ts'; test('shared',()=>expect(input).toBe(2));",
    },
    async (f) => {
      await writeFile(join(f.repo, 'src/input.ts'), 'export const input = 2;');
      const result = spawnSync(
        process.execPath,
        ['--no-env-file', join(import.meta.dir, '../src/runtime.ts'), 'affected'],
        { cwd: f.repo, encoding: 'utf8', env: baseEnv(f) },
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(await Bun.file(join(f.repo, '.rein/records/records.json')).text()).toContain(
        'test/example.test.ts',
      );
    },
  );
});

test('依存記録の環境変数を引き継いでも、probeのpreloadは記録を開始しない', async () => {
  await fixture(files, async (f) => {
    const directory = join(f.signalsOutsideRepo, 'recording');
    const load = (name: string) => {
      const path = join(import.meta.dir, '../src', name);
      return expectSuccess(
        run(
          f,
          [
            '--no-env-file',
            '--preload',
            path,
            '-e',
            "console.log(require('node:fs').existsSync(process.env.REIN_RECORD_DIR))",
          ],
          { REIN_RECORD_DIR: directory, REIN_RECORD_TOP: f.repo },
        ),
      ).stdout.trim();
    };
    expect(load('probe-preload.ts')).toBe('false');
    expect(load('record-modules.ts')).toBe('true');
  });
});
