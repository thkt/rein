import { reusableRecord } from '../src/record-reuse.ts';

type Input = 'same' | 'different' | 'unreadable';
let basis = 'saved';
let first: Input = 'same';
let second: Input = 'same';
let diffA = false;
let diffB = false;

export function changeBasis(value: 'saved' | 'other') {
  basis = value;
}

export function changeA(value: Input, inDiff: boolean) {
  first = value;
  diffA = inDiff;
}

export function changeB(value: Input, inDiff: boolean) {
  second = value;
  diffB = inDiff;
}

export function validInputs() {
  const usable = reusableRecord(
    'saved',
    basis,
    { a: 'A', b: 'B' },
    (path) => (path === 'a' ? diffA : diffB),
    (path) => {
      const value = path === 'a' ? first : second;
      if (value === 'unreadable') return undefined;
      if (value === 'different') return 'other';
      return path === 'a' ? 'A' : 'B';
    },
  );
  if (basis === 'other') return !usable;
  if (!diffA && first !== 'same') return !usable;
  if (!diffB && second !== 'same') return !usable;
  return usable;
}
