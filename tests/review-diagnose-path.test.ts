import { expect, test } from 'bun:test';
import { diagnose } from '../src/improve-diagnose.ts';
import { diagnosticExamples } from './support/improve.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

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
