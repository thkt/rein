export const verifiedVersion = 1;

export function matchesVerification(
  version: unknown,
  comparison: unknown,
  basis: unknown,
  currentComparison: string,
  currentBasis: string,
) {
  return version === verifiedVersion && comparison === currentComparison && basis === currentBasis;
}

export function verificationAction(
  outcome: { kind: 'ran'; full: boolean } | { kind: 'exempt' },
  audit: boolean,
  requested: boolean,
) {
  if (audit || outcome.kind !== 'ran' || !outcome.full) {
    return 'skip';
  }
  return requested ? 'saveAndConfirm' : 'save';
}

export function readableFiles(paths: string[], hashOf: (path: string) => string | undefined) {
  return paths.flatMap((path) => {
    const hash = hashOf(path);
    return hash === undefined || hash === 'unreadable' ? [] : [[path, hash] as const];
  });
}

export function unchangedFiles(
  readable: (readonly [string, string])[],
  recorded: Record<string, string> | undefined,
) {
  const paths = new Set(readable.map(([path]) => path));
  if (!recorded || Object.keys(recorded).some((path) => !paths.has(path))) {
    return new Set<string>();
  }
  return new Set(readable.filter(([path, hash]) => recorded[path] === hash).map(([path]) => path));
}
