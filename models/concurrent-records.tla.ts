import { mergeRecords } from '../src/record-publication.ts';
import type { Entry } from '../src/record-reuse.ts';

type State = 'dropped' | 'droppedAgain' | 'missing' | 'passed' | 'failed' | 'failedAgain';
type Update = 'keep' | 'pass' | 'fail' | 'drop' | 'borrow';
let opened: State = 'missing';
let latest: State = 'missing';
let other: State = 'missing';
let update: Update = 'keep';

export function start(value: State) {
  opened = value;
}

export function competingSave(a: State, b: State) {
  latest = a;
  other = b;
}

export function finish(result: Update) {
  update = result;
}

function entry(state: State): Entry {
  const base = { basis: 'same', inputs: { file: 'hash' } };
  if (state === 'passed') return base;
  return { ...base, failed: true, failureId: state };
}

function snapshot(a: State, b: State) {
  const entries = new Map<string, Entry>();
  const invalidated = new Map<string, string>();
  function add(file: string, state: State) {
    if (state === 'dropped' || state === 'droppedAgain') invalidated.set(file, state);
    else if (state !== 'missing') entries.set(file, entry(state));
  }
  add('a', a);
  add('b', b);
  return { entries, invalidated };
}

function expected() {
  if (update === 'borrow' && opened === latest) return 'failed';
  if (update === 'fail') return 'failedAgain';
  if (update === 'drop') {
    if (opened !== latest && (latest === 'failed' || latest === 'failedAgain')) return latest;
    return 'newDrop';
  }
  if (update === 'pass' && opened === latest) return 'passed';
  return latest;
}

export function preserveConcurrentResults() {
  const before = snapshot(opened, 'passed');
  const current = snapshot(latest, other);
  const changes = new Map<string, Entry | undefined>();
  if (update === 'drop') changes.set('a', undefined);
  if (update === 'pass') changes.set('a', entry('passed'));
  if (update === 'fail') changes.set('a', entry('failedAgain'));
  const borrowed = new Map([['a', entry('failed')]]);
  if (update === 'borrow') changes.set('a', borrowed.get('a'));
  const result = mergeRecords(before, current, changes, 'newDrop', borrowed);
  const a = result.entries.get('a');
  const state = a ? (a.failureId ?? 'passed') : (result.invalidated.get('a') ?? 'missing');
  return (
    state === expected() &&
    !(a && result.invalidated.has('a')) &&
    result.entries.get('b') === current.entries.get('b') &&
    result.invalidated.get('b') === current.invalidated.get('b')
  );
}
