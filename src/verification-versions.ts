import { nonblank, sha256 } from './values.ts';

export function fingerprint(contents: Buffer) {
  return `${contents.length}:${sha256(contents)}`;
}

export function preservedVersion(
  before: string | null,
  after: string | null,
  position: 'prefix' | 'anywhere' = 'anywhere',
) {
  if (!nonblank(before) || after === null) {
    return undefined;
  }
  const retained = position === 'prefix' ? after.startsWith(before) : after.includes(before);
  return retained ? fingerprint(Buffer.from(before)) : undefined;
}

export function retainedEvidence(contents: Buffer | undefined, version: string) {
  if (!contents) {
    return false;
  }
  const [length, digest] = version.split(':');
  return digest === undefined
    ? sha256(contents) === version
    : fingerprint(contents.subarray(0, Number(length))) === version;
}
