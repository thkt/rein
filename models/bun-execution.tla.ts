import { firstBatch, remainingTests } from '../src/bun-execution.ts';
import { fileUpdate } from '../src/record-update.ts';

type Files = 'none' | 'a' | 'b' | 'both' | 'all';
let selection: Files = 'none';
let changed: Files = 'none';
let retry = false;

export function plan(request: Files, repeat: boolean) {
  selection = request;
  retry = repeat;
}

export function bunChanged(loaded: Files) {
  changed = loaded;
}

function files(group: Files) {
  if (group === 'none') return [];
  if (group === 'all') return ['a', 'b', 'c'];
  return group === 'both' ? ['a', 'b'] : [group];
}

function update(file: string) {
  const loaded = files(changed).includes(file);
  const passed = { failed: false, passed: 1, skipped: 0 };
  return fileUpdate(
    loaded ? new Set([file]) : undefined,
    undefined,
    loaded ? passed : undefined,
    false,
  );
}

export function selectedTestsRunOnce() {
  const quality = ['a', 'b', 'c'];
  const selected = files(selection);
  const first = firstBatch(quality, selected, retry ? selected : undefined);
  if (selection === 'none') return first === undefined;
  if (!first) return false;
  if (retry || selection === 'all') {
    return first.batch === 'selected' && first.files.join('') === selected.join('');
  }
  if (first.batch !== 'changed' || first.files.join('') !== 'abc') return false;
  const states = new Map([
    ['a', update('a')],
    ['b', update('b')],
    ['c', update('c')],
  ]);
  const extra = remainingTests(selected, states);
  const ran = files(changed);
  const combined = [...ran, ...extra];
  return (
    new Set(combined).size === combined.length &&
    selected.every((file) => combined.includes(file)) &&
    extra.every((file) => selected.includes(file))
  );
}
