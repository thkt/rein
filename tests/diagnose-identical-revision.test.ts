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
