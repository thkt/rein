import { isRecord, nonblank } from './values.ts';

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
