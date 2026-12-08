import { vitestConfig as createVitestConfig, vitestHeader } from './support/vitest.ts';
import { applyFeedback, installedFixtureWithModules } from './support/rein-batch.ts';
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { baseEnv, config, files, header, installedFixture, run } from './support/rein-batch.ts';
import type { Fixture } from './support/rein-batch.ts';
import {
  applyCommand,
  affectedRuntimeArgvUnderBun,
  cancelWithoutLeftovers,
  affectedRuntimeArgvUnderNode,
} from './support/rein-cancellation.ts';
import { useGeneratedSkill } from './support/rein-skill.ts';

useGeneratedSkill();

const vitestConfig = createVitestConfig(config);
const vitestFiles = {
  '.gitignore': 'node_modules\n',
  'test/b.test.ts': `${vitestHeader}test('b', () => expect(1).toBe(1));\n`,
};

const timeoutOnlyForRunsThatCompleteMs = 30000;
const timeoutWithoutRealVitestRunsMs = 20000;

function generated(
  f: Fixture,
  executable: string,
  mode: 'affected' | 'classification',
  ...args: string[]
) {
  const result = spawnSync(executable, ['scripts/rein/runtime.mjs', mode, ...args], {
    cwd: f.repo,
    encoding: 'utf8',
    timeout: timeoutOnlyForRunsThatCompleteMs,
    env: baseEnv(f),
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  return result;
}

function filesWithCollectWaitingUnderCancelTrace(
  runnerConfig: Record<string, unknown>,
  testHeader: string,
  testB: string,
) {
  return {
    ...files,
    '.gitignore': 'node_modules\n',
    'test/b.test.ts': testB,
    '.rein.json': JSON.stringify({
      ...runnerConfig,
      collect: ['node', 'scripts/collect.mjs'],
      prepare: [process.execPath, '-e', "console.log('PREPARE_COMPLETED')"],
    }),
    'scripts/collect.mjs': `import { readdirSync, writeFileSync } from 'node:fs';
if (process.env.CANCEL_TRACE) {
  writeFileSync(process.env.CANCEL_TRACE, JSON.stringify({ child: process.pid, parent: process.ppid }));
  setInterval(() => {}, 1000);
} else {
  console.error('COLLECT_DIAGNOSTIC');
  const paths = readdirSync('test').filter(path => path.endsWith('.test.ts')).map(path => 'test/' + path);
  console.log(JSON.stringify(paths).replace(',', ',' + ' '.repeat(256 * 1024)));
}
`,
    'test/a.test.ts': `${testHeader}import { writeFileSync } from 'node:fs';
import { value } from '../src/input.ts';
if (process.env.CANCEL_STARTED) writeFileSync(process.env.CANCEL_STARTED, 'started');
test('a', () => expect(value).toBeGreaterThan(0));
`,
  };
}

async function expectUncancelledRunsSucceed(f: Fixture, executable: string) {
  await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
  const classified = generated(f, executable, 'classification', '--json');
  expect(JSON.parse(classified.stdout)).toMatchObject({
    quality: ['test/a.test.ts', 'test/b.test.ts'],
    assurance: [],
  });
  expect(classified.stdout, '分類検査の標準出力はJSONだけにする').not.toContain(
    'COLLECT_DIAGNOSTIC',
  );
  expect(classified.stdout + classified.stderr, '分類検査は準備を実行しない').not.toContain(
    'PREPARE_COMPLETED',
  );
  generated(f, executable, 'affected');
}

async function expectCollectionCancelled(f: Fixture, argv: string[]) {
  const cancelled = await cancelWithoutLeftovers(f, argv, 'SIGTERM');
  expect(cancelled.aliveBefore).toEqual([true, true]);
  expect(cancelled.code, cancelled.output).not.toBe(0);
  expect(existsSync(join(f.signalsOutsideRepo, 'test-started'))).toBe(false);
}

function expectRecovered(f: Fixture, executable: string) {
  const repaired = generated(f, executable, 'affected');
  expect(repaired.stdout).toContain('quality選択: 1件');
  expect(repaired.stdout).not.toContain('quality全件の理由:');
}

test(
  'Bunの実行部が収集中にSIGTERMを受けると、収集のコマンドが残らず、次の実行は関連選択へ戻る',
  async () => {
    await installedFixture(
      filesWithCollectWaitingUnderCancelTrace(config, header, files['test/b.test.ts']),
      async (f) => {
        await expectUncancelledRunsSucceed(f, process.execPath);
        await expectCollectionCancelled(f, affectedRuntimeArgvUnderBun);
        expectRecovered(f, process.execPath);
      },
    );
  },
  timeoutWithoutRealVitestRunsMs,
);

test('Nodeの実行部が収集中にSIGTERMを受けると、収集のコマンドが残らず、次の実行は関連選択へ戻る', async () => {
  const nodeFiles = filesWithCollectWaitingUnderCancelTrace(
    vitestConfig,
    vitestHeader,
    vitestFiles['test/b.test.ts'],
  );
  await installedFixtureWithModules(nodeFiles, async (f) => {
    await expectUncancelledRunsSucceed(f, 'node');
    await expectCollectionCancelled(f, affectedRuntimeArgvUnderNode);
    expectRecovered(f, 'node');
  });
});

test(
  'applyが収集中にSIGTERMを受けると、収集のコマンドが残らず、applyをやり直せば関連実行へ戻る',
  async () => {
    await installedFixture(
      filesWithCollectWaitingUnderCancelTrace(config, header, files['test/b.test.ts']),
      async (f) => {
        await expectUncancelledRunsSucceed(f, process.execPath);
        await expectCollectionCancelled(f, applyCommand(f));
        const reapplied = applyFeedback(f, 'bun run check:affected', run);
        expect(reapplied.code, reapplied.output).toBe(0);
        expectRecovered(f, process.execPath);
      },
    );
  },
  timeoutWithoutRealVitestRunsMs,
);

for (const { cancelStderr, prepare } of [
  { cancelStderr: '0', prepare: 'stderrを書かない準備' },
  { cancelStderr: '1', prepare: 'stderrを書き続ける準備' },
]) {
  test(`${prepare}の実行中にホストがプロセスグループを強制終了すると、準備へ取消が伝わり、1秒後に強制終了されて処理が残らない`, async () => {
    await installedFixtureWithModules(
      {
        ...files,
        ...vitestFiles,
        '.rein.json': JSON.stringify({
          ...vitestConfig,
          prepare: ['node', 'scripts/prepare.mjs'],
        }),
        'scripts/prepare.mjs': `import { writeFileSync } from 'node:fs';
if (process.env.CANCEL_TRACE) {
  process.on('SIGTERM', () => writeFileSync(process.env.CANCEL_TRACE + '.term', String(Date.now())));
  process.stderr.on('error', () => {});
  writeFileSync(process.env.CANCEL_TRACE, JSON.stringify({ child: process.pid, parent: process.ppid }));
  setInterval(() => {
    if (process.env.CANCEL_STDERR === '1') process.stderr.write('PREPARE_RUNNING\\n');
  }, 10);
} else console.log('PREPARE_COMPLETED');
`,
        'test/a.test.ts': `${vitestHeader}import { writeFileSync } from 'node:fs';
import { value } from '../src/input.ts';
if (process.env.CANCEL_STARTED) writeFileSync(process.env.CANCEL_STARTED, 'started');
test('a', () => expect(value).toBeGreaterThan(0));
`,
      },
      async (f) => {
        await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
        const control = generated(f, 'node', 'affected');
        expect(control.stdout.match(/PREPARE_COMPLETED/g)).toHaveLength(1);
        const cancelled = await cancelWithoutLeftovers(
          f,
          affectedRuntimeArgvUnderNode,
          'group SIGKILL',
          {
            CANCEL_STDERR: cancelStderr,
          },
        );
        expect(cancelled.aliveBefore).toEqual([true, true]);
        const sigtermReceivedAt = Number(
          await readFile(join(f.signalsOutsideRepo, 'cancel-trace.json.term'), 'utf8'),
        );
        const keptRunningAfterSigtermMs = cancelled.confirmedGoneAt - sigtermReceivedAt;
        expect(
          keptRunningAfterSigtermMs,
          '猶予の1秒が過ぎてから強制終了される',
        ).toBeGreaterThanOrEqual(950);
        expect(existsSync(join(f.signalsOutsideRepo, 'test-started'))).toBe(false);
        const repaired = generated(f, 'node', 'affected');
        expect(repaired.stdout.match(/PREPARE_COMPLETED/g)).toHaveLength(1);
        expect(repaired.stdout).toContain('quality選択:');
      },
    );
  });
}
