import { fileUpdate, retryFiles, shouldSaveRecords, checkedEntry } from '../src/record-update.ts';
import { firstBatch } from '../src/bun-execution.ts';

type Result = 'pass' | 'failA' | 'failB' | 'failBoth' | 'interrupt';
type Mode = 'normal' | 'retry' | 'audit' | 'auditRetry';
let savedAsExpected = true;
let failedA = false;
let failedB = false;
let needA = false;
let needB = false;
let last: Result = 'pass';

function record(previous: boolean, failed: boolean, settled: boolean) {
  const update = fileUpdate(
    new Set(['new']),
    previous ? new Set(['old']) : undefined,
    { failed, passed: failed ? 0 : 1, skipped: 0 },
    false,
  );
  const saved = checkedEntry(
    ['new'],
    settled,
    () => false,
    () => update,
    () => true,
  );
  return typeof saved === 'object' && saved.failed;
}

function failedTests(result: Result) {
  return {
    a: result === 'failA' || result === 'failBoth',
    b: result === 'failB' || result === 'failBoth',
  };
}

function saveDecision(mode: Mode, retry: boolean, settled: boolean) {
  const save = shouldSaveRecords(mode === 'audit' || mode === 'auditRetry', retry, settled);
  return { save, expected: mode === 'normal' || (mode === 'retry' && settled) };
}

export function run(mode: Mode, result: Result) {
  const retry = mode === 'retry' || mode === 'auditRetry';
  if (retry && !failedA && !failedB) return;
  last = result;
  const settled = result !== 'interrupt';
  const { save, expected } = saveDecision(mode, retry, settled);
  savedAsExpected = save === expected;
  const { a, b } = failedTests(result);
  if (save) {
    if (!retry || failedA) failedA = record(failedA, a, settled);
    if (!retry || failedB) failedB = record(failedB, b, settled);
  }
  if (mode === 'normal') {
    needA = a;
    needB = b;
  } else if (mode === 'retry' && settled) {
    needA = needA && a;
    needB = needB && b;
  }
}

export function saveEligibility() {
  return savedAsExpected;
}

export function retryFailedOnly() {
  const entries = new Map([
    ['a', { failed: failedA }],
    ['b', { failed: failedB }],
    ['outside', { failed: true }],
  ]);
  const quality = ['a', 'b'];
  const retry = retryFiles(quality, entries);
  const first = firstBatch(quality, retry, retry);
  if (!needA && !needB) return first === undefined;
  return (
    first?.batch === 'selected' && first.files.join('') === (needA ? 'a' : '') + (needB ? 'b' : '')
  );
}

export function preserveInputs() {
  const failed = last === 'failA' || last === 'failBoth';
  const update = fileUpdate(
    new Set(['new']),
    new Set(['old']),
    { failed, passed: failed ? 0 : 1, skipped: 0 },
    false,
  );
  return (
    typeof update === 'object' &&
    update.failed === failed &&
    update.inputs.has('old') === failed &&
    update.inputs.has('new')
  );
}

export function missingResult() {
  const modules = new Set(['new']);
  const previous = failedA ? new Set(['old']) : undefined;
  const update = fileUpdate(modules, previous, undefined, false);
  if (!failedA) return update === 'dropRecord';
  return (
    typeof update === 'object' &&
    update.failed &&
    update.inputs.has('old') &&
    update.inputs.has('new')
  );
}

export function noPassingTests() {
  const skipped = { failed: false, passed: 0, skipped: 1 };
  return fileUpdate(new Set(['new']), undefined, skipped, true) === 'dropRecord';
}
