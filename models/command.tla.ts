import { commandDisposition } from '../src/command-policy.ts';

type Exit = 'ok' | 'error' | 'diagnosed' | 'SIGTERM' | 'SIGHUP' | 'SIGINT' | 'SIGKILL';
type Mode = 'strict' | 'allow' | 'supervised';
let exit: Exit = 'ok';
let mode: Mode = 'strict';
let timedOut = false;
let cancelled = false;
let monitorFailed = false;

export function finish(value: Exit, policy: Mode) {
  exit = value;
  mode = policy;
}

export function interrupt(timeout: boolean, cancel: boolean, failure: boolean) {
  timedOut = timeout;
  cancelled = cancel;
  monitorFailed = failure;
}

function disposition() {
  const code = exit === 'ok' ? 0 : exit === 'error' ? 1 : exit === 'diagnosed' ? 79 : null;
  return commandDisposition({
    code,
    signal: code === null ? exit : null,
    timedOut,
    cancelled,
    monitorFailed,
    allowFailure: mode === 'allow',
    childReports: mode === 'supervised',
  });
}

export function priority() {
  const outcome = disposition();
  if (monitorFailed) return outcome === 'monitorFailure';
  if (cancelled) return outcome === 'failed' || outcome === 'diagnosed';
  if (timedOut) return outcome === 'timeout';
  return true;
}

export function exitPolicy() {
  if (monitorFailed || (timedOut && !cancelled)) return true;
  const outcome = disposition();
  if (mode === 'supervised' && exit === 'diagnosed') return outcome === 'diagnosed';
  if (cancelled || exit === 'SIGTERM' || exit === 'SIGHUP' || exit === 'SIGINT')
    return outcome === 'failed';
  if (mode === 'allow') return outcome === 'direct';
  if (exit !== 'ok') return outcome === 'failed';
  return outcome === (mode === 'supervised' ? 'reported' : 'direct');
}
