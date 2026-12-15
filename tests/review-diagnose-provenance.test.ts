import { expect, test } from 'bun:test';
import { diagnose } from '../src/improve-diagnose.ts';
import { diagnosticExamples } from './support/improve.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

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
