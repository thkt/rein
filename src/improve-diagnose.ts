import { posix, win32 } from 'node:path';
import { isRecord, nonblank } from './values.ts';

type Position = { line: number; column: number };
type Target = { label: string; revision: string; path: string; start: Position; end: Position };
type Check = { ok: boolean; line: string };

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function position(value: unknown): value is Position & Record<string, unknown> {
  return isRecord(value) && positive(value.line) && positive(value.column);
}

function precedes(a: Position, b: Position) {
  return a.line < b.line || (a.line === b.line && a.column < b.column);
}

function relativeFile(value: unknown): value is string {
  return (
    nonblank(value) &&
    !win32.isAbsolute(value) &&
    !value.includes('\\') &&
    !value.includes('\0') &&
    !value.endsWith('/') &&
    !/^\.\.?(?:\/|$)/.test(posix.normalize(value))
  );
}

export function targetOf(label: string, example: Record<string, unknown>, allowed: boolean) {
  const { revision, path, start, end, source } = example;
  const self = allowed && source === '自作';
  if (!nonblank(revision) || !(self ? /^[a-f\d]{64}$/i : /^[a-f\d]{40}$/i).test(revision)) {
    return self ? 'revisionに自作コードのSHA-256が必要' : 'revisionに完全なコミットSHAが必要';
  }
  if (!relativeFile(path)) {
    return 'pathにリポジトリ相対パスが必要';
  }
  if (!position(start) || !position(end) || !precedes(start, end)) {
    return '対象範囲が不正（startとendは1始まりで開始は終了より前）';
  }
  return { label, revision: revision.toLowerCase(), path: posix.normalize(path), start, end };
}

function countMatches(target: Target, rule: string, diagnostics: unknown) {
  if (!Array.isArray(diagnostics)) {
    return 'diagnosticsの結果なし';
  }
  let count = 0;
  const entries: unknown[] = diagnostics;
  for (const diagnostic of entries) {
    if (!position(diagnostic) || !nonblank(diagnostic.rule) || !relativeFile(diagnostic.path)) {
      return 'diagnosticsの規則・ファイル・開始位置が不正';
    }
    if (
      diagnostic.rule === rule &&
      posix.normalize(diagnostic.path) === target.path &&
      !precedes(diagnostic, target.start) &&
      precedes(diagnostic, target.end)
    ) {
      count++;
    }
  }
  return count;
}

function observed(example: Record<string, unknown>, target: Target | string, rule: string) {
  if (example.status !== 'ok') {
    return nonblank(example.status) ? `status=${example.status}` : 'statusなし';
  }
  if (!nonblank(example.command)) {
    return 'commandなし（未実行）';
  }
  if (example.rule !== rule) {
    return '実行したruleが不一致';
  }
  if (typeof target === 'string') {
    return target;
  }
  return countMatches(target, rule, example.diagnostics);
}

function overlap(a: Target, b: Target) {
  return (
    a.revision === b.revision &&
    a.path === b.path &&
    precedes(a.start, b.end) &&
    precedes(b.start, a.end)
  );
}

function point(value: unknown) {
  return position(value) ? `${value.line}:${value.column}` : '不明';
}

function show(value: unknown) {
  return nonblank(value) ? value : '不明';
}

function checkOverlap(target: Target, targets: Target[], errors: string[]) {
  const other = targets.find((previous) => overlap(target, previous));
  if (other) {
    errors.push(`${other.label}と対象範囲が重複`);
  }
  targets.push(target);
}

function checkExample(
  label: string,
  value: unknown,
  rule: string,
  targets: Target[],
  kind: 'before' | 'after' | 'valid',
): Check {
  const example = isRecord(value) ? value : {};
  const { source, revision, path, start, end, command, reason } = example;
  const target = targetOf(label, example, kind === 'valid');
  const errors: string[] = [];
  if (typeof target !== 'string') {
    checkOverlap(target, targets, errors);
  }
  if (!nonblank(source)) {
    errors.push('sourceなし');
  }
  if (reason !== undefined) {
    errors.push(nonblank(reason) ? reason : 'reasonが不正');
  }
  const count = isRecord(value) ? observed(example, target, rule) : '結果なし';
  const before = kind === 'before';
  const detected = typeof count === 'number' && count > 0;
  if (typeof count === 'number' && before !== detected) {
    errors.push(before ? '見逃し' : '誤検知');
  }
  const actual = typeof count === 'number' ? `${count}件` : `未確認（${count}）`;
  const location = `${show(source)} @ ${show(revision)} ${show(path)} [${point(start)}, ${point(end)})`;
  const line = `  - ${label} ${location}、コマンド ${show(command)}、期待 ${before ? '1件以上' : '0件'}、実際 ${actual}`;
  return {
    ok: typeof count === 'number' && errors.length === 0,
    line: [line, ...errors].join('、'),
  };
}

function supportingPrs(source: Record<string, unknown>, issue: string) {
  if (!Array.isArray(source.rules)) {
    return 'countのrulesが必要';
  }
  const matches: unknown[] = source.rules.filter(
    (entry: unknown) => isRecord(entry) && entry.issue === issue,
  );
  if (matches.length !== 1) {
    return matches.length ? 'rulesにissueが複数一致' : 'rulesにissueが一致する候補なし';
  }
  const [candidate] = matches;
  if (!isRecord(candidate) || !Array.isArray(candidate.prs) || !candidate.prs.every(positive)) {
    return 'rulesのprsには正の整数のPR番号が必要';
  }
  const prs: number[] = candidate.prs;
  if (prs.length < 2) {
    return 'rulesのprsには異なるPRが2件以上必要';
  }
  if (new Set(prs).size !== prs.length) {
    return 'rulesのprsに重複あり';
  }
  return prs;
}

function failure(reason: string): Check {
  return { ok: false, line: `  - ${reason}` };
}

function pairs(expected: number[], values: unknown, checks: Check[]) {
  const byPr = new Map<number, Record<string, unknown>>();
  if (!Array.isArray(values)) {
    checks.push(failure('prsに修正前後の組の配列が必要'));
    return byPr;
  }
  for (const item of values) {
    if (!isRecord(item) || !positive(item.pr)) {
      checks.push(failure('prsのprが不正'));
      continue;
    }
    if (!expected.includes(item.pr)) {
      checks.push(failure(`#${item.pr} は根拠のPRにない`));
    }
    if (byPr.has(item.pr)) {
      checks.push(failure(`#${item.pr} の結果が重複`));
    }
    byPr.set(item.pr, item);
  }
  return byPr;
}

function checkExamples(expected: number[], items: Record<string, unknown>, rule: string) {
  const targets: Target[] = [];
  const checks: Check[] = [];
  const byPr = pairs(expected, items.prs, checks);
  for (const pr of expected) {
    const { before, after } = byPr.get(pr) ?? {};
    checks.push(
      checkExample(`#${pr} 修正前`, before, rule, targets, 'before'),
      checkExample(`#${pr} 修正後`, after, rule, targets, 'after'),
    );
    if (
      isRecord(before) &&
      isRecord(after) &&
      nonblank(before.revision) &&
      nonblank(after.revision) &&
      before.revision.toLowerCase() === after.revision.toLowerCase()
    ) {
      checks.push(failure(`#${pr} 修正前後が同じ版（${before.revision}）`));
    }
  }
  if (!Array.isArray(items.valid) || items.valid.length === 0) {
    checks.push(failure('validに独立した許容例が1件以上必要'));
  } else {
    for (const [i, example] of items.valid.entries()) {
      checks.push(checkExample(`許容例${i + 1}`, example, rule, targets, 'valid'));
    }
  }
  return checks;
}

type Diagnosis = { issue?: string; rule?: string; report: string; severity?: 'error' | 'warning' };

export function diagnose(source: Record<string, unknown>, items: unknown): Diagnosis {
  if (!isRecord(items) || !nonblank(items.issue) || !nonblank(items.rule)) {
    return { report: '保留（--itemsにissueとruleが必要。合計件数だけでは判定できません）' };
  }
  const { issue, rule, existing } = items;
  const expected = supportingPrs(source, issue);
  const checks =
    typeof expected === 'string' ? [failure(expected)] : checkExamples(expected, items, rule);
  const measured = existing === 0 || positive(existing);
  const passed = measured && checks.every((check) => check.ok);
  const severity = existing === 0 ? 'error' : 'warning';
  const decision = passed ? `提案（全例が期待どおり、${severity}）` : '保留（検証未達）';
  const report = [
    `- ${issue} / ${rule}、${measured ? '既存 ' + existing + '件' : 'existingは非負整数が必要'}、${decision}`,
    ...checks.map((check) => check.line),
  ].join('\n');
  return { issue, rule, report, ...(passed ? { severity } : {}) };
}
