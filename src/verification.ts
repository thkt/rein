import { isRecord, isStringArray, nonblank } from './values.ts';

const text = (value: unknown) => (typeof value === 'string' ? value : '');

type Evidence = [string, string][];
type Verification = {
  module: string;
  key: string;
  history: Outcome[];
  details: string;
  existing: boolean;
  missed?: Record<string, unknown>;
  evidence: Evidence;
};

function versionKey(path: string, version: string) {
  return JSON.stringify([path, version]);
}

function detectionEvidence(
  entry: Record<string, unknown>,
  item: Verification,
  known: Map<string, Set<string>>,
): Evidence {
  const { snapshot, paths, digests } = entry;
  if (entry.edited === true && isStringArray(paths)) {
    return paths.map((path, i) => [
      path,
      isRecord(snapshot)
        ? text(snapshot[path])
        : text(Array.isArray(digests) ? digests[i] : undefined),
    ]);
  }
  if (!isRecord(snapshot)) {
    return [];
  }
  const preserved: Evidence = [];
  for (const [path, version] of item.evidence) {
    const current = text(snapshot[path]);
    if (version && known.get(versionKey(path, current))?.has(version) === true) {
      preserved.push([path, current]);
    }
  }
  if (preserved.length && preserved.length === item.evidence.length) {
    return preserved;
  }
  return recheckedEvidence(snapshot, item, known);
}

function recheckedEvidence(
  snapshot: Record<string, unknown>,
  item: Verification,
  known: Map<string, Set<string>>,
): Evidence {
  const candidates = Object.entries(snapshot).filter(([path, version]) =>
    item.missed ? item.missed[path] !== version : item.evidence.some(([file]) => file === path),
  );
  const [candidate] = candidates;
  if (!candidate || candidates.length !== 1) {
    return [];
  }
  const [path, version] = candidate;
  if (typeof version !== 'string') {
    return [];
  }
  if (known.has(versionKey(path, version))) {
    return [[path, version]];
  }
  const previous = item.evidence[0];
  const baseline = item.missed ?? {};
  const sameOthers = Object.keys({ ...baseline, ...snapshot }).every(
    (file) => file === path || baseline[file] === snapshot[file],
  );
  return sameOthers && item.evidence.length === 1 && previous?.[0] === path && nonblank(previous[1])
    ? [[path, version]]
    : [];
}

type Outcome = { verdict: string; reason?: 'unobserved' | 'failed' | 'existing' | 'unknown' };

function failedVerdict({ verdict, unobserved }: Record<string, unknown>): Outcome {
  if (unobserved === true) {
    return { verdict: text(verdict), reason: 'unobserved' };
  }
  return verdict === 'killed' ? { verdict, reason: 'failed' } : { verdict: text(verdict) };
}

function rememberVersions(known: Map<string, Set<string>>, evidence: Evidence, previous: unknown) {
  const preserved = isRecord(previous) ? previous : {};
  for (const [path, version] of evidence) {
    const key = versionKey(path, version);
    const prior = known.get(versionKey(path, text(preserved[path])));
    const versions = known.get(key) ?? new Set([version]);
    known.set(key, prior ? versions.union(prior) : versions);
  }
}

function verificationResult(
  entry: Record<string, unknown>,
  item: Verification,
  known: Map<string, Set<string>>,
): Outcome {
  if (entry.detected !== true) {
    item.evidence = [];
    if (
      entry.edited !== true &&
      entry.unobserved !== true &&
      ['survived', 'uncovered'].includes(text(entry.verdict))
    ) {
      item.missed = isRecord(entry.snapshot) ? entry.snapshot : {};
    }
    return failedVerdict(entry);
  }
  const evidence = detectionEvidence(entry, item, known);
  if (entry.edited === true) {
    rememberVersions(known, evidence, entry.preserved);
  }
  if (item.existing || (known.size === 0 && !item.missed)) {
    item.existing = true;
    return { verdict: 'killed', reason: 'existing' };
  }
  item.evidence = evidence;
  item.details = text(entry.details) || item.details;
  return evidence.length ? { verdict: 'killed' } : { verdict: 'killed', reason: 'unknown' };
}

export function evaluateVerifications(
  entries: Record<string, unknown>[],
  retained: (path: string, version: string) => boolean,
) {
  const attempts = new Map<string, Verification>();
  const known = new Map<string, Set<string>>();
  for (const entry of entries) {
    const { module, key, details } = entry;
    const id = JSON.stringify([module, key]);
    const item = attempts.getOrInsertComputed(id, () => ({
      module: text(module),
      key: text(key),
      history: [],
      evidence: [],
      existing: false,
      details: text(details),
    }));
    item.history.push(verificationResult(entry, item, known));
  }
  return Array.from(attempts.values(), ({ evidence, ...attempt }) => {
    const valid = evidence.every(([path, version]) => retained(path, version));
    return { ...attempt, valid, files: valid ? evidence.map(([path]) => path) : [] };
  });
}
