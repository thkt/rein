import { mergeTargets, alwaysRun, assuranceReached } from '../src/vitest-reach.ts';

type Files = 'none' | 'a' | 'b' | 'slow' | 'both';
let graph: Files = 'none';
let records: Files = 'none';
let missing: Files = 'none';
let outside: Files = 'none';
let common = false;

export function inside(imports: Files, reads: Files) {
  graph = imports;
  records = reads;
}

export function context(unknown: Files, shared: boolean) {
  missing = unknown;
  common = shared;
}

export function external(imports: Files) {
  outside = imports;
}

function files(group: Files) {
  if (group === 'none') return [];
  return group === 'both' ? ['a', 'b'] : [group];
}

export function unionOfSources() {
  const quality = ['a', 'b'];
  const unknown = new Set(files(missing));
  const { targets } = mergeTargets(quality, files(graph), files(records), unknown);
  const externalTargets = mergeTargets(quality, files(outside), [], unknown).targets;
  const { alwaysSelected } = alwaysRun(quality, unknown, externalTargets);
  const selected = new Set([...targets, ...alwaysSelected]);
  const expected = new Set([
    ...files(graph),
    ...files(records),
    ...files(missing),
    ...files(outside),
  ]);
  return (
    !selected.has('slow') && quality.every((file) => selected.has(file) === expected.has(file))
  );
}

export function assuranceOnly() {
  const { targets, hasEvidence, fromRecords } = mergeTargets(
    ['a', 'b'],
    files(graph),
    files(records),
    new Set(files(missing)),
  );
  const exempt =
    targets.length === 0 &&
    hasEvidence &&
    assuranceReached(
      fromRecords ? 'reachedByRecords' : files(graph),
      new Set(common ? ['slow'] : []),
    );
  const graphQuality = graph !== 'none' && graph !== 'slow';
  const savedQuality = files(records).some(
    (file) => file !== 'slow' && !files(missing).includes(file),
  );
  if (graphQuality || savedQuality) return !exempt;
  return exempt === ((records === 'slow' && missing !== 'slow') || (graph === 'slow' && !common));
}
