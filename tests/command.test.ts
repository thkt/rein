import { afterEach, expect, spyOn, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { FailureAlreadyReported, commandRunner, pipeCloseWaitMs } from '../src/command.ts';
import { runWithPipedStdout, runnerHeader } from './support/command-runner.ts';
import { alive } from './support/rein-cancellation.ts';
import { envWithoutOuterRecorder } from './support/runner-affected.ts';
import { useGeneratedSkill } from './support/rein-skill.ts';

useGeneratedSkill();

const sourceRuntimeRunDirectlyByBunAsMonitor = resolve(import.meta.dir, '../src/runtime.ts');
const run = commandRunner(sourceRuntimeRunDirectlyByBunAsMonitor, 'command.test.ts');

const grandchildSleepSecondsBeyondTestTimeout = 60;

function spawnDetachedSleepingGrandchildHolding(
  ...pipesKeptOpenByGrandchild: ('stdout' | 'stderr')[]
) {
  const stdio = JSON.stringify([
    'ignore',
    pipesKeptOpenByGrandchild.includes('stdout') ? 'inherit' : 'ignore',
    pipesKeptOpenByGrandchild.includes('stderr') ? 'inherit' : 'ignore',
  ]);
  return `const fs = require('node:fs');
fs.appendFileSync(process.env.COMMAND_PIDS, process.pid + '\\n');
const child = require('node:child_process').spawn('sleep', ['${grandchildSleepSecondsBeyondTestTimeout}'], { detached: true, stdio: ${stdio} });
child.unref();
fs.appendFileSync(process.env.GRANDCHILD_PIDS, child.pid + '\\n');
process.stderr.write('コマンドの標準エラー\\n');
`;
}

function spawnStdoutWritingGrandchild(totalBytes: number) {
  const writer = `const fs = require('node:fs');
const chunk = Buffer.alloc(64 * 1024, 120);
for (let left = ${totalBytes}; left > 0; ) {
  try {
    left -= fs.writeSync(1, chunk);
  } catch (error) {
    if (error.code !== 'EAGAIN') process.exit(0);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}`;
  return `const fs = require('node:fs');
fs.appendFileSync(process.env.COMMAND_PIDS, process.pid + '\\n');
const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(writer)}], { detached: true, stdio: ['ignore', 'inherit', 'ignore'] });
child.unref();
fs.appendFileSync(process.env.GRANDCHILD_PIDS, child.pid + '\\n');
`;
}

async function thisProcessStderrWrittenDuring(body: () => Promise<void>) {
  const written = spyOn(process.stderr, 'write');
  try {
    await body();
    return written.mock.calls.map(([chunk]) => String(chunk)).join('');
  } finally {
    written.mockRestore();
  }
}

function pipeNamedByEachAbandonedWaitDiagnosticLine(...outputs: string[]) {
  return outputs.flatMap((output) =>
    output
      .split('\n')
      .filter((line) => line.startsWith('出力のpipe:'))
      .map((line) => /(標準出力|標準エラー)のpipe/.exec(line)?.[1]),
  );
}

function killUnlessEndedOrPidReusedWithoutFailingCleanup(pid: number) {
  try {
    process.kill(pid, 0);
    process.kill(pid, 'SIGKILL');
  } catch {}
}

function readPids(file: string) {
  return existsSync(file)
    ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(Number)
    : [];
}

const pendingCleanups: { dir: string; pidFiles: string[] }[] = [];

afterEach(async () => {
  for (const { dir, pidFiles } of pendingCleanups.splice(0)) {
    pidFiles.flatMap(readPids).forEach(killUnlessEndedOrPidReusedWithoutFailingCleanup);
    await rm(dir, { recursive: true, force: true });
  }
});

async function withGrandchildrenAndCommandsKilledAfterTest(
  body: (
    env: NodeJS.ProcessEnv,
    pids: { grandchildren: () => number[]; commands: () => number[] },
  ) => Promise<void>,
) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'command-')));
  const grandchildFile = join(dir, 'grandchild.pids');
  const commandFile = join(dir, 'command.pids');
  pendingCleanups.push({ dir, pidFiles: [grandchildFile, commandFile] });
  await body(
    envWithoutOuterRecorder({
      ...process.env,
      GRANDCHILD_PIDS: grandchildFile,
      COMMAND_PIDS: commandFile,
    }),
    {
      grandchildren: () => readPids(grandchildFile),
      commands: () => readPids(commandFile),
    },
  );
}

test('終わったコマンドの標準エラーを孫が開いたままでも、孫を待たずにコマンドの失敗の終了コードで終える', async () => {
  await withGrandchildrenAndCommandsKilledAfterTest(async (env, pids) => {
    let failed: unknown;
    const monitorDiagnosticsForwardedByRunner = await thisProcessStderrWrittenDuring(async () => {
      failed = await run(
        [
          process.execPath,
          '-e',
          `${spawnDetachedSleepingGrandchildHolding('stderr')}process.exitCode = 3;`,
        ],
        { env, stdout: 'ignore' },
      ).catch((error: unknown) => error);
    });
    expect(failed).toBeInstanceOf(FailureAlreadyReported);
    expect(monitorDiagnosticsForwardedByRunner).toContain('検査失敗または取消: 3\n');
    expect(pids.grandchildren()).toHaveLength(1);
    expect(pids.grandchildren().every(alive)).toBe(true);
  });
}, 30000);

test('既定の標準出力の行き先が端末でないとき、終わったコマンドの標準出力を孫が開いたままでも、出力を読む側は孫を待たずにコマンドの出力と終わりを受け取り、標準出力のpipeを示す診断が1行出る', async () => {
  await withGrandchildrenAndCommandsKilledAfterTest(async (env, pids) => {
    const output = await runWithPipedStdout(
      [
        process.execPath,
        '-e',
        `${spawnDetachedSleepingGrandchildHolding('stdout')}process.stdout.write('コマンドの標準出力\\n');`,
      ],
      env,
    );
    expect(pids.grandchildren()).toHaveLength(1);
    expect(pids.grandchildren().every(alive)).toBe(true);
    expect(output.code).toBe(0);
    expect(output.stdout.toString()).toBe(`${runnerHeader}コマンドの標準出力\n`);
    expect(pipeNamedByEachAbandonedWaitDiagnosticLine(output.stderr)).toEqual(['標準出力']);
  });
}, 30000);

test('既定の標準出力の行き先が端末でないとき、終わったコマンドの標準出力へ孫が書き続けても、監視プロセスは孫の出力を際限なく読みためずに標準出力のpipeを閉じ、診断を1行出す', async () => {
  await withGrandchildrenAndCommandsKilledAfterTest(async (env) => {
    const grandchildBytes = 64 * 1024 * 1024;
    const output = await runWithPipedStdout(
      [process.execPath, '-e', spawnStdoutWritingGrandchild(grandchildBytes)],
      env,
      { readStdoutAfterMs: 3 * pipeCloseWaitMs },
    );
    expect(output.code).toBe(0);
    expect(pipeNamedByEachAbandonedWaitDiagnosticLine(output.stderr)).toEqual(['標準出力']);
    expect(output.stdout.length).toBeLessThan(grandchildBytes / 8);
  });
}, 30000);

test('captureで標準出力と標準エラーの両方を孫が開いたままでも、孫を待たずにコマンドの出力で終え、待つのをやめたpipeごとに1行の診断を出す', async () => {
  await withGrandchildrenAndCommandsKilledAfterTest(async (env, pids) => {
    const runnerConsoleError = spyOn(console, 'error');
    try {
      const output = await run(
        [
          process.execPath,
          '-e',
          `${spawnDetachedSleepingGrandchildHolding('stdout', 'stderr')}process.stdout.write('コマンドの標準出力\\n');`,
        ],
        { env, stdout: 'capture' },
      );
      expect(output.stdout).toBe('コマンドの標準出力\n');
      expect(output.stderr).toContain('コマンドの標準エラー\n');
      const runnerDiagnostics = runnerConsoleError.mock.calls
        .map((args) => args.map(String).join(' '))
        .join('\n');
      const pipesAwaitedByMonitor = pipeNamedByEachAbandonedWaitDiagnosticLine(output.stderr);
      const capturedPipesAwaitedByRunner =
        pipeNamedByEachAbandonedWaitDiagnosticLine(runnerDiagnostics);
      expect(pipesAwaitedByMonitor).toEqual(['標準エラー']);
      expect(capturedPipesAwaitedByRunner).toEqual(['標準出力']);
    } finally {
      runnerConsoleError.mockRestore();
    }
    expect(pids.grandchildren()).toHaveLength(1);
    expect(pids.grandchildren().every(alive)).toBe(true);
  });
}, 30000);

test('実行部がSIGHUPで取り消されると、コマンドにはSIGTERMを送って止め、診断には受けたSIGHUPを示す', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'command-hangup-')));
  try {
    const log = join(dir, 'signal.log');
    const script = `const { appendFileSync } = require('node:fs');
for (const signal of ['SIGHUP', 'SIGTERM']) {
  process.on(signal, () => {
    appendFileSync(process.env.SIGNAL_LOG, signal + '\\n');
    process.exit(1);
  });
}
appendFileSync(process.env.SIGNAL_LOG, 'ready\\n');
setInterval(() => {}, 1000);`;
    let outcome: unknown;
    const stderr = await thisProcessStderrWrittenDuring(async () => {
      const cancelled = run([process.execPath, '-e', script], {
        env: envWithoutOuterRecorder({ ...process.env, SIGNAL_LOG: log }),
        stdout: 'ignore',
        allowFailure: true,
      }).catch((failure: unknown) => failure);
      for (let waited = 0; !existsSync(log) && waited < 10000; waited += 50) {
        await Bun.sleep(50);
      }
      process.emit('SIGHUP', 'SIGHUP');
      outcome = await cancelled;
    });
    expect(outcome).toBeInstanceOf(Error);
    expect(stderr).toContain('検査失敗または取消: SIGHUP');
    expect(stderr).not.toContain('検査失敗または取消: SIGTERM');
    expect(readFileSync(log, 'utf8')).toBe('ready\nSIGTERM\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

test('BUN_OPTIONSで指定したpreloadは、実行するコマンドでだけ動き、監視プロセスでは動かない', async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'command-preload-'));
  try {
    const preloadedPids = join(dir, 'preloaded-pids');
    const preload = join(dir, 'preload.ts');
    await writeFile(
      preload,
      `require('node:fs').appendFileSync(${JSON.stringify(preloadedPids)}, process.pid + '\\n');\n`,
    );
    const command = join(dir, 'command.ts');
    await writeFile(command, '');
    await run([process.execPath, command], {
      env: { ...envWithoutOuterRecorder(), BUN_OPTIONS: `--preload=${preload}` },
      stdout: 'ignore',
    });
    expect(readFileSync(preloadedPids, 'utf8').trim().split('\n')).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
