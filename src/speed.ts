import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { commandRunner, type Run } from './command.ts';
import { repoPath } from './config.ts';
import { checkFaults, reviewConditions } from './faults.ts';
import { withEdits } from './improve-files.ts';
import { mutationItem } from './local-tests.ts';
import { measure, speedBaseline, type Sample } from './measure.ts';
import { CopyCancelled } from './mutation-copy.ts';
import { probe } from './probe.ts';
import { recordsDirectoryName } from './records.ts';
import {
  assertObject,
  assertRepoRelativePath,
  errorMessage,
  isStringArray,
  isRecord,
  nonblank,
  readObject,
  tryRead,
} from './values.ts';

function planFor(root: string, file: string) {
  const { path, before, after, modules, probes, faults, heldOut, ...extra } = readObject(file);
  assert(
    !Object.keys(extra).length &&
      nonblank(path) &&
      nonblank(before) &&
      nonblank(after) &&
      before !== after,
    'テストの変更前後を指定してください',
  );
  assert(
    isStringArray(modules) && modules.length && new Set(modules).size === modules.length,
    '対象本体を指定してください',
  );
  for (const module of modules) {
    assertRepoRelativePath(module);
    assert(
      !module.startsWith('-') && module !== path && repoPath(root, module) === module,
      '本体のパスが不正です',
    );
  }
  assert(Array.isArray(probes), 'probesを指定してください');
  const seen = new Set<string>();
  function definitions(value: unknown, group: string) {
    assert(Array.isArray(value), '故障の配列が必要です: ' + group);
    return value.map((row: unknown) => {
      assertObject(row);
      const { module, from, to, ...unknown } = row;
      assert(
        !Object.keys(unknown).length &&
          nonblank(module) &&
          isStringArray(modules) &&
          modules.includes(module) &&
          nonblank(from) &&
          typeof to === 'string',
        '故障定義が不正です',
      );
      const key = JSON.stringify([module, from, to]);
      assert(!seen.has(key), '故障が重複しています');
      seen.add(key);
      return { group, definition: { module, test: path, faults: [{ from, to }] } };
    });
  }
  return {
    path,
    before,
    after,
    modules,
    probes: probes.map((p: unknown) => {
      assert(isStringArray(p) && p.length);
      return p;
    }),
    changes: [...definitions(faults, 'faults'), ...definitions(heldOut, 'heldOut')],
  };
}

type Scan = (args: string[]) => ReturnType<Run>;
function mutationResult(stdout: string, module: string) {
  const report: unknown = JSON.parse(stdout);
  assertObject(report);
  const { killed, survived, uncovered, errors, timedOut } = report;
  assert(
    Array.isArray(killed) && Array.isArray(survived) && Array.isArray(uncovered),
    '変異の一覧がありません',
  );
  const items: unknown[] = killed.concat(survived, uncovered);
  assert(
    items.length &&
      new Set(
        items.map((item) => {
          assert(isRecord(item) && mutationItem(item, 'scan') && item.path === module);
          return item.key;
        }),
      ).size === items.length,
    '変異が未計測か不正です',
  );
  assert(isDeepStrictEqual(errors, []) && isDeepStrictEqual(timedOut, []), '変異を判定できません');
  return { killed, survived, uncovered, comparison: report.comparison };
}

function keys(items: unknown[]) {
  return new Set(
    items.map((item) => {
      assert(isRecord(item) && nonblank(item.key), '変異の鍵がありません');
      return item.key;
    }),
  );
}

function comparisonSource(root: string, module: string, detected: Set<string>) {
  const raw = readObject(join(root, recordsDirectoryName, 'mutator/report/mutation.json'));
  assertObject(raw.files);
  const entry = raw.files[module];
  assertObject(entry);
  assert(Array.isArray(entry.mutants), '比較元の変異がありません');
  const remaining = new Set(detected);
  entry.mutants = entry.mutants.filter((row: unknown) => {
    assertObject(row);
    if (row.status !== 'Killed' || !nonblank(row.id) || !detected.has(row.id)) {
      return false;
    }
    assert(remaining.delete(row.id), '比較元の変異の鍵が重複しています');
    return true;
  });
  assert(!remaining.size, '比較元に検出済みの鍵がありません');
  return JSON.stringify(raw);
}

function faster(samples: Sample[]) {
  const old = samples.filter((r) => r.version === 'before').map((r) => r.ms);
  const current = samples.filter((r) => r.version === 'after').map((r) => r.ms);
  const gains = old.map((ms, i) => ms - (current[i] ?? Infinity)).toSorted((a, b) => a - b);
  const low = gains[gains.length === 6 ? 1 : 0] ?? -Infinity;
  const high = gains.at(-1) ?? Infinity;
  return low > 0 && low > high - low && gains.reduce((sum, n) => sum + n, 0) > 0;
}

type Summary = {
  rounds: { beforeMs: number | undefined; afterMs: number | undefined }[];
  mutations: { module: string; retained: number; lost: number; incomparable: number }[];
  faults: { group: string; module: string; index: number; status: string }[];
};

async function review(
  root: string,
  plan: ReturnType<typeof planFor>,
  dir: string,
  scan: Scan,
  events: unknown[],
  summary: Summary,
) {
  const { path, modules, changes, probes } = plan;
  const saved = (name: string) => join(dir, name);
  const save = (name: string, data: string | Buffer) =>
    writeFileSync(saved(name), data, { flag: 'wx', mode: 0o600 });
  save('before', plan.before);
  save('edit', JSON.stringify([{ path, before: plan.before, after: plan.after }]));
  assert(readFileSync(join(root, path), 'utf8') === plan.before, '変更前の内容が一致しません');
  const conditions = reviewConditions(root, [path], []);
  const stable = () =>
    assert(
      isDeepStrictEqual(conditions, reviewConditions(root, [path], [])),
      '比較条件が変わりました',
    );
  const baseline = await speedBaseline(root, path, saved('before'));
  events.push({ baseline, conditions });
  const detections = new Set<string>();
  const compare = new Map<string, Set<string>>();
  const errors: string[] = [];
  async function attempt(label: string, run: () => Promise<void>) {
    try {
      await run();
    } catch (error) {
      if (error instanceof CopyCancelled) {
        throw error;
      }
      const reason = errorMessage(error);
      events.push({ label, status: 'incomparable', reason });
      errors.push(reason);
    }
  }
  async function checks(phase: 'before' | 'after') {
    const first = phase === 'before';
    assert(
      readFileSync(join(root, path), 'utf8') === plan[phase],
      '検査中に対象テストが変わりました',
    );
    await Array.fromAsync(modules, async (module, i) => {
      await attempt(phase + ' ' + module, async () => {
        const name = 'mutation' + i;
        const previous = compare.get(module);
        const args = previous ? [module, '--compare', saved(name)] : [module];
        const { code, stdout } = await scan(args);
        const report = mutationResult(stdout, module);
        stable();
        events.push({ phase, module, report });
        if (first) {
          if (report.killed.length) {
            const detected = keys(report.killed);
            save(name, comparisonSource(root, module, detected));
            compare.set(module, detected);
            detections.add(module);
          } else {
            assert(!report.survived.length, '未到達以外の変異で検出0件です');
          }
        } else if (previous) {
          const c = report.comparison;
          assertObject(c);
          assert(
            Array.isArray(c.lost) &&
              Array.isArray(c.uncertain) &&
              typeof c.retained === 'number' &&
              Number.isSafeInteger(c.retained) &&
              c.retained >= 0 &&
              c.retained + c.lost.length + c.uncertain.length === previous.size,
            '変異の比較件数が一致しません',
          );
          const retained = keys(report.killed).intersection(previous);
          const accounted = retained.union(keys(c.lost)).union(keys(c.uncertain));
          assert(
            retained.size === c.retained && isDeepStrictEqual(accounted, previous),
            '型検査後の変異の鍵が一致しません',
          );
          summary.mutations.push({
            module,
            retained: c.retained,
            lost: c.lost.length,
            incomparable: c.uncertain.length,
          });
          if (c.lost.length) {
            errors.push(module + ' lost');
          }
          if (c.uncertain.length) {
            errors.push(module + ' incomparable');
          }
          if (c.lost.length || c.uncertain.length) {
            return;
          }
        }
        assert(code === 0, 'mutationが失敗しました');
      });
    });
    await Array.fromAsync(changes, async ({ definition, group }, i) => {
      const label = group + ' ' + (i + 1) + ' ' + definition.module;
      const outcome = { group, module: definition.module, index: i + 1, status: 'incomparable' };
      if (!first) {
        summary.faults.push(outcome);
      }
      await attempt(phase + ' ' + label, async () => {
        const name = 'fault' + i;
        const result = await checkFaults(
          root,
          definition,
          first ? undefined : saved(name),
          'review',
        );
        events.push({ phase, group, index: i + 1, result });
        assert('conditions' in result && result.conditions, '故障の比較条件がありません');
        const row = result.results[0];
        assert(row && 'after' in row && row.after, '故障を比較できません');
        if (first) {
          save(name, JSON.stringify(result));
          if (row.after.some((r) => r.failed.length)) {
            detections.add(definition.module);
          }
        } else {
          outcome.status = row.status ?? 'incomparable';
          if (row.status !== 'detected-again' && row.status !== 'previously-missed') {
            errors.push(label + ' ' + outcome.status);
          }
        }
      });
    });
    await Array.fromAsync(probes, async (command, i) => {
      await attempt(phase + ' probe' + i, async () => {
        const name = 'probe' + i;
        const result = await probe(
          root,
          path,
          command,
          undefined,
          first ? undefined : saved(name),
          undefined,
          undefined,
        );
        events.push({ phase, probe: result });
        assert(
          'checks' in result && result.checks?.length !== undefined && result.checks.length > 0,
          '子プロセス未計測',
        );
        if (first) {
          save(name, JSON.stringify(result));
        }
      });
    });
    stable();
    assert(!errors.length, errors.join('、'));
  }
  await checks('before');
  assert(
    modules.every((m) => detections.has(m)),
    '検出済みの故障がない本体があります',
  );
  await withEdits(root, 'tests', saved('edit'), async () => {
    const samples: Sample[] = [];
    events.push({ samples });
    async function time() {
      const round = await measure(root, path, saved('before'), samples, baseline.tests);
      events.push({ round });
      summary.rounds.push({ beforeMs: round.beforeMs, afterMs: round.afterMs });
    }
    await time();
    if (!faster(samples)) {
      await time();
    }
    const audit = await commandRunner('improve speed')(
      ['bun', 'run', 'check:affected', '--explain', '--audit'],
      { cwd: root, stdout: 'capture', allowFailure: true },
    );
    events.push({ audit: audit.code });
    await checks('after');
    assert(audit.code === 0, '通常検査が失敗しました');
    assert(faster(samples), '短縮が不明確です');
  });
}

export async function speed(root: string, file: string, scan: Scan) {
  const plan = planFor(root, file);
  assertRepoRelativePath(plan.path);
  const dir = mkdtempSync(join(dirname(file), 'rein-speed-'));
  const events: unknown[] = [];
  const summary: Summary = { rounds: [], mutations: [], faults: [] };
  try {
    await review(root, plan, dir, scan, events, summary);
    return { complete: true, summary, events };
  } catch (error) {
    process.exitCode = 1;
    const original = tryRead(() => readFileSync(join(root, plan.path), 'utf8') === plan.before);
    return {
      complete: false,
      summary,
      original: original === true,
      events,
      reason: errorMessage(error),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
