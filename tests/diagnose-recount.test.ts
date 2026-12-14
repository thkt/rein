import { expect, test } from 'bun:test';
import { diagnose } from '../src/improve-diagnose.ts';
import { diagnosticExamples } from './support/improve.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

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
