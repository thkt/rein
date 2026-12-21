import { checkedEntry } from '../src/record-update.ts';

type Change = 'unknown' | 'stable' | 'a' | 'b' | 'other';
let settled = false;
let changed: Change = 'unknown';
let readable = false;
let consistent = false;
let failed = false;

export function run(complete: boolean, testFailed: boolean) {
  settled = complete;
  failed = testFailed;
}

export function observe(change: Change, canRead: boolean, checksPass: boolean) {
  changed = change;
  readable = canRead;
  consistent = checksPass;
}

export function trustedInputs() {
  const entry = checkedEntry(
    ['a', 'b'],
    settled,
    changed === 'unknown' ? undefined : (path) => path === changed,
    () => (readable ? (failed ? 'failed' : 'passed') : undefined),
    () => consistent,
  );
  if (!settled || !readable || !consistent) return entry === undefined;
  if (changed !== 'stable' && changed !== 'other') return entry === undefined;
  return entry === (failed ? 'failed' : 'passed');
}
