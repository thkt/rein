import { expect, test } from 'bun:test';
import { diagnosticExamples } from './support/improve.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

function run(literal: string) {
  const { counts, input } = diagnosticExamples();
  const data = JSON.stringify(input).replace('"existing":0', '"existing":' + literal);
  return Bun.spawnSync(
    [
      '/bin/bash',
      '-c',
      'bin/rein improve diagnose <(printf %s "$COUNTS") --items <(printf %s "$DATA")',
    ],
    {
      env: { ...process.env, COUNTS: JSON.stringify(counts), DATA: data },
    },
  );
}

test('整数に丸められる小数の既存件数でも保留する', () => {
  expect(run('1').exitCode).toBe(0);
  for (const literal of ['0.99999999999999999', '1.00000000000000001', '9007199254740991.1']) {
    const result = run(literal);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).not.toContain('severity');
    expect(result.stdout.toString() + result.stderr.toString()).toContain('existing');
  }
});

test('ゼロに丸められる既存件数でも保留する', () => {
  for (const literal of ['-1e-400', '1e-400']) {
    const result = run(literal);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).not.toContain('severity');
    expect(result.stdout.toString()).toContain('existing');
  }
});

test('小数点や指数を含んでも値が整数なら既存件数として使える', () => {
  for (const literal of ['1.0', '100e-2', '0.001e3', '0e-400']) {
    const result = run(literal);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain(literal === '0e-400' ? 'error' : 'warning');
  }
});
