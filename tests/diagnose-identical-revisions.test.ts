import { expect, test } from 'bun:test';
import { diagnose } from '../src/improve-diagnose.ts';
import { diagnosticExamples } from './support/improve.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

test('同じ版の同じ箇所を修正前後として提案しない', () => {
  const { input, counts, first } = diagnosticExamples();
  first.after.revision = first.before.revision.toUpperCase();
  const result = diagnose(counts, input);
  expect(result.severity).toBeUndefined();
  expect(result.report).toContain('#222 修正前後が同じ版');
  expect(result.report).toContain(first.before.revision);
});
