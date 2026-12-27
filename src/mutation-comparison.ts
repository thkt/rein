import { isRecord, nonblank } from './values.ts';
export type Item = {
  key: string;
  path: string;
  line: number;
  rule: string;
  original: string;
  replacement: string;
  childProcess?: true;
};
export function mutationItem(
  item: unknown,
  name: string,
): item is Record<string, unknown> & { key: string; path: string; rule: string } {
  return (
    isRecord(item) &&
    nonblank(item.key) &&
    nonblank(item.path) &&
    Number.isSafeInteger(item.line) &&
    nonblank(item.rule) &&
    typeof item.original === 'string' &&
    typeof item.replacement === 'string' &&
    (name !== 'errors' || nonblank(item.reason))
  );
}

export type Verdict = 'killed' | 'survived' | 'timedOut' | 'uncovered';
export type Judged = {
  item: Item;
  range: { start: number; end: number };
  source: string;
  status: string;
  outcome: Verdict | 'ignored' | 'uncompilable' | { reason: string };
};
type Uncertain = Item & { status: string };
export type Comparison = { retained: number; lost: Item[]; uncertain: Uncertain[] };

const verdicts = new Map(
  Object.entries({
    Killed: 'killed',
    RuntimeError: 'killed',
    Survived: 'survived',
    NoCoverage: 'uncovered',
    Timeout: 'timedOut',
    Ignored: 'ignored',
    CompileError: 'uncompilable',
  } as const),
);

export function mutationOutcome(status: string) {
  return verdicts.get(status);
}

export function compareDetections(before: Judged[], after: Judged[]): Comparison | string {
  if (before[0]?.source !== after[0]?.source) {
    return `比較元と実装が異なります: ${before[0]?.item.path}`;
  }
  const current = new Map(after.map((entry) => [entry.item.key, entry]));
  if (current.size !== after.length) {
    return '比較先の壊し方の鍵が重複しています';
  }
  const lost: Item[] = [];
  const uncertain: Uncertain[] = [];
  let retained = 0;
  for (const { item, range } of before) {
    const next = current.get(item.key);
    if (
      !next ||
      next.range.start !== range.start ||
      next.range.end !== range.end ||
      next.item.replacement !== item.replacement ||
      next.item.rule !== item.rule
    ) {
      return `比較先に同じ壊し方がありません: ${item.key}`;
    }
    if (next.status === 'Killed') {
      retained++;
    } else if (
      !next.item.childProcess &&
      (next.outcome === 'survived' || next.outcome === 'uncovered')
    ) {
      lost.push(next.item);
    } else {
      uncertain.push({ ...next.item, status: next.status });
    }
  }
  return { retained, lost, uncertain };
}
