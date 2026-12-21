import { chooseRecord, type Entry } from '../src/record-reuse.ts';

type Candidate = 'absent' | 'pass' | 'fail' | 'old' | 'oldFailure' | 'changed';
type Local =
  | 'missing'
  | 'rejected'
  | 'absent'
  | 'pass'
  | 'fail'
  | 'old'
  | 'oldFailure'
  | 'changed'
  | 'changedFailure';
let local: Local = 'missing';
let first: Candidate = 'absent';
let second: Candidate = 'absent';
let inDiff = false;

export function checkout(state: Local) {
  local = state;
}

export function updateFirst(state: Candidate) {
  first = state;
}

export function updateSecond(state: Candidate) {
  second = state;
}

export function modify(inputChanged: boolean) {
  inDiff = inputChanged;
}

function entry(state: Local): Entry | undefined {
  if (state === 'missing' || state === 'rejected' || state === 'absent') return undefined;
  return {
    basis: state === 'old' || state === 'oldFailure' ? 'old' : 'current',
    inputs: { source: state === 'changed' || state === 'changedFailure' ? 'previous' : 'now' },
    ...(state === 'fail' || state === 'oldFailure' || state === 'changedFailure'
      ? { failed: true as const }
      : {}),
  };
}

function records(candidate: Entry | undefined) {
  const entries = new Map<string, Entry>([['other', { basis: 'current', inputs: {} }]]);
  if (candidate) entries.set('test', candidate);
  return entries;
}

function valid(state: Local) {
  return (
    state === 'pass' ||
    state === 'fail' ||
    ((state === 'changed' || state === 'changedFailure') && inDiff)
  );
}

function localKind() {
  return local === 'missing' || local === 'rejected' ? local : 'valid';
}

export function localFailureAndCandidateOrder() {
  const here = entry(local);
  const a = entry(first);
  const b = entry(second);
  let consulted = false;
  const result = chooseRecord(
    'test',
    localKind(),
    here,
    'current',
    () => {
      consulted = true;
      return [records(a), records(b)];
    },
    () => inDiff,
    () => 'now',
  );
  const borrow = local === 'missing' || local === 'old';
  if (consulted !== borrow) return false;
  if (valid(local)) return result.first === here && !result.stale;
  if (borrow && valid(first)) return result.first === a && !result.stale;
  if (borrow && valid(second)) return result.first === b && !result.stale;
  const hasCandidate = here !== undefined || (borrow && (a !== undefined || b !== undefined));
  return result.first === undefined && result.stale === hasCandidate;
}
