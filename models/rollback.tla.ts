import { canReplace, keepEdits, reverseEdit } from '../src/edit-policy.ts';

type Content = 'original' | 'edited' | 'external' | null;
let before: Content = 'original';
let after: Content = 'edited';
let current: Content = 'original';
let phase = 'ready';
let outcome: Content = 'original';

export function apply(kind: 'create' | 'edit' | 'delete') {
  if (phase !== 'ready') return;
  before = kind === 'create' ? null : 'original';
  after = kind === 'delete' ? null : 'edited';
  current = after;
  phase = 'checking';
}

export function concurrentChange(value: Content) {
  if (phase !== 'checking') return;
  current = value;
}

export function finish(result: 'throw' | 'failure' | 'success' | 'unset') {
  if (phase !== 'checking') return;
  const keep =
    result !== 'throw' && keepEdits(result === 'unset' ? undefined : result === 'success' ? 0 : 1);
  const undo = reverseEdit(before, after);
  outcome = !keep && canReplace(current, undo.expected) ? undo.replacement : current;
  phase = result === 'throw' || result === 'failure' ? 'failed' : 'passed';
}

export function preserveChanges() {
  if (phase === 'ready' || phase === 'checking') return true;
  if (current !== after || phase === 'passed') return outcome === current;
  return outcome === before;
}
