import { vitestConfig as createVitestConfig, vitestHeader } from './support/vitest.ts';
import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { commandRunner } from '../src/command.ts';
import { verifiedPath } from '../src/records.ts';
import {
  config,
  files,
  header,
  run,
  seededFixture,
  installedFixtureWithModules,
} from './support/rein-batch.ts';
import {
  affectedRuntimeArgvUnderBun,
  cancelWithoutLeftovers,
  forceKill,
  affectedRuntimeArgvUnderNode,
  waitForPids,
} from './support/rein-cancellation.ts';
import { baseEnv, envWithoutOuterRecorder } from './support/runner-affected.ts';
import { expectSuccess } from './support/command-exit.ts';
import { useGeneratedSkill } from './support/rein-skill.ts';

useGeneratedSkill();

const filesWithPrepareWaitingUnderCancelTrace = {
  ...files,
  '.rein.json': JSON.stringify({
    ...config,
    prepare: [process.execPath, '--no-env-file', 'scripts/prepare.ts'],
  }),
  'scripts/prepare.ts': `import { writeFileSync } from 'node:fs';
if (process.env.CANCEL_TRACE) {
  writeFileSync(process.env.CANCEL_TRACE, JSON.stringify({ child: process.pid, parent: process.ppid }));
  setInterval(() => {}, 1000);
} else console.log('PREPARE_COMPLETED');\n`,
  'test/a.test.ts': `${header}import { writeFileSync } from 'node:fs';
import { value } from '../src/input.ts';
if (process.env.CANCEL_STARTED) writeFileSync(process.env.CANCEL_STARTED, 'started');
test('a', () => { expect(value).toBeGreaterThan(0); console.log('QUALITY_A_COMPLETED'); });\n`,
};

for (const { how, cancellation, code } of [
  { how: 'group SIGKILL', cancellation: 'ホストがプロセスグループを強制終了', code: null },
  { how: 'SIGTERM', cancellation: '実行部へSIGTERMを送信', code: 1 },
  { how: 'SIGHUP', cancellation: '実行部へSIGHUPを送信', code: 1 },
] as const) {
  test(`prepareの実行中に${cancellation}すると、処理が残らず、テスト本体を開始しない`, async () => {
    await seededFixture(filesWithPrepareWaitingUnderCancelTrace, async (f) => {
      const cancelled = await cancelWithoutLeftovers(f, affectedRuntimeArgvUnderBun, how);
      expect(cancelled.aliveBefore).toEqual([true, true]);
      expect(cancelled.code, cancelled.output).toBe(code);
      if (how !== 'group SIGKILL') {
        expect(
          cancelled.output.split('\n').filter((line) => line.includes('未完了')),
          cancelled.output,
        ).toEqual([`rein未完了: 検査失敗または取消: ${how}`]);
      }
      expect(
        existsSync(join(f.signalsOutsideRepo, 'test-started')),
        '準備中の取消後にテスト本体が開始しました',
      ).toBe(false);
      const repaired = expectSuccess(run(f, ['run', 'check:affected']));
      expect(repaired.output.match(/PREPARE_COMPLETED/g)).toHaveLength(1);
      expect(repaired.output).toContain('QUALITY_A_COMPLETED');
      expect(repaired.output).toContain('quality選択: 1');
      expect(repaired.output).not.toContain('quality全件の理由:');
    });
  }, 20000);

  test(`Vitestの実行中に${cancellation}すると、CLIとworkerが残らず、成功として扱わない`, async () => {
    const vitestConfig = createVitestConfig(config);
    await installedFixtureWithModules(
      {
        ...files,
        '.rein.json': JSON.stringify(vitestConfig),
        '.gitignore': 'node_modules\n',
        'test/a.test.ts': `${vitestHeader}import { writeFileSync } from 'node:fs';
import { value } from '../src/input.ts';
test('a', async () => {
  if (process.env.CANCEL_TRACE) {
    writeFileSync(process.env.CANCEL_TRACE, JSON.stringify({ child: process.pid, parent: process.ppid }));
    await new Promise(() => {});
  }
  expect(value).toBeGreaterThan(0);
}, 30000);\n`,
        'test/b.test.ts': `${vitestHeader}test('b', () => expect(1).toBe(1));\n`,
      },
      async (f) => {
        await writeFile(join(f.repo, 'scripts/changed.ts'), 'export {};\n');
        const control = expectSuccess(run(f, ['run', 'check:affected']));
        expect(control.output).toContain('quality選択: 2');
        await rm(verifiedPath(f.repo), { force: true });
        const cancelled = await cancelWithoutLeftovers(f, affectedRuntimeArgvUnderNode, how);
        expect(cancelled.aliveBefore).toEqual([true, true]);
        expect(cancelled.code, cancelled.output).toBe(code);
        if (how !== 'group SIGKILL') {
          const cancellationReasonLinesFromNodeRuntime = cancelled.output
            .split('\n')
            .filter((line) => line.includes('未完了'));
          expect(cancellationReasonLinesFromNodeRuntime, cancelled.output).toHaveLength(1);
        }
        const repaired = expectSuccess(run(f, ['run', 'check:affected']));
        expect(repaired.output).toContain('quality選択: 2');
      },
    );
  });
}

test('監視プロセスだけが強制終了されたら、診断を表示できない監視プロセスに代わって、実行部が理由を示す行を1回だけ表示する', async () => {
  await seededFixture(filesWithPrepareWaitingUnderCancelTrace, async (f) => {
    const trace = join(f.signalsOutsideRepo, 'cancel-trace.json');
    const [executable, ...args] = affectedRuntimeArgvUnderBun;
    assert(executable);
    const child = spawn(executable, args, {
      cwd: f.repo,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...baseEnv(f), CANCEL_TRACE: trace },
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (data: Buffer) => {
        output += data.toString();
      });
    }
    const exitedWhileLeftoverPrepareHoldsStdout = new Promise<number | null>((done) => {
      child.once('exit', done);
    });
    const stderrEndedWhileLeftoverPrepareHoldsStdout = new Promise<void>((done) => {
      child.stderr.once('end', done);
    });
    let prepareLeftWithoutMonitor: number | undefined;
    try {
      const { child: prepare, parent: monitor } = await waitForPids(
        trace,
        () => `prepareへ到達しません: ${output}`,
      );
      prepareLeftWithoutMonitor = prepare;
      process.kill(monitor, 'SIGKILL');
      expect(await exitedWhileLeftoverPrepareHoldsStdout, output).toBe(1);
      await stderrEndedWhileLeftoverPrepareHoldsStdout;
      expect(
        output.split('\n').filter((line) => line.includes('未完了')),
        output,
      ).toEqual(['rein未完了: 検査失敗または取消: SIGKILL']);
    } finally {
      if (prepareLeftWithoutMonitor !== undefined) {
        forceKill(prepareLeftWithoutMonitor);
      }
      child.kill('SIGKILL');
    }
  });
}, 20000);

test('失敗を許す実行の途中で監視プロセスが強制終了されると、そのシグナルを示して失敗する', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'command-interruption-'));
  const trace = join(dir, 'trace.json');
  const runCommand = commandRunner(
    resolve(import.meta.dir, '../src/runtime.ts'),
    'command-interruption.test.ts',
  );
  const waiting = `require('node:fs').writeFileSync(process.env.CANCEL_TRACE, JSON.stringify({ child: process.pid, parent: process.ppid })); setInterval(() => {}, 1000);`;
  const listenersBeforeRun = process.listeners('SIGTERM');
  const failed = runCommand([process.execPath, '-e', waiting], {
    env: envWithoutOuterRecorder({ ...process.env, CANCEL_TRACE: trace }),
    stdout: 'ignore',
    allowFailure: true,
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  const runCancels = process
    .listeners('SIGTERM')
    .filter((listener) => !listenersBeforeRun.includes(listener));
  let pids: number[] = [];
  try {
    const observed = await waitForPids(trace, () => 'コマンドへ到達しません');
    pids = [observed.child, observed.parent];
    process.kill(observed.parent, 'SIGKILL');
    expect(String(await failed)).toContain('検査失敗または取消: SIGKILL');
  } finally {
    if (pids.length === 0) {
      const registered = process.listeners('SIGTERM');
      runCancels
        .filter((listener) => registered.includes(listener))
        .forEach((listener) => listener('SIGTERM'));
    }
    pids.forEach(forceKill);
    await failed;
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);
