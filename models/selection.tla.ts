import { forcesFullRun, needsAll, unreachedReason } from '../src/selection-policy.ts';

let mapped = false;
let assurance = false;
let declared = false;
let mutants = false;
let onlyAssurance = false;
let verified = false;
let untracked = false;
type Change = 'global' | 'deletedVitest' | 'presentVitest' | 'bun';
let change: Change = 'bun';
let record = false;

export function configure(rule: boolean, slow: boolean, exempt: boolean, mutant: boolean) {
  mapped = rule;
  assurance = slow;
  declared = exempt;
  mutants = mutant;
}

export function observe(slowOnly: boolean, known: boolean, fresh: boolean) {
  onlyAssurance = slowOnly;
  verified = known;
  untracked = fresh;
}

export function force(input: Change, missingRecord: boolean) {
  change = input;
  record = missingRecord;
}

export function noUnsafeSkip() {
  const reason = unreachedReason({
    mapped,
    assurance,
    declared,
    mutantsRecord: mutants,
    onlyAssurance,
    verified,
    untracked,
  });
  const full = forcedByInput();
  const all = needsAll(
    full,
    reason === 'unreached' ? 1 : 0,
    reason === 'untracked' ? 1 : 0,
    record,
  );
  if (full || record) return all;
  if (declared || verified) return !all;
  if (mapped || (!assurance && !onlyAssurance)) {
    return all && reason === (untracked ? 'untracked' : 'unreached');
  }
  return !all;
}

function forcedByInput() {
  return forcesFullRun(
    verified,
    change === 'global',
    declared,
    change === 'deletedVitest' || change === 'presentVitest',
    () => change !== 'deletedVitest',
  );
}

export function forcedInputs() {
  const mustRun = !verified && (change === 'global' || (change === 'deletedVitest' && !declared));
  return forcedByInput() === mustRun;
}
