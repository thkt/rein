import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { commandRunner } from './command.ts';
import { repoPath } from './config.ts';
import { gitDirectory } from './git.ts';
import { testSnapshot } from './local-controls.ts';
import { mutationItem } from './mutation-comparison.ts';
import { withEdits, type Target, fileOutsideCheckout } from './improve-files.ts';
import { evaluateVerifications } from './verification.ts';
import { preservedVersion, retainedEvidence } from './verification-versions.ts';
import type { PackageManager } from './installed.ts';
import { assertRepoRelativePath, tryRead, assertObject, isRecord, nonblank } from './values.ts';

function mutationList(stdout: string) {
  const report: unknown = tryRead((): unknown => JSON.parse(stdout));
  if (!isRecord(report)) {
    return undefined;
  }
  for (const name of ['survived', 'uncovered', 'timedOut', 'errors']) {
    const items = report[name];
    if (!Array.isArray(items) || !items.every((item: unknown) => mutationItem(item, name))) {
      return undefined;
    }
  }
  return report;
}

export function checkModule(root: string, path: string) {
  assert(nonblank(path) && !path.startsWith('-'), 'モジュールのパスが不正です');
  assertRepoRelativePath(repoPath(root, path));
}

export function runMutation(
  root: string,
  manager: PackageManager,
  args: string[],
  timeoutMs?: number,
  local = false,
  env = process.env,
) {
  const run = commandRunner('mutationを同じ引数で再実行');
  const prefix =
    manager === 'bun'
      ? ['bun', 'run', 'mutation']
      : [manager, '-s', 'run', 'mutation', ...(manager === 'npm' ? ['--'] : [])];
  return run([...prefix, ...args], {
    cwd: root,
    stdout: 'capture',
    allowFailure: true,
    timeoutMs,
    env: local ? { ...env, REIN_LOCAL_DETECTIONS: '1' } : env,
  });
}

export async function scanModules(
  root: string,
  manager: PackageManager,
  modules: string[],
  timeoutMs: number | undefined,
) {
  for (const path of modules) {
    checkModule(root, path);
  }
  const results: { module: string; report: Record<string, unknown> }[] = [];
  const incomplete: { module: string; reason: string }[] = [];
  await Array.fromAsync(modules, async (module) => {
    const { stdout, code, signal, timedOut } = await runMutation(
      root,
      manager,
      [module],
      timeoutMs,
    );
    const report = mutationList(stdout);
    if (report) {
      results.push({ module, report });
    }
    if (timedOut) {
      incomplete.push({ module, reason: '時間切れ' });
    } else if (code !== 0) {
      incomplete.push({ module, reason: `終了${signal ?? code}` });
    } else if (!report) {
      incomplete.push({ module, reason: '一覧のJSONを読めません' });
    }
  });
  if (incomplete.length > 0) {
    process.exitCode = 1;
  }
  return { results, incomplete };
}

export function evidencePath(root: string, session: string) {
  assert(/^[a-f0-9-]{36}$/.test(session), 'sessionが不正です');
  return join(gitDirectory(root), 'rein', 'local-' + session + '.jsonl');
}

export function evidenceEntries(path: string) {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const entry: unknown = JSON.parse(line);
      assertObject(entry);
      return entry;
    });
}

function verificationDetails(report: Record<string, unknown>) {
  return mutationItem(report, 'verify')
    ? `${report.path}:${String(report.line)} ${report.rule} ${JSON.stringify(report.original)} → ${JSON.stringify(report.replacement)}`
    : '';
}

const reasons = {
  unobserved: '観測不能',
  failed: '検証失敗',
  existing: '既存テストで検出済み',
  unknown: '変更前の検出状況は未確認',
};

export function verificationBody(entries: Record<string, unknown>[], tests: Map<string, Buffer>) {
  const filled = new Map<string, string[]>();
  const results = evaluateVerifications(entries, (path, version) =>
    retainedEvidence(tests.get(path), version),
  );
  for (const { module, key, history, files, valid, details } of results) {
    const id = `${module} ${key}`;
    const labels = history.map(({ verdict, reason }) =>
      reason ? `${verdict}（${reasons[reason]}）` : verdict,
    );
    const heading = files.length ? '埋めた壊し方' : '埋めていない壊し方';
    const line = [
      `- ${id}: ${labels.join(' → ')}`,
      details,
      ...files,
      valid ? '' : '編集の再確認が必要',
    ];
    filled.getOrInsertComputed(heading, () => []).push(line.filter(Boolean).join('、'));
  }
  const bodySections = {
    埋めた壊し方:
      '鍵、パスと行、規則、置換前後、追加テスト、--keyのverdict。Bunの追加故障は鍵なしでテスト位置、期待の根拠、置換、確認範囲、改善前後の正常版と故障版の結果',
    記録へ足した壊し方: '鍵、パスと行、置換前後、動作が変わらない理由',
    埋めていない壊し方:
      '鍵、パスと行、置換前後、見送った理由。Bunの追加故障は鍵なしでテスト位置、期待の根拠、置換、確認範囲、検出したテスト名か未確認の理由',
    飛ばしたモジュール: 'パス、失敗または時間切れの理由。errorsは鍵、パスと行、reason',
  };
  return Object.entries(bodySections)
    .map(([heading, guide]) => {
      const content = filled.get(heading)?.join('\n') ?? `<${guide}。該当がなければ「なし」>`;
      return `## ${heading}\n\n${content}`;
    })
    .join('\n\n');
}

export async function verifyMutation(
  target: Target,
  module: string,
  key: string,
  items?: string,
  session?: string,
) {
  const { root, manager } = target;
  checkModule(root, module);
  if (session !== undefined && items !== undefined) {
    const prior = evidenceEntries(evidencePath(root, session)).findLast(
      (entry) => entry.module === module && entry.key === key,
    );
    assert(
      prior?.edited === false &&
        prior.unobserved === false &&
        (prior.verdict === 'survived' || prior.verdict === 'uncovered') &&
        isDeepStrictEqual(prior.snapshot, testSnapshot(root)),
      '同じsession・モジュール・鍵で、現在のテストの見逃しを--itemsなしで再確認してください',
    );
  }
  const verified = await withEdits(
    root,
    'tests',
    items === undefined ? undefined : fileOutsideCheckout(target, items, '--items'),
    async (edits) => {
      const paths = edits.map(({ path }) => path);
      const preserved = Object.fromEntries(
        edits.flatMap(({ path, before, after }) => {
          const version = preservedVersion(before, after);
          return version === undefined ? [] : [[path, version]];
        }),
      );
      const snapshot = testSnapshot(root);
      const { stdout, code } = await runMutation(root, manager, [module, '--key', key]);
      const report: unknown = JSON.parse(stdout);
      assertObject(report);
      assert(report.key === key && nonblank(report.verdict), '指定した鍵の判定を読めません');
      const detected = code === 0 && report.verdict === 'killed' && report.unobserved === undefined;
      if (!detected) {
        process.exitCode = 1;
      }
      return { report, detected, paths, snapshot, preserved };
    },
  );
  const { report, detected, paths } = verified;
  if (session !== undefined) {
    const entry = {
      module,
      key,
      verdict: report.verdict,
      detected,
      unobserved: report.unobserved !== undefined,
      edited: paths.length > 0,
      paths: detected ? paths : [],
      snapshot: verified.snapshot,
      preserved: verified.preserved,
      details: verificationDetails(report),
    };
    appendFileSync(evidencePath(root, session), JSON.stringify(entry) + '\n');
  }
  return report;
}
