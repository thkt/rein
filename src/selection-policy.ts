type Unreached = {
  mapped: boolean;
  assurance: boolean;
  declared: boolean;
  mutantsRecord: boolean;
  onlyAssurance: boolean;
  verified: boolean;
  untracked: boolean;
};

export function unreachedReason(input: Unreached) {
  const { mapped, assurance, declared, mutantsRecord, onlyAssurance, verified, untracked } = input;
  if (!mapped && assurance) {
    return 'assurance';
  }
  if (declared) {
    return mutantsRecord ? 'mutantsRecord' : 'ignored';
  }
  if (!mapped && onlyAssurance) {
    return 'assuranceReach';
  }
  if (verified) {
    return 'verified';
  }
  return untracked ? 'untracked' : 'unreached';
}

export function needsAll(full: boolean, unreached: number, untracked: number, record: boolean) {
  return full || unreached + untracked > 0 || record;
}

export function forcesFullRun(
  verified: boolean,
  global: boolean,
  declared: boolean,
  vitest: boolean,
  exists: () => boolean,
) {
  return !verified && (global || (!declared && vitest && !exists()));
}
