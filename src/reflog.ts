export type Entry = { sha: string; selector: string; action: string };

export function entriesAfter(remembered: Entry | null, entries: Entry[]) {
  const index =
    remembered === null
      ? -1
      : entries.findIndex(
          (entry) =>
            entry.sha === remembered.sha &&
            entry.selector === remembered.selector &&
            entry.action === remembered.action,
        );
  return entries.slice(index + 1);
}

export function isCommitEntry(entry: Entry) {
  return entry.action.startsWith('commit:') || entry.action.startsWith('commit (');
}
