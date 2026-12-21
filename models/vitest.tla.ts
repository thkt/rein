import { completedRun, passStatus, fileStatus } from '../src/vitest-policy.ts';

type Group = 'none' | 'a' | 'b' | 'both' | 'extra';
type Counts = 'none' | 'skipped' | 'mixed' | 'passed';
let selected: 'a' | 'b' | 'both' = 'a';
let completed: Group = 'none';
let counts: Counts = 'none';
let success = false;
let allowSkipped = false;

export function report(result: Counts, ok: boolean, skip: boolean) {
  counts = result;
  success = ok;
  allowSkipped = skip;
}

export function files(request: 'a' | 'b' | 'both', results: Group) {
  selected = request;
  completed = results;
}

function group(value: Group) {
  if (value === 'none') return [];
  if (value === 'extra') return ['a', 'b', 'outside'];
  return value === 'both' ? ['a', 'b'] : [value];
}

export function requiredFiles() {
  const status = fileStatus(['a', 'b'], group(selected), new Set(group(completed)));
  if (completed === 'extra' || completed === 'none') return status === 'outside';
  if (completed === 'both' || completed === selected) return status === 'complete';
  return status === 'missing';
}

export function successfulTests() {
  const total = counts === 'none' ? 0 : 2;
  const passed = counts === 'mixed' ? 1 : counts === 'passed' ? 2 : 0;
  if (completedRun(success, total) !== (success && counts !== 'none')) return false;
  const status = passStatus(passed, total, allowSkipped);
  if (counts === 'none' || counts === 'skipped') return status === 'empty';
  if (counts === 'mixed' && !allowSkipped) return status === 'skipped';
  return status === 'passed';
}

export function numericCountsOnly() {
  return (
    !completedRun(true, 0.5) &&
    !completedRun(true, 9007199254740992) &&
    passStatus(3, 2, allowSkipped) === 'empty' &&
    passStatus(0.5, 2, allowSkipped) === 'empty' &&
    !completedRun(success, '2') &&
    !completedRun('true', 2) &&
    passStatus('1', 2, allowSkipped) === 'empty' &&
    passStatus(undefined, 2, allowSkipped) === 'empty'
  );
}
