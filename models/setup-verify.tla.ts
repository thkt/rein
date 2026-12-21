import { receiptStatus } from '../src/setup-verification.ts';

type Receipt = 'none' | 'same' | 'rein' | 'bun' | 'version' | 'extra' | 'missing' | 'wrongKey';
let first: Receipt = 'none';
let second: Receipt = 'none';
let legacy = false;

export function collect(a: Receipt, b: Receipt, old: boolean) {
  first = a;
  second = b;
  legacy = old;
}

const expected = { rein: 'shared', bun: 'runtime', bunVersion: '1' };

function receipt(value: Receipt) {
  if (value === 'extra') return { ...expected, other: true };
  if (value === 'wrongKey') return { rein: 'shared', bun: 'runtime', version: '1' };
  if (value === 'missing') return { rein: 'shared', bun: 'runtime' };
  return {
    rein: value === 'rein' ? 'local' : 'shared',
    bun: value === 'bun' ? 'other' : 'runtime',
    bunVersion: value === 'version' ? '2' : '1',
  };
}

export function everyReceiptMatches() {
  const status = receiptStatus(
    legacy,
    () => ['a', 'b'].filter((file) => (file === 'a' ? first : second) !== 'none'),
    (file) => receipt(file === 'a' ? first : second),
    expected,
  );
  if (legacy) return status === 'legacy';
  if (first === 'none' && second === 'none') return status === 'missing';
  if (first !== 'none' && first !== 'same') return typeof status === 'object';
  if (second !== 'none' && second !== 'same') return typeof status === 'object';
  return status === 'verified';
}
