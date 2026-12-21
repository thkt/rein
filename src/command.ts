import {
  cancellationSignals,
  commandDisposition,
  reportedFailureExitCode,
} from './command-policy.ts';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type SpawnOptions } from 'node:child_process';
import { constants } from 'node:os';

import type { Readable } from 'node:stream';
import { assertObject, assertStringRecord, errorMessage, hasErrorCode } from './values.ts';

type CommandOptions = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdout: 'inherit' | 'capture' | 'ignore';
  allowFailure: boolean;
  displayedArgv: string[];
  timeoutMs: number;
};

type MonitorFlags = { allowFailure: boolean; relayStdout: boolean };
interface MonitorMessage extends MonitorFlags {
  argv: string[];
  env: NodeJS.ProcessEnv;
}
type Supervision =
  | MonitorFlags
  | {
      message: MonitorMessage;
      timeoutMs: number | undefined;
    };
type Child = ReturnType<typeof spawn>;

type ExitStatus = { code: number | null; signal: NodeJS.Signals | null };

function isSignal(value: unknown): value is NodeJS.Signals {
  return typeof value === 'string' && Object.hasOwn(constants.signals, value);
}

function exitStatus(value: unknown): ExitStatus {
  assertObject(value);
  const { code, signal } = value;
  const invalid = '監視プロセスから届いたコマンドの終わり方が不正です';
  assert(code === null || (typeof code === 'number' && Number.isSafeInteger(code)), invalid);
  assert(signal === null || isSignal(signal), invalid);
  return { code, signal };
}

function sendToParent(message: ExitStatus) {
  return new Promise<void>((done, fail) => {
    const sending = process.send?.(message, undefined, {}, (error: Error | null) =>
      error ? fail(error) : done(),
    );
    if (sending === undefined) {
      fail(new Error('内部の検査監視には親とのIPC接続が必要です'));
    }
  });
}

type Result = { error: Error } | ExitStatus;
type Failure = { error: unknown } | undefined;

interface CommandResult extends ExitStatus {
  stdout: string;
  stderr: string;
  timedOut: boolean;
}
export type Run = (argv: string[], options?: Partial<CommandOptions>) => Promise<CommandResult>;

export class FailureAlreadyReported extends Error {}

const sigkillAfterCancelMs = 1000;

export const pipeCloseWaitMs = 1000;

export function commandRunner(retryCommand: string): Run {
  return async (argv, options = {}) => {
    assert(argv[0] !== undefined && argv[0] !== '', '実行コマンドがありません');
    const {
      cwd = process.cwd(),
      env = process.env,
      stdout = 'inherit',
      allowFailure = false,
      displayedArgv = argv,
      timeoutMs,
    } = options;
    const log = stdout === 'inherit' ? console.log : console.error;
    const operation = stdout === 'capture' ? '収集' : '実行';
    log(`${operation}: ${displayedArgv.join(' ')}; 再実行: ${retryCommand}`);
    const monitorEnvWithoutPreloads = { ...env };
    delete monitorEnvWithoutPreloads.BUN_OPTIONS;
    delete monitorEnvWithoutPreloads.NODE_OPTIONS;
    return superviseCommand(
      process.execPath,
      ['--no-env-file', import.meta.path],
      {
        stdio: ['inherit', stdout === 'capture' ? 'pipe' : stdout, 'pipe', 'ipc'],
        cwd,
        env: monitorEnvWithoutPreloads,
      },
      {
        message: {
          argv,
          env,
          allowFailure,
          relayStdout: stdout === 'inherit' && !process.stdout.isTTY,
        },
        timeoutMs,
      },
    );
  };
}

function keepMonitoringAfterParentPipeCloses() {
  process.exitCode = 1;
  if (process.connected) {
    process.disconnect?.();
  }
}

async function runMonitor() {
  assert(
    process.connected && typeof process.send === 'function',
    '内部の検査監視には親とのIPC接続が必要です',
  );
  const input: unknown = await new Promise((done, fail) => {
    const disconnected = () => {
      process.off('message', received);
      fail(new Error('検査の開始前に親との接続が切れました'));
    };
    const received = (value: unknown) => {
      process.off('disconnect', disconnected);
      done(value);
    };
    process.once('disconnect', disconnected);
    process.once('message', received);
  });
  assertObject(input);
  const { argv, env, allowFailure = false, relayStdout } = input;
  assert(typeof allowFailure === 'boolean');
  assert(typeof relayStdout === 'boolean');
  assert(Array.isArray(argv) && argv.length > 0 && argv.every((arg) => typeof arg === 'string'));
  assertStringRecord(env);
  process.stderr.on('error', keepMonitoringAfterParentPipeCloses);
  const [command, ...args] = argv;
  assert(command !== undefined && command !== '', '実行コマンドがありません');
  await superviseCommand(
    command,
    args,
    {
      stdio: ['inherit', relayStdout ? 'pipe' : 'inherit', 'pipe'],
      cwd: process.cwd(),
      env,
    },
    { relayStdout, allowFailure },
  );
}

function commandResult(
  result: Result,
  failure: Failure,
  cancelledBy: NodeJS.Signals | undefined,
  output: { stdout: string; stderr: string },
  allowFailure: boolean,
  childReports: boolean,
  reported: ExitStatus | undefined,
  timedOut = false,
): CommandResult {
  if ('error' in result) {
    throw result.error;
  }
  const disposition = commandDisposition({
    code: result.code,
    signal: result.signal,
    monitorFailed: failure !== undefined,
    timedOut,
    cancelled: cancelledBy !== undefined,
    allowFailure,
    childReports,
  });
  if (disposition === 'monitorFailure') {
    assert.fail(`子プロセスの終了を確認できません: ${String(failure?.error)}`);
  }
  if (disposition === 'timeout') {
    return { ...output, code: null, signal: null, timedOut };
  }
  if (disposition === 'diagnosed') {
    throw new FailureAlreadyReported('監視プロセスが診断を表示しました');
  }
  if (disposition === 'failed') {
    const reason = cancelledBy ?? result.signal ?? result.code;
    assert.fail(`検査失敗または取消: ${reason}`);
  }
  if (result.signal !== null) {
    console.error(`コマンドが${result.signal}で終わりました`);
  }
  if (disposition === 'direct') {
    return { ...output, code: result.code, signal: result.signal, timedOut };
  }
  assert(reported, '監視プロセスからコマンドの終わり方が届きません');
  return { ...output, ...reported, timedOut };
}

type Kill = (pid: number, signal: NodeJS.Signals) => void;

export function signalProcessGroup(
  pgid: number,
  signal: NodeJS.Signals,
  kill: Kill = (pid, sent) => process.kill(pid, sent),
  readProcessList: () => string = listProcesses,
): Failure {
  try {
    kill(-pgid, signal);
  } catch (error) {
    if (hasErrorCode(error, 'ESRCH')) {
      return undefined;
    }
    if (!hasErrorCode(error, 'EPERM')) {
      return { error };
    }
    return deniedGroupFailure(pgid, error, readProcessList);
  }
  return undefined;
}

const maxExitChecks = 5;

function deniedGroupFailure(pgid: number, error: unknown, readProcessList: () => string): Failure {
  try {
    for (let check = 0; check < maxExitChecks; check++) {
      const states = liveMemberStates(readProcessList(), pgid);
      if (states.length === 0) {
        return undefined;
      }
      if (states.some((stat) => !stat.includes('E', 1))) {
        break;
      }
    }
    return { error };
  } catch (listError) {
    if (hasErrorCode(listError, 'EPERM')) {
      console.error(
        `プロセスグループ${pgid}の終了を確かめられません。psの起動が拒否されました: ${errorMessage(listError)}`,
      );
      return undefined;
    }
    return {
      error: new Error(
        `${errorMessage(error)}。プロセスの一覧を読めません: ${errorMessage(listError)}`,
        { cause: error },
      ),
    };
  }
}

function listProcesses() {
  const result = spawnSync('ps', ['-A', '-o', 'pid=,pgid=,stat='], { encoding: 'utf8' });
  if (result.error) {
    throw result.error;
  }
  assert(
    result.status === 0,
    `psが${result.signal ?? result.status}で終わりました: ${result.stderr.trim()}`,
  );
  return result.stdout;
}

export function liveMemberStates(processList: string, pgid: number) {
  return processList.split('\n').flatMap((line) => {
    const [, group, stat] = line.trim().split(/\s+/);
    return Number(group) === pgid && stat !== undefined && !stat.startsWith('Z') ? [stat] : [];
  });
}

function relay(output: Readable) {
  process.stdout.on('error', () => {
    output.unpipe(process.stdout);
    output.resume();
  });
  output.pipe(process.stdout, { end: false });
}

const relayDrainLimitBytes = 1024 * 1024;
const keptStderrChars = 4096;

function drainRelay(output: Readable) {
  output.unpipe(process.stdout);
  let drainedBytes = 0;
  output.on('data', (chunk: Buffer) => {
    drainedBytes += chunk.length;
    if (drainedBytes > relayDrainLimitBytes) {
      console.error(
        `出力のpipe: 終了したプロセスの標準出力のpipeへ、別のプロセスが${relayDrainLimitBytes}バイトを超えて書き続けるため、閉じるのを待たずに終えます`,
      );
      output.destroy();
      return;
    }
    if (!process.stdout.destroyed) {
      process.stdout.write(chunk);
    }
  });
  output.resume();
}

async function superviseCommand(
  executable: string,
  args: string[],
  options: SpawnOptions,
  command: Supervision,
): Promise<CommandResult> {
  const monitorsParent = !('message' in command);
  assert(!monitorsParent || process.connected, '検査の開始前に親との接続が切れました');
  let firstFailure: Failure;
  const stop = (child: Child, signal: NodeJS.Signals) => {
    if (child.pid === undefined) {
      return;
    }
    const sent = signal === 'SIGHUP' && monitorsParent ? 'SIGTERM' : signal;
    const signalFailure = signalProcessGroup(child.pid, sent);
    firstFailure ??= signalFailure;
  };
  let active: Child | undefined;
  let cancelledBy: NodeJS.Signals | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let pipeWait: ReturnType<typeof setTimeout> | undefined;
  let limitTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let stdout = '';
  let stdoutBytes = 0;
  let stderr = '';
  let reported: ExitStatus | undefined;
  let reportFailure: Failure;
  const cancel = (signal: NodeJS.Signals) => {
    const child = active;
    if (child === undefined) {
      return;
    }
    const first = cancelledBy === undefined;
    cancelledBy ??= signal;
    stop(child, signal);
    if (first && monitorsParent) {
      killTimer = setTimeout(() => stop(child, 'SIGKILL'), sigkillAfterCancelMs);
      killTimer.unref();
    }
  };
  const terminate = () => cancel('SIGTERM');
  const collect = (chunk: string) => {
    stdoutBytes += Buffer.byteLength(chunk);
    if (stdoutBytes > 64 * 1024 * 1024) {
      firstFailure ??= { error: new Error('テスト収集の出力が64MiBを超えました') };
      cancel('SIGTERM');
    } else {
      stdout += chunk;
    }
  };
  const sent = (error: Error | null) => {
    if (error) {
      firstFailure ??= { error };
      cancel('SIGKILL');
    }
  };
  for (const signal of cancellationSignals) {
    process.on(signal, cancel);
  }
  if (monitorsParent) {
    process.on('disconnect', terminate);
  }
  try {
    const result = await new Promise<Result>((done) => {
      const child = spawn(executable, args, { ...options, detached: true, serialization: 'json' });
      const relayed = monitorsParent && command.relayStdout ? child.stdout : null;
      child.once('error', (error) => done({ error }));
      child.once('close', (code, signal) => {
        active = undefined;
        clearTimeout(killTimer);
        clearTimeout(limitTimer);
        done({ code, signal });
      });
      child.once('exit', () => {
        stop(child, 'SIGKILL');
        if (relayed !== null) {
          drainRelay(relayed);
        }
        pipeWait = setTimeout(() => {
          for (const [name, pipe] of [
            ['標準出力', child.stdout],
            ['標準エラー', child.stderr],
          ] as const) {
            if (pipe !== null && !pipe.readableEnded && !pipe.destroyed) {
              console.error(
                `出力のpipe: 終了したプロセスの${name}のpipeを、別のプロセスが${pipeCloseWaitMs}ミリ秒たっても開いたままのため、閉じるのを待たずに終えます`,
              );
            }
            pipe?.destroy();
          }
        }, pipeCloseWaitMs);
      });
      assert(child.stderr);
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        if (!process.stderr.destroyed) {
          process.stderr.write(chunk);
        }
        if (!monitorsParent && stderr.length < keptStderrChars) {
          stderr += chunk.slice(0, keptStderrChars - stderr.length);
        }
      });
      if (relayed === null) {
        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', collect);
      } else {
        relay(relayed);
      }
      if (!monitorsParent) {
        child.on('message', (message: unknown) => {
          try {
            reported = exitStatus(message);
          } catch (error) {
            reportFailure ??= { error };
          }
        });
      }
      active = child;
      if (!monitorsParent) {
        child.send(command.message, sent);
        if (command.timeoutMs !== undefined) {
          limitTimer = setTimeout(() => {
            timedOut = true;
            console.error(
              `時間の上限（${command.timeoutMs}ミリ秒）を超えたため、コマンドを止めます`,
            );
            stop(child, 'SIGTERM');
          }, command.timeoutMs);
        }
      }
    });
    const output = commandResult(
      result,
      firstFailure ?? reportFailure,
      cancelledBy,
      { stdout, stderr },
      monitorsParent && command.allowFailure,
      !monitorsParent,
      reported,
      timedOut,
    );
    if (monitorsParent && process.connected) {
      await sendToParent({ code: output.code, signal: output.signal });
    }
    return output;
  } finally {
    for (const signal of cancellationSignals) {
      process.off(signal, cancel);
    }
    process.off('disconnect', terminate);
    clearTimeout(pipeWait);
    clearTimeout(killTimer);
    clearTimeout(limitTimer);
    if (monitorsParent && process.connected) {
      process.disconnect?.();
    }
  }
}

if (import.meta.main) {
  try {
    await runMonitor();
  } catch (error) {
    if (!(error instanceof FailureAlreadyReported)) {
      console.error(`rein未完了: ${errorMessage(error)}`);
    }
    process.exitCode = reportedFailureExitCode;
  }
}
