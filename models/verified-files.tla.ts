import {
  matchesVerification,
  readableFiles,
  unchangedFiles,
  verifiedVersion,
} from '../src/verified.ts';

type Hash = 'absent' | 'unreadable' | 'missing' | 'one' | 'two';
let savedA: Hash = 'absent';
let savedB: Hash = 'absent';
let currentA: Hash = 'absent';
let currentB: Hash = 'absent';
let sameBasis = true;

export function saveA(value: Hash) {
  savedA = value;
}

export function saveB(value: Hash) {
  savedB = value;
}

export function readA(value: Hash) {
  currentA = value;
}

export function readB(value: Hash) {
  currentB = value;
}

export function environment(matches: boolean) {
  sameBasis = matches;
}

function snapshot(a: Hash, b: Hash) {
  return readableFiles(['a', 'b'], (path) => {
    const value = path === 'a' ? a : b;
    return value === 'absent' ? undefined : value;
  });
}

function known(hash: Hash) {
  return hash === 'one' || hash === 'two' || hash === 'missing';
}

export function onlyMatchingContents() {
  const saved = Object.fromEntries(snapshot(savedA, savedB));
  const matches = matchesVerification(
    verifiedVersion,
    'base',
    'old',
    'base',
    sameBasis ? 'old' : 'new',
  );
  const unchanged = unchangedFiles(snapshot(currentA, currentB), matches ? saved : undefined);
  const intact =
    sameBasis && (!known(savedA) || known(currentA)) && (!known(savedB) || known(currentB));
  return (
    Object.hasOwn(saved, 'a') === known(savedA) &&
    Object.hasOwn(saved, 'b') === known(savedB) &&
    unchanged.has('a') === (intact && known(currentA) && currentA === savedA) &&
    unchanged.has('b') === (intact && known(currentB) && currentB === savedB)
  );
}
