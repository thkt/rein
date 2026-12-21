import type { Entry } from './record-reuse.ts';

export type RecordSnapshot = {
  entries: Map<string, Entry>;
  invalidated: Map<string, string>;
};

export function mergeRecords(
  initial: RecordSnapshot,
  latest: RecordSnapshot,
  updates: Map<string, Entry | undefined>,
  revision: string,
  borrowed?: ReadonlyMap<string, Entry>,
) {
  const entries = new Map(latest.entries);
  const invalidated = new Map(latest.invalidated);
  for (const [file, next] of updates) {
    const current = latest.entries.get(file);
    const changed =
      initial.invalidated.get(file) !== latest.invalidated.get(file) ||
      JSON.stringify(current) !== JSON.stringify(initial.entries.get(file));
    if (changed && next !== undefined && borrowed?.get(file) === next) {
      continue;
    }
    if (next === undefined) {
      if (changed && current?.failed) {
        continue;
      }
      entries.delete(file);
      invalidated.set(file, revision);
    } else if (next.failed || !changed) {
      entries.set(file, next);
      invalidated.delete(file);
    }
  }
  return { entries, invalidated };
}

export function canPublish(ticket: number, published: number) {
  return ticket >= published;
}

export function replaceRecord(
  path: string,
  content: string,
  io: {
    read: (file: string) => string | undefined;
    remove: (file: string) => void;
    write: (file: string, value: string) => void;
    rename: (from: string, to: string) => void;
  },
) {
  const temp = path + '.tmp';
  io.remove(temp);
  if (io.read(path) === content) {
    return;
  }
  try {
    io.write(temp, content);
    io.rename(temp, path);
  } finally {
    io.remove(temp);
  }
}
