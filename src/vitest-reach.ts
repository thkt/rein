export function mergeTargets(
  quality: string[],
  graph: string[],
  records: string[],
  withoutRecords: ReadonlySet<string>,
) {
  const saved = records.filter((file) => !withoutRecords.has(file));
  const evidence = new Set([...graph, ...saved]);
  const targets = quality.filter((file) => evidence.has(file));
  return { targets, hasEvidence: evidence.size > 0, fromRecords: saved.length > 0 };
}

export function assuranceReached(
  evidence: 'reachedByRecords' | string[],
  common: ReadonlySet<string>,
) {
  return evidence === 'reachedByRecords' || evidence.some((file) => !common.has(file));
}

export function alwaysRun(
  quality: string[],
  withoutRecords: ReadonlySet<string>,
  outsideTargets: string[],
) {
  const unrecorded = quality.filter((file) => withoutRecords.has(file));
  return { unrecorded, alwaysSelected: [...unrecorded, ...outsideTargets] };
}
