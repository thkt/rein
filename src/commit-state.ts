import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { HookInput } from './commit-protocol.ts';
import {
  optionalObject,
  errorMessage,
  isRecord,
  isStringArray,
  nonblank,
  sha256,
  tryRead,
} from './values.ts';

function stateFile(session: string, top: string, kind: string) {
  return join(tmpdir(), 'rein-commit-hook', sha256(JSON.stringify([session, top, kind])));
}

export function stateFiles(session: string | undefined, top: string) {
  if (session === undefined) {
    return undefined;
  }
  const path = (kind: string) => stateFile(session, top, kind);
  return { cursor: path('cursor'), success: path('success'), unavailable: path('unavailable') };
}

export function writeState(path: string, value: Record<string, unknown>, replace = true) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(value));
  try {
    if (replace) {
      renameSync(temporary, path);
    } else {
      linkSync(temporary, path);
    }
    return true;
  } catch (error) {
    if (isRecord(error) && error.code === 'EEXIST') {
      return false;
    }
    throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function guarded<T>(notices: string[], action: () => T) {
  try {
    return action();
  } catch (error) {
    notices.push(`rein commit hook: commitの後の検査を準備できません: ${errorMessage(error)}`);
    return undefined;
  }
}

export function callKey(hook: HookInput) {
  if (process.env.REIN_FULL !== undefined || process.env.REIN_BASE !== undefined) {
    return undefined;
  }
  if (!nonblank(hook.call) || !nonblank(hook.session) || !nonblank(hook.command)) {
    return undefined;
  }
  return sha256(JSON.stringify([hook.host, hook.call, hook.command]));
}

export function takeSuccess(path: string, hook: HookInput) {
  const claimed = `${path}.${randomUUID()}.tmp`;
  const stored = tryRead(() => {
    renameSync(path, claimed);
    const value = optionalObject(claimed);
    rmSync(claimed, { force: true });
    return value;
  });
  if (!stored || !nonblank(stored.call) || stored.call !== callKey(hook)) {
    return undefined;
  }
  const { print, directories } = stored;
  return nonblank(print) && isStringArray(directories) ? { print, directories } : undefined;
}

export function callFile({ session, call, host }: HookInput) {
  return session !== undefined && call !== undefined
    ? stateFile(session, call, `start:${host}`)
    : undefined;
}

export function takeStart(path: string | undefined) {
  if (path === undefined) {
    return undefined;
  }
  return tryRead(() => {
    const start = optionalObject(path)?.cwd;
    rmSync(path);
    return nonblank(start) ? start : undefined;
  });
}
