import { changedDuringRun, listingKey } from '../src/record-changes.ts';
import { checkedEntry } from '../src/record-update.ts';

type Value = 'absent' | 'missing' | 'one' | 'two';
let oldA: Value = 'absent';
let oldB: Value = 'absent';
let newA: Value = 'absent';
let newB: Value = 'absent';

export function start(a: Value, b: Value) {
  oldA = a;
  oldB = b;
}

export function finish(a: Value, b: Value) {
  newA = a;
  newB = b;
}

function snapshot(a: Value, b: Value) {
  const hashes = new Map<string, string>();
  if (a !== 'absent') hashes.set('src/a', a);
  if (b !== 'absent') hashes.set('src/sub/b', b);
  return hashes;
}

function structural(before: Value, after: Value) {
  return (
    before !== after && [before, after].some((value) => value === 'absent' || value === 'missing')
  );
}

function parent(path: string) {
  if (path === 'src/sub/b') return 'src/sub';
  if (path === 'src/a' || path === 'src/sub') return 'src';
  if (path === 'src') return '.';
  return '/workspace';
}

export function invalidateAffectedReads() {
  const changed = changedDuringRun(snapshot(oldA, oldB), snapshot(newA, newB), parent);
  const direct = structural(oldA, newA);
  const nested = structural(oldB, newB);
  const list = listingKey('src', 'list');
  const tree = listingKey('src', 'tree');
  const saved = checkedEntry(
    ['src/a', tree],
    true,
    changed,
    () => 'saved',
    () => true,
  );
  return (
    changed('src/a') === (oldA !== newA) &&
    changed('src/sub/b') === (oldB !== newB) &&
    changed(list) === (direct || nested) &&
    changed(tree) === (direct || nested) &&
    changed(listingKey('src/sub', 'list')) === nested &&
    changed(listingKey('src/sub', 'tree')) === nested &&
    changed(listingKey('.', 'tree')) === (direct || nested) &&
    changed(listingKey('.', 'list')) === (direct || nested) &&
    changed(listingKey('/workspace', 'tree')) === (direct || nested) &&
    !changed(listingKey('src/other', 'tree')) &&
    (saved === 'saved') === (oldA === newA && !nested)
  );
}
