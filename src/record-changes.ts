export const recordsDirectoryName = '.rein-records';
export const unlistedNames = new Set(['.git', recordsDirectoryName]);
const unrecordedSegments = new Set(['node_modules', ...unlistedNames]);

export function recordablePath(path: string, separator: string) {
  return !path.split(separator).some((segment) => unrecordedSegments.has(segment));
}

export type ListingKind = 'list' | 'tree';

export function listingKey(path: string, kind?: ListingKind): string {
  return kind === undefined ? path : `${path}\0${kind}`;
}

export function parsedKey(key: string): { path: string; kind: ListingKind | undefined } {
  const [path = key, kind] = key.split('\0');
  return { path, kind: kind === 'list' || kind === 'tree' ? kind : undefined };
}

export function changedDuringRun(
  before: Map<string, string>,
  after: Map<string, string>,
  dirname: (path: string) => string,
): (key: string) => boolean {
  const changed = new Set<string>();
  const affectedAncestors = new Set<string>();
  const added = after.keys().filter((path) => !before.has(path));
  for (const path of Iterator.concat(before.keys(), added)) {
    const was = before.get(path);
    const now = after.get(path);
    if (was === now) {
      continue;
    }
    changed.add(path);
    const contentEditOnly =
      was !== undefined && now !== undefined && was !== 'missing' && now !== 'missing';
    if (contentEditOnly) {
      continue;
    }
    let parent = dirname(path);
    while (!affectedAncestors.has(parent)) {
      affectedAncestors.add(parent);
      parent = dirname(parent);
    }
  }
  return (key: string) => {
    const { path, kind } = parsedKey(key);
    return changed.has(path) || (kind !== undefined && affectedAncestors.has(path));
  };
}
