import { existingDetection, retainedFiles, type Evidence } from '../src/verification-policy.ts';

let missed = false;
let existing = false;
let known = false;
let evidence: Evidence = [];
let a = 'original';
let b = 'original';

export function miss() {
  missed = true;
  evidence = [];
}

export function detect(edited: boolean, both: boolean) {
  if (edited) {
    known = true;
    a = 'versionA';
    if (both) b = 'versionB';
  }
  existing = existingDetection(existing, known ? 1 : 0, missed);
  if (!existing && edited) {
    evidence = both
      ? [
          ['a', 'versionA'],
          ['b', 'versionB'],
        ]
      : [['a', 'versionA']];
  }
}

export function revert(path: 'a' | 'b') {
  if (path === 'a') a = 'original';
  else b = 'original';
}

export function onlyRetainedEdits() {
  const report = retainedFiles(evidence, (path, version) => (path === 'a' ? a : b) === version);
  if (existing || evidence.length === 0) return report.files.length === 0 && report.valid;
  if (a !== 'versionA' || (evidence.length === 2 && b !== 'versionB')) {
    return !report.valid && report.files.length === 0;
  }
  return report.valid && report.files.join('') === (evidence.length === 2 ? 'ab' : 'a');
}

export function noRetroactiveCredit() {
  if (existing) return existingDetection(true, known ? 1 : 0, missed);
  if (missed || known) return !existingDetection(false, known ? 1 : 0, missed);
  return existingDetection(false, 0, false);
}
