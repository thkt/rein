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
  before.forEach((hash, path) => {
    if (after.get(path) !== hash) {
      changed.add(path);
    }
  });
  after.forEach((_, path) => {
    if (!before.has(path)) {
      changed.add(path);
    }
  });
  const affectedAncestors = new Set<string>();
  for (const path of changed) {
    const was = before.get(path);
    const now = after.get(path);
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
