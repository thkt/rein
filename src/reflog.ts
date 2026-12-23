export type Entry = { sha: string; selector: string; action: string };

export function sameEntry(a: Entry, b: Entry) {
  return a.sha === b.sha && a.selector === b.selector && a.action === b.action;
}

export function entriesAfter(remembered: Entry | null, entries: Entry[]) {
  const index =
    remembered === null ? -1 : entries.findIndex((entry) => sameEntry(entry, remembered));
  return entries.slice(index + 1);
}

export function isCommitEntry(entry: Entry) {
  return entry.action.startsWith('commit:') || entry.action.startsWith('commit (');
}
