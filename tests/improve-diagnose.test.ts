import { expect, test } from 'bun:test';
import { diagnose } from '../src/improve-diagnose.ts';
import { diagnosticExamples } from './support/improve.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

test('修正前後で同じ版なら移動しても保留し、別の版への移動は許す', () => {
  const { input, counts, first, second } = diagnosticExamples();
  const check = () => diagnose(counts, input);
  second.after.revision = second.before.revision;
  expect(check().severity).toBeUndefined();
  second.after.path = './src/a.ts';
  expect(check().severity).toBeUndefined();
  second.after.path = 'moved.ts';
  expect(check().report).toContain('同じ版');
  expect(check().severity).toBeUndefined();
  second.after.revision = first.after.revision;
  expect(check().severity).toBe('error');
});

test('同じ版の同じ箇所を修正前後として提案しない', () => {
  const { input, counts, first } = diagnosticExamples();
  first.after.revision = first.before.revision.toUpperCase();
  const result = diagnose(counts, input);
  expect(result.severity).toBeUndefined();
  expect(result.report).toContain('#222 修正前後が同じ版');
  expect(result.report).toContain(first.before.revision);
});

test('別のPRに修正前後の範囲を複製しても提案できない', () => {
  const { input, counts, first, second } = diagnosticExamples();
  const copied = { ...structuredClone(first), pr: 226 };
  for (const source of [first.before.source, second.before.source]) {
    const result = diagnose(counts, {
      ...input,
      prs: [first, { ...copied, before: { ...copied.before, source } }],
    });
    expect(result.severity).toBeUndefined();
    expect(result.report).toContain('重複');
    expect(result.report).toContain('#222');
    expect(result.report).toContain('#226');
  }
});

test('修正前後の一方だけでも別のPRや許容例と同じ版・パスの範囲が重なると保留する', () => {
  const { counts, input, first, second, allowed } = diagnosticExamples();
  const check = () => diagnose(counts, input);
  second.after.revision = first.before.revision;
  second.after.path = './src/a.ts';
  second.after.start = { line: 7, column: 14 };
  second.after.end = { line: 8, column: 2 };
  expect(check().severity).toBeUndefined();
  expect(check().report).toContain('重複');
  second.after.start.column = 15;
  expect(check().severity).toBe('error');
  allowed.source = 'repo/example';
  allowed.revision = first.before.revision;
  expect(check().severity).toBeUndefined();
  expect(check().report).toContain('許容例1');
  allowed.path = 'other.ts';
  expect(check().severity).toBe('error');
  expect(diagnose(counts, { ...input, valid: [allowed, allowed] }).severity).toBeUndefined();
});

test('再集計で根拠が増えたらその入力では追加PRの結果も必要', () => {
  const { input, counts } = diagnosticExamples();
  expect(diagnose(counts, input).severity).toBe('error');
  const next = { ...counts, rules: [{ issue: input.issue, prs: [222, 226, 230] }] };
  const result = diagnose(next, input);
  expect(result.severity).toBeUndefined();
  expect(result.report).toContain('#230 修正前');
  expect(result.report).toContain('#230 修正後');
  expect(result.report).toContain('結果なし');
});

test('同じ規則でも1回の入力の指摘だけを判定し、許容例の誤検知は保留する', () => {
  const { input, counts, first, second, hit, allowed } = diagnosticExamples();
  const full = { ...counts, rules: [...counts.rules, { issue: '別件', prs: [1, 2] }] };
  const other = {
    ...input,
    issue: '別件',
    prs: [
      { ...first, pr: 1 },
      { ...second, pr: 2 },
    ],
    valid: [allowed, { ...allowed, revision: 'f'.repeat(64), diagnostics: [hit] }],
  };
  expect(diagnose(full, input).severity).toBe('error');
  const held = diagnose(full, other);
  expect(held.report).toContain('許容例2');
  expect(held.report).toContain('誤検知');
  expect(held.severity).toBeUndefined();
  expect(diagnose(full, input).severity).toBe('error');
});

test('診断の相対パスの表記違いで誤検知を隠せない', () => {
  const { counts, input, allowed, hit } = diagnosticExamples();
  for (const path of ['./src/a.ts', 'src/../src/a.ts', 'src//a.ts']) {
    const result = diagnose(counts, {
      ...input,
      valid: [{ ...allowed, diagnostics: [{ ...hit, path }] }],
    });
    expect(result.severity).toBeUndefined();
    expect(result.report).toContain('誤検知');
  }
});

test('保留理由があっても観測した誤検知を残す', () => {
  const { counts, input, allowed, hit } = diagnosticExamples();
  for (const path of ['src/a.ts', './src/a.ts']) {
    const result = diagnose(counts, {
      ...input,
      valid: [{ ...allowed, diagnostics: [{ ...hit, path }], reason: '仕様判断が必要' }],
    });
    expect(result.severity).toBeUndefined();
    const line = result.report.split('\n').find((row) => row.includes('許容例1'));
    expect(line).toContain('仕様判断が必要');
    expect(line).toContain('誤検知');
  }
});
