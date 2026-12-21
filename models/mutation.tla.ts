import { controlResult, mutationResult } from '../src/mutation-judgment.ts';

type Exit = 'pass' | 'fail' | 'error' | 'signal' | 'timeout' | 'latePass';
type Report = 'missing' | 'empty' | 'failed' | 'multiple';
let mutant: Exit = 'pass';
let report: Report = 'missing';
let control: Exit = 'pass';

export function run(outcome: Exit, files: Report) {
  mutant = outcome;
  report = files;
}

export function confirm(outcome: Exit) {
  control = outcome;
}

function result(outcome: Exit) {
  return {
    timedOut: outcome === 'timeout' || outcome === 'latePass',
    code:
      outcome === 'pass' || outcome === 'latePass'
        ? 0
        : outcome === 'fail'
          ? 1
          : outcome === 'error'
            ? 2
            : null,
    signal: outcome === 'signal' ? 'SIGTERM' : null,
  };
}

function observeMutant() {
  return mutationResult(result(mutant), () =>
    report === 'missing'
      ? undefined
      : report === 'empty'
        ? []
        : report === 'multiple'
          ? ['a', 'b']
          : ['a'],
  );
}

export function requiresEvidence() {
  const failed = observeMutant();
  if (mutant === 'pass') return failed === 'unchanged';
  if (mutant === 'timeout' || mutant === 'latePass') return failed === 'timeout';
  if (mutant === 'signal') return failed === 'signal';
  if (report === 'missing') return failed === 'unreadable';
  if (report === 'empty') return failed === 'empty';
  return Array.isArray(failed) && failed.join(',') === (report === 'multiple' ? 'a,b' : 'a');
}

export function noFalseKill() {
  const failed = observeMutant();
  const killed = Array.isArray(failed) && controlResult(result(control)) === 'killed';
  return (
    killed ===
    ((mutant === 'fail' || mutant === 'error') &&
      (report === 'failed' || report === 'multiple') &&
      control === 'pass')
  );
}

export function distinguishTimeout() {
  return (
    (controlResult(result(control)) === 'timeout') ===
    (control === 'timeout' || control === 'latePass')
  );
}
