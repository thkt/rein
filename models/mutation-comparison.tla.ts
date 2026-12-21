import { compareDetections, mutationOutcome, type Judged } from '../src/mutation-comparison.ts';

type Status =
  | 'Killed'
  | 'RuntimeError'
  | 'Survived'
  | 'NoCoverage'
  | 'Timeout'
  | 'CompileError'
  | 'Ignored'
  | 'Unknown';
type Change =
  | 'none'
  | 'source'
  | 'start'
  | 'end'
  | 'replacement'
  | 'rule'
  | 'missing'
  | 'duplicate';
let first: Status = 'Killed';
let second: Status = 'Killed';
let child = false;
let change: Change = 'none';

export function reportFirst(status: Status, indirect: boolean) {
  first = status;
  child = indirect;
}

export function reportSecond(status: Status) {
  second = status;
}

export function modify(field: Change) {
  change = field;
}

function entry(key: string, status: Status, indirect: boolean, difference: Change): Judged {
  return {
    item: {
      key,
      path: 'file',
      line: 1,
      original: 'x',
      replacement: difference === 'replacement' ? 'z' : 'y',
      rule: difference === 'rule' ? 'other' : 'rule',
      ...(indirect ? { childProcess: true as const } : {}),
    },
    range: { start: difference === 'start' ? 1 : 0, end: difference === 'end' ? 2 : 1 },
    source: difference === 'source' ? 'other' : 'x',
    status,
    outcome: mutationOutcome(status) ?? { reason: 'unknown' },
  };
}

export function onlyConfirmedLosses() {
  const before = [entry('a', 'Killed', false, 'none'), entry('b', 'Killed', false, 'none')];
  const a = entry('a', first, child, change);
  const b = entry('b', second, false, change === 'source' ? 'source' : 'none');
  const after = change === 'missing' ? [b] : change === 'duplicate' ? [b, a, a] : [b, a];
  const result = compareDetections(before, after);
  if (typeof result === 'string') return change !== 'none';
  if (change !== 'none') return false;
  return (
    result.retained === Number(first === 'Killed') + Number(second === 'Killed') &&
    result.retained + result.lost.length + result.uncertain.length === 2 &&
    ['a', 'b'].every((key) => {
      const status = key === 'a' ? first : second;
      const lost = (status === 'Survived' || status === 'NoCoverage') && !(key === 'a' && child);
      return (
        result.lost.some((item) => item.key === key) === lost &&
        result.uncertain.some((item) => item.key === key && item.status === status) ===
          (!lost && status !== 'Killed')
      );
    })
  );
}
