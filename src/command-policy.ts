export const reportedFailureExitCode = 79;

export const cancellationSignals = [
  'SIGINT',
  'SIGTERM',
  'SIGHUP',
] as const satisfies readonly NodeJS.Signals[];

type Completion = {
  code: number | null;
  signal: string | null;
  monitorFailed: boolean;
  timedOut: boolean;
  cancelled: boolean;
  allowFailure: boolean;
  childReports: boolean;
};

export function commandDisposition(status: Completion) {
  if (status.monitorFailed) {
    return 'monitorFailure';
  }
  if (status.timedOut && !status.cancelled) {
    return 'timeout';
  }
  const failed = status.allowFailure
    ? cancellationSignals.some((signal) => signal === status.signal)
    : status.code !== 0;
  if (status.cancelled || failed) {
    return status.childReports && status.code === reportedFailureExitCode ? 'diagnosed' : 'failed';
  }
  return status.childReports ? 'reported' : 'direct';
}
