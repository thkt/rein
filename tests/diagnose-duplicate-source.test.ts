import { expect, test } from 'bun:test';
import { diagnose } from '../src/improve-diagnose.ts';
import { diagnosticExamples } from './support/improve.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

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
