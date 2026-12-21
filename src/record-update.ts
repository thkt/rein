export function shouldSaveRecords(audit: boolean, retry: boolean, settled: boolean) {
  return !audit && (!retry || settled);
}

export function checkedEntry<T>(
  paths: string[],
  settled: boolean,
  changed: ((path: string) => boolean) | undefined,
  create: () => T | undefined,
  consistent: () => boolean,
) {
  if (!settled || changed === undefined || paths.some(changed)) {
    return undefined;
  }
  const entry = create();
  return entry !== undefined && consistent() ? entry : undefined;
}

export type FileUpdate = 'keepPrevious' | 'dropRecord' | { inputs: Set<string>; failed: boolean };

export function fileUpdate(
  modules: Set<string> | undefined,
  previous: Set<string> | undefined,
  result: { failed: boolean; passed: number; skipped: number } | undefined,
  allowSkipped: boolean,
): FileUpdate {
  if (modules === undefined) {
    return 'keepPrevious';
  }
  if (!result || result.failed) {
    const inputs = previous?.union(modules);
    if (inputs === undefined && result?.failed !== true) {
      return 'dropRecord';
    }
    return { inputs: inputs ?? modules, failed: true };
  }
  return result.passed > 0 && (allowSkipped || result.skipped === 0)
    ? { inputs: modules, failed: false }
    : 'dropRecord';
}

export function retryFiles(quality: string[], entries: ReadonlyMap<string, { failed?: boolean }>) {
  return quality.filter((file) => entries.get(file)?.failed === true);
}
