import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { commandRunner } from './command.ts';
import type { controls } from './local-controls.ts';
import { evaluateVerifications } from './verification.ts';
import { assertObject, isRecord, assertStringRecord, isStringArray, nonblank } from './values.ts';
import type { Row, FaultResults } from './local-inspection.ts';

function identity({ module, key, path, line, rule, original, replacement }: Row) {
  return JSON.stringify([module, key, path, line, rule, original, replacement]);
}

export function checkTargets(before: Row, current: Row[], faults?: FaultResults) {
  assert(
    Array.isArray(before.keys) &&
      isRecord(before.faults) &&
      Array.isArray(before.faults.detections),
  );
  const previous = new Map(
    before.keys.map((entry: unknown) => {
      assertObject(entry);
      return [identity(entry), entry.detected];
    }),
  );
  assert(
    previous.size === current.length && current.every((row) => previous.has(identity(row))),
    '検査対象の鍵が変わりました',
  );
  const { detections, request } = before.faults;
  assert(
    !faults ||
      (isDeepStrictEqual(request, faults.request) &&
        detections.length === faults.detections.length),
    '故障定義または検査条件が変わりました',
  );
  return { previous, detections };
}

export function compare(before: Row, current: Row[], faults: FaultResults) {
  const { previous, detections } = checkTargets(before, current, faults);
  const lost: Row[] = [];
  const gained: Row[] = [];
  for (const row of current) {
    const hit = previous.get(identity(row));
    if (hit === true && row.detected === false) {
      lost.push(row);
    }
    if (hit === false && row.detected === true) {
      gained.push(row);
    }
  }
  const lostFaults = faults.detections.flatMap((hit, i) =>
    !hit && detections[i] === true ? [i + 1] : [],
  );
  const gainedFaults = faults.detections.flatMap((hit, i) =>
    hit && detections[i] === false ? [i + 1] : [],
  );
  return { lost, gained, lostFaults, gainedFaults };
}

type Sources = Record<string, string[]>;
const faultId = (id: number) => 'fault:' + id;
const message = '最終差分に検出の根拠がありません';

export function readSources(row: Row | undefined): Sources {
  if (!row) {
    return {};
  }
  const { sources } = row;
  assert(isRecord(sources), '旧形式のsessionです。再調査してください');
  const result: Sources = {};
  for (const [id, files] of Object.entries(sources)) {
    assert(isStringArray(files) && files.length);
    result[id] = files;
  }
  return result;
}

function sourceId({ module, key }: Row) {
  return JSON.stringify([module, key]);
}

export function hits({ keys, faults }: Row) {
  assert(Array.isArray(keys) && isRecord(faults) && Array.isArray(faults.detections));
  const detected = new Set<string>();
  for (const key of keys) {
    assertObject(key);
    if (key.detected === true) {
      detected.add(sourceId(key));
    }
  }
  faults.detections.forEach((hit, i) => {
    if (hit === true) {
      detected.add(faultId(i + 1));
    }
  });
  return detected;
}

function evaluate(rows: Row[], snapshot: Record<string, string>) {
  return evaluateVerifications(
    rows.flatMap((row) => {
      assert(Array.isArray(row.keys));
      const sources = readSources(row);
      return row.keys.map((key: unknown) => {
        assertObject(key);
        const paths = sources[sourceId(key)] ?? [];
        return {
          ...key,
          snapshot: row.snapshot,
          paths,
          edited: key.detected === true && row !== rows[0],
        };
      });
    }),
    (path, version) => snapshot[path] === version,
  );
}

export function retainedEvidence(
  rows: Row[],
  result: { snapshot: Record<string, string>; faults: FaultResults },
  sources: Sources,
) {
  const evidence = evaluate(rows, result.snapshot);
  assert(
    evidence.every((row) => row.valid),
    message,
  );
  const faultEvidence = result.faults.detections.flatMap((_, i) => {
    const files = sources[faultId(i + 1)];
    if (!files) {
      return [];
    }
    assert(
      files.every((path) => result.snapshot[path] !== undefined),
      message,
    );
    return [{ id: i + 1, files, valid: true }];
  });
  return { evidence, faultEvidence };
}

type Resolve = ReturnType<typeof controls>['resolve'];
export function gains(delta: ReturnType<typeof compare>) {
  return [...delta.gained.map(sourceId), ...delta.gainedFaults.map(faultId)];
}
export function retainFaults(faults: FaultResults, resolve: Resolve): Resolve {
  return async (id, candidates, oldSources) => {
    const [path] = candidates;
    if (
      !id.startsWith('fault:') ||
      candidates.length !== 1 ||
      oldSources?.length !== 1 ||
      oldSources[0] !== path
    ) {
      return resolve(id, candidates, oldSources);
    }
    const index = faults.results.findIndex((_, i) => faultId(i + 1) === id);
    const result = faults.results[index];
    const fault =
      result && 'after' in result ? result.after?.find((row) => row.file === path) : undefined;
    return (fault?.failed.length ?? 0) > 0 ? candidates : resolve(id, candidates, oldSources);
  };
}

export async function attribute(
  root: string,
  base: Row[],
  paths: string[],
  snapshot: Record<string, string>,
  delta: ReturnType<typeof compare>,
  sources: Sources,
  resolve: Resolve,
  gained: string[],
) {
  const start = base[0]?.snapshot;
  const previous = base.at(-1)?.snapshot;
  assertStringRecord(start);
  assertStringRecord(previous);
  const candidates = paths
    .filter((path) => snapshot[path] !== undefined && snapshot[path] !== start[path])
    .sort();
  assert(candidates.length, message);
  const prior = evaluate(base, previous);
  await Array.fromAsync(Object.entries(sources), async ([id, files]) => {
    if (!files.some((file) => paths.includes(file))) {
      return;
    }
    const target = prior.find((row) => sourceId(row) === id);
    if (
      target &&
      files.length === 1 &&
      files.some(
        (file) =>
          paths.includes(file) &&
          candidates.includes(file) &&
          snapshot[file] !== target.missed?.[file],
      )
    ) {
      assert(paths.length === 1, message);
      await recheckSource(root, target);
    } else {
      const retained = files.filter((file) => !paths.includes(file));
      const moved = await resolve(id, [...retained, ...candidates].sort(), files);
      assert(
        moved.length,
        message +
          '（' +
          id +
          '、移動先の対照で寄与を確認できません: ' +
          candidates.join(', ') +
          '）',
      );
      sources[id] = moved;
    }
  });
  await Array.fromAsync(gained, async (id) => {
    const files = await resolve(id, candidates);
    if (files.length) {
      sources[id] = files;
    }
  });
  assert(
    gained.some((id) => sources[id]),
    message,
  );
  delta.gained = delta.gained.filter((key) => sources[sourceId(key)]);
  delta.gainedFaults = delta.gainedFaults.filter((id) => sources[faultId(id)]);
}

async function recheckSource(
  root: string,
  { module, key, files }: ReturnType<typeof evaluate>[number],
) {
  const { mutation } = await import('./mutator.ts');
  const [path] = files;
  assert(nonblank(path), message);
  const report = await mutation(
    root,
    commandRunner('local tests'),
    { module, key, withAssurance: false },
    path,
  );
  assert(
    'verdict' in report && report.verdict === 'killed' && report.unobserved === undefined,
    message,
  );
}
