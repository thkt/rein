type Result = { timedOut: boolean; code: number | null; signal: string | null };

export function mutationResult(result: Result, report: () => string[] | undefined) {
  if (result.timedOut) {
    return 'timeout';
  }
  if (result.code === 0) {
    return 'unchanged';
  }
  if (result.signal !== null) {
    return 'signal';
  }
  const failed = report();
  if (failed === undefined) {
    return 'unreadable';
  }
  return failed.length === 0 ? 'empty' : failed;
}

export function controlResult(result: Result) {
  if (result.timedOut) {
    return 'timeout';
  }
  return result.code === 0 ? 'killed' : 'failed';
}
