import { type Entry, entriesAfter, isCommitEntry } from '../src/reflog.ts';

type Action = 'commit: add' | 'commit (amend): fix' | 'reset: move';
type Cursor = 'empty' | 'first' | 'second' | 'last' | 'lost' | 'otherAction' | 'otherSelector';
let cursor: Cursor = 'empty';
let middle: Action = 'reset: move';
let duplicate = false;

export function remember(value: Cursor) {
  cursor = value;
}

export function history(action: Action, repeated: boolean) {
  middle = action;
  duplicate = repeated;
}

export function scanInOrder() {
  const first = { sha: 'a', selector: '1', action: 'commit: add' };
  const second = { sha: 'b', selector: '2', action: middle };
  const last = duplicate ? first : { sha: 'c', selector: '3', action: 'commit (merge): join' };
  const saved = savedEntry(first, second, last);
  const added = entriesAfter(saved, [first, second, last]);
  const commits = added
    .filter(isCommitEntry)
    .map((entry) => entry.sha)
    .join('');
  if (cursor === 'last' && !duplicate) return added.length === 0;
  const tail = duplicate ? 'a' : 'c';
  if (cursor === 'second') return added.length === 1 && commits === tail;
  const suffix = middle === 'reset: move' ? tail : 'b' + tail;
  if (cursor === 'first' || cursor === 'last') return added.length === 2 && commits === suffix;
  return added.length === 3 && commits === 'a' + suffix;
}

function savedEntry(first: Entry, second: Entry, last: Entry) {
  if (cursor === 'empty') return null;
  if (cursor === 'first') return first;
  if (cursor === 'second') return second;
  if (cursor === 'last') return last;
  return {
    sha: cursor === 'lost' ? 'x' : 'a',
    selector: cursor === 'otherSelector' ? '0' : '1',
    action: cursor === 'otherAction' ? 'reset: move' : 'commit: add',
  };
}
