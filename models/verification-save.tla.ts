import { matchesVerification, verificationAction, verifiedVersion } from '../src/verified.ts';

type Run = 'full' | 'partial' | 'exempt';
type Version = 'a' | 'b';
let saved: Version | 'none' = 'none';
let lastFull: Version | 'none' = 'none';
let basis: Version = 'a';
let confirmed = false;
let expectedConfirmation = false;

export function execute(version: Version, result: Run, audit: boolean, requested: boolean) {
  basis = version;
  const outcome =
    result === 'exempt'
      ? { kind: 'exempt' as const }
      : { kind: 'ran' as const, full: result === 'full' };
  const action = verificationAction(outcome, audit, requested);
  if (action !== 'skip') saved = version;
  confirmed = action === 'saveAndConfirm';
  if (!audit && result === 'full') lastFull = version;
  expectedConfirmation = !audit && result === 'full' && requested;
}

export function lastSuccessfulFullRun() {
  return saved === lastFull && confirmed === expectedConfirmation;
}

export function reuseAfterRun() {
  const version = saved === 'none' ? 0 : verifiedVersion;
  const reusable = matchesVerification(version, 'base', saved, 'base', basis);
  return reusable === (lastFull === basis);
}
