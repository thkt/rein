export function reusableRecord(
  recorded: string,
  basis: string,
  inputs: Record<string, string>,
  changed: (path: string) => boolean,
  read: (path: string) => string | undefined,
) {
  return (
    recorded === basis &&
    Object.entries(inputs).every(([path, digest]) => changed(path) || read(path) === digest)
  );
}

export type Entry = {
  basis: string;
  inputs: Record<string, string>;
  failed?: true;
  failureId?: string;
};

export function chooseRecord(
  file: string,
  kind: 'missing' | 'valid' | 'rejected',
  local: Entry | undefined,
  basis: string,
  worktrees: () => Map<string, Entry>[],
  changed: (path: string) => boolean,
  read: (path: string) => string | undefined,
) {
  const candidates = local ? [local] : [];
  if (kind === 'missing' || (local !== undefined && !local.failed && local.basis !== basis)) {
    for (const entries of worktrees()) {
      const entry = entries.get(file);
      if (entry) {
        candidates.push(entry);
      }
    }
  }
  const first = candidates.find((entry) =>
    reusableRecord(entry.basis, basis, entry.inputs, changed, read),
  );
  return { first, stale: first === undefined && candidates.length > 0 };
}
