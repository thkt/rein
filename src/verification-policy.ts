export type Evidence = [string, string][];

export function existingDetection(existing: boolean, knownVersions: number, missed: boolean) {
  return existing || (knownVersions === 0 && !missed);
}

export function retainedFiles(
  evidence: Evidence,
  retained: (path: string, version: string) => boolean,
) {
  const valid = evidence.every(([path, version]) => retained(path, version));
  return { valid, files: valid ? evidence.map(([path]) => path) : [] };
}
