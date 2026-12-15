import { expect, test } from 'bun:test';
import { diagnose } from '../src/improve-diagnose.ts';
import { diagnosticExamples } from './support/improve.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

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
