import { FailureAlreadyReported } from './command.ts';
import { mutationItem } from './mutation-comparison.ts';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { checkFaults } from './faults.ts';
import { assertObject, errorMessage } from './values.ts';

export type RunMutation = (
  args: string[],
  cwd?: string,
  env?: NodeJS.ProcessEnv,
) => Promise<{ stdout: string; code: number | null }>;
export type Row = Record<string, unknown>;

export class Incomplete extends Error {
  constructor(
    message: string,
    readonly details: unknown,
  ) {
    super(message);
  }
}

async function inspectModule(module: string, mutation: RunMutation) {
  const scan = await mutation([module]);
  assert(
    scan.stdout.trim(),
    module +
      ' の変異検査が結果を返しませんでした（終了 ' +
      scan.code +
      '）。通常版のテストと実装の整合性を確認してください',
  );
  const report: unknown = JSON.parse(scan.stdout);
  assertObject(report);
  if (
    scan.code !== 0 ||
    !isDeepStrictEqual(report.errors, []) ||
    !isDeepStrictEqual(report.timedOut, [])
  ) {
    throw new Incomplete('scan未確認: ' + module, { module, code: scan.code, report });
  }
  const seen = new Set<string>();
  const results: Row[] = [];
  const candidates: { item: Row; key: string }[] = [];
  for (const verdict of ['killed', 'survived', 'uncovered']) {
    const items: unknown = report[verdict];
    assert(Array.isArray(items), 'scanの一覧がありません: ' + verdict);
    for (const item of items) {
      assertObject(item);
      assert(
        mutationItem(item, verdict) &&
          item.unobserved === undefined &&
          item.path === module &&
          !seen.has(item.key),
        '鍵の不一致または重複・未確認',
      );
      const { key } = item;
      seen.add(key);
      if (verdict === 'killed') {
        results.push({ ...item, module, verdict, detected: true });
      } else {
        candidates.push({ item, key });
      }
    }
  }
  return results.concat(
    await Array.fromAsync(candidates, ({ item, key }) => probe(module, item, key, mutation)),
  );
}

async function probe(module: string, item: Row, key: string, mutation: RunMutation) {
  const { stdout, code } = await mutation([module, '--key', key]);
  const result: unknown = JSON.parse(stdout);
  assertObject(result);
  const { verdict, unobserved, ...details } = result;
  const detected = verdict === 'killed';
  const observed = detected
    ? code === 0
    : code === 1 && (verdict === 'survived' || verdict === 'uncovered');
  if (!isDeepStrictEqual(details, item) || unobserved !== undefined || !observed) {
    throw new Incomplete('鍵の再確認不能: ' + key, { module, key, code, result });
  }
  return { ...item, module, verdict, detected };
}

async function inspectFaults(root: string, fault: Row | undefined) {
  if (!fault) {
    return { request: null, results: [], detections: [] };
  }
  const { request, results } = await checkFaults(root, fault, undefined, 'review');
  const detections = results.map((result) => {
    assert(
      'after' in result && result.after,
      '追加故障が未確認: ' + ('reason' in result ? result.reason : '結果なし'),
    );
    return result.after.some((row) => row.failed.length > 0);
  });
  return { request, results, detections };
}

export type FaultResults = Awaited<ReturnType<typeof inspectFaults>>;

export function cancelled(error: unknown) {
  return error instanceof FailureAlreadyReported || /取消: SIG/.test(errorMessage(error));
}

async function collect<T>(missing: Row[] | undefined, target: string, operation: () => Promise<T>) {
  try {
    return await operation();
  } catch (error) {
    if (!missing || cancelled(error)) {
      throw error;
    }
    missing.push({
      target,
      reason: errorMessage(error),
      details: error instanceof Incomplete ? error.details : undefined,
    });
    return undefined;
  }
}

export async function inspectScope(
  modules: string[],
  cwd: string,
  plan: Row | undefined,
  run: RunMutation,
  missing?: Row[],
) {
  const keys = (
    await Array.fromAsync(
      modules,
      async (module) => (await collect(missing, module, () => inspectModule(module, run))) ?? [],
    )
  ).flat();
  const faults = await collect(missing, 'faults', () => inspectFaults(cwd, plan));
  return { keys, faults };
}
