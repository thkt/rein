import { matchesVerification, verifiedVersion } from '../src/verified.ts';

type Key = 'a' | 'b';
let comparison: Key = 'a';
let basis: Key = 'a';
let savedComparison: Key = 'a';
let savedBasis: Key = 'a';
let version = 0;

export function change(base: Key, inputs: Key) {
  comparison = base;
  basis = inputs;
}

export function save() {
  savedComparison = comparison;
  savedBasis = basis;
  version = verifiedVersion;
}

export function invalidate(invalid: 0 | 2) {
  version = invalid;
}

export function exactMatch() {
  const reusable = matchesVerification(version, savedComparison, savedBasis, comparison, basis);
  if (version !== verifiedVersion || savedComparison !== comparison || savedBasis !== basis) {
    return !reusable;
  }
  return reusable;
}
