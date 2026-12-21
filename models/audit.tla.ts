import { auditFiles, remainingTests } from '../src/bun-execution.ts';
import { fileUpdate, type FileUpdate } from '../src/record-update.ts';

type State = 'absent' | 'unloaded' | 'pass' | 'fail' | 'skip';
let first: State = 'absent';
let second: State = 'absent';
let selectedA = false;
let selectedB = false;

export function observed(a: State, b: State) {
  first = a;
  second = b;
}

export function select(a: boolean, b: boolean) {
  selectedA = a;
  selectedB = b;
}

function record(states: Map<string, FileUpdate>, file: string, state: State) {
  if (state === 'absent') return;
  states.set(
    file,
    fileUpdate(
      state === 'unloaded' ? undefined : new Set([file]),
      undefined,
      {
        failed: state === 'fail',
        passed: state === 'pass' ? 1 : 0,
        skipped: state === 'skip' ? 1 : 0,
      },
      false,
    ),
  );
}

export function coversQualityOnce() {
  const states = new Map<string, FileUpdate>();
  record(states, 'a', first);
  record(states, 'b', second);
  const quality = ['a', 'b'];
  const selected = quality.filter((file) => (file === 'a' ? selectedA : selectedB));
  const ran = quality.filter((file) => {
    const state = file === 'a' ? first : second;
    return state !== 'absent' && state !== 'unloaded';
  });
  const extra = remainingTests(selected, states);
  for (const file of extra) record(states, file, 'pass');
  const audit = auditFiles(quality, states);
  const total = [...ran, ...extra, ...audit];
  return total.length === quality.length && quality.every((file) => total.includes(file));
}
