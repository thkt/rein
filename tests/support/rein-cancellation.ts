import { expect } from 'bun:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord } from './json.ts';
import { bunArgsOfGeneratedAffected, baseEnv, setup } from './rein-batch.ts';
import type { Fixture } from './rein-batch.ts';

export const affectedRuntimeArgvUnderBun = [process.execPath, ...bunArgsOfGeneratedAffected];
export const affectedRuntimeArgvUnderNode = ['node', 'scripts/rein/runtime.mjs', 'affected'];

export function applyCommand(f: Fixture) {
  return [
    process.execPath,
    setup,
    'apply',
    '--repo',
    f.repo,
    '--feedback-command',
    'bun run check:affected',
  ];
}

export function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    assert(isRecord(error) && error.code === 'ESRCH', String(error));
    return false;
  }
}

export function forceKill(pid: number) {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    assert(isRecord(error) && error.code === 'ESRCH', String(error));
  }
}

async function becomesTrueWithin(condition: () => boolean, timeoutMs: number) {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() >= deadline) {
      return false;
    }
    await Bun.sleep(10);
  }
  return true;
}

export async function waitFor(condition: () => boolean, message: () => string, timeoutMs = 8000) {
  assert(await becomesTrueWithin(condition, timeoutMs), message());
}

export async function waitForPids(trace: string, message: () => string) {
  const writerFinishedCreatingAndWroteContent = () => existsSync(trace) && statSync(trace).size > 0;
  await waitFor(writerFinishedCreatingAndWroteContent, message);
  const observed: unknown = JSON.parse(readFileSync(trace, 'utf8'));
  assert(
    isRecord(observed) && typeof observed.child === 'number' && typeof observed.parent === 'number',
  );
  return { child: observed.child, parent: observed.parent };
}

export async function cancelWithoutLeftovers(
  f: Fixture,
  argv: string[],
  how: 'SIGTERM' | 'SIGHUP' | 'group SIGKILL',
  env: NodeJS.ProcessEnv = {},
) {
  const [executable, ...args] = argv;
  assert(executable);
  const trace = join(f.signalsOutsideRepo, 'cancel-trace.json');
  const child = spawn(executable, args, {
    cwd: f.repo,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...baseEnv(f),
      CANCEL_TRACE: trace,
      CANCEL_STARTED: join(f.signalsOutsideRepo, 'test-started'),
      ...env,
    },
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (data: Buffer) => {
      output += data.toString();
    });
  }
  let code: number | null | undefined;
  let pipeClosed = false;
  const ended = new Promise<void>((done, fail) => {
    child.once('close', (status) => {
      code = status;
      pipeClosed = true;
      done();
    });
    child.once('error', fail);
  });
  const traced: number[] = [];
  try {
    const observed = await waitForPids(trace, () => `取消対象の処理へ到達しません: ${output}`);
    traced.push(observed.child, observed.parent);
    const aliveBefore = traced.map(alive);
    assert(child.pid !== undefined);
    if (how === 'group SIGKILL') {
      process.kill(-child.pid, 'SIGKILL');
    } else {
      child.kill(how);
    }
    const closed = await becomesTrueWithin(() => pipeClosed, 8000);
    const osCleanupAfterPipeCloseWaitMsSameAsProductSigkillGrace = 1000;
    await becomesTrueWithin(
      () => traced.every((pid) => !alive(pid)),
      osCleanupAfterPipeCloseWaitMsSameAsProductSigkillGrace,
    );
    expect({ closed, remaining: traced.filter(alive) }, output).toEqual({
      closed: true,
      remaining: [],
    });
    return { code, output, aliveBefore, confirmedGoneAt: Date.now() };
  } finally {
    const exitNotConfirmed = !pipeClosed || traced.some(alive);
    if (exitNotConfirmed) {
      for (const pid of [...traced, ...(child.pid === undefined ? [] : [child.pid])]) {
        forceKill(-pid);
        forceKill(pid);
      }
    }
    await ended;
    await waitFor(
      () => traced.every((pid) => !alive(pid)),
      () => 'テストの後始末で子プロセスが残りました',
    );
  }
}
