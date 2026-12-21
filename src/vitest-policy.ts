export function completedRun(success: unknown, total: unknown) {
  return success === true && typeof total === 'number' && total > 0;
}

export function passStatus(passed: unknown, total: unknown, allowSkipped: boolean) {
  if (typeof passed !== 'number' || !(passed > 0)) {
    return 'empty';
  }
  return allowSkipped || passed === total ? 'passed' : 'skipped';
}

export function fileStatus(quality: string[], selected: string[], completed: Set<string>) {
  if (completed.size === 0 || !completed.isSubsetOf(new Set(quality))) {
    return 'outside';
  }
  return selected.every((file) => completed.has(file)) ? 'complete' : 'missing';
}
