import { expect, test } from 'bun:test';
import { diagnose } from '../src/improve-diagnose.ts';
import { diagnosticExamples } from './support/improve.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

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
