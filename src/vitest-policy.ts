function positiveCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function completedRun(success: unknown, total: unknown) {
  return success === true && positiveCount(total);
}

export function passStatus(passed: unknown, total: unknown, allowSkipped: boolean) {
  if (!positiveCount(passed) || !positiveCount(total) || passed > total) {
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
