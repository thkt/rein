import type { FileUpdate } from './record-update.ts';

export function firstBatch(quality: string[], selected: string[], retry: string[] | undefined) {
  if (selected.length === 0) {
    return undefined;
  }
  const partial = !retry && selected.length < quality.length;
  return { files: retry ?? quality, batch: partial ? 'changed' : 'selected' } as const;
}

export function remainingTests(selected: string[], states: ReadonlyMap<string, FileUpdate>) {
  return selected.filter((file) => states.get(file) === 'keepPrevious');
}

export function auditFiles(quality: string[], states: ReadonlyMap<string, FileUpdate>) {
  return quality.filter((file) => !states.has(file) || states.get(file) === 'keepPrevious');
}
