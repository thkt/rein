import { batchStatus, noAffectedTests } from '../src/batch-policy.ts';

type Files = 'none' | 'a' | 'b' | 'both';
let reported: Files = 'none';
let recorded: Files = 'none';
let partial = false;
let success = true;
let failed = false;
let exists = true;
let notice = false;

export function output(hasReport: boolean, noTests: boolean) {
  exists = hasReport;
  notice = noTests;
}

export function observe(report: Files, loaded: Files) {
  reported = report;
  recorded = loaded;
  if (report === 'none') failed = false;
}

export function finish(changed: boolean, passed: boolean, hasFailure: boolean) {
  partial = changed;
  success = passed;
  failed = !passed && reported !== 'none' && hasFailure;
}

function files(group: Files) {
  if (group === 'both') return ['a', 'b'];
  if (group === 'none') return [];
  return [group];
}

function status() {
  const observed = files(recorded);
  return batchStatus({
    success,
    partial,
    candidates: 2,
    recorded: observed.length,
    reported: files(reported),
    loaded: (file) => observed.includes(file),
    hasFailure: () => failed,
  });
}

export function completeSuccess() {
  if (!success) return true;
  if (reported !== recorded) return status() === 'mismatch';
  if (!partial && reported !== 'both') return status() === 'missing';
  return status() === 'passed';
}

export function failedBatch() {
  if (success) return true;
  const missing = reported !== 'none' && recorded !== 'both' && reported !== recorded;
  if (!failed || missing || (!partial && reported !== 'both')) return status() === 'unusable';
  return status() === 'failed';
}

export function missingReport() {
  const empty = noAffectedTests(
    success,
    partial,
    files(recorded).length,
    () => exists,
    () => notice,
  );
  if (exists || !notice || recorded !== 'none') return !empty;
  return empty === (partial && success);
}
