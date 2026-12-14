import { expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

const testFiles = readdirSync(import.meta.dir)
  .filter((name) => name.endsWith('.test.ts'))
  .map((name) => ({ name, source: readFileSync(join(import.meta.dir, name), 'utf8') }));

test('テストはテストの登録より前にuseDefaultTimeoutを呼ぶ', () => {
  expect(testFiles.map(({ name }) => name)).toContain('records-model.test.ts');
  for (const { name, source } of testFiles) {
    expect(
      source.match(/^(?:useDefaultTimeout\(\);$|beforeAll\(|test\(|describe\()/m)?.[0],
      name,
    ).toBe('useDefaultTimeout();');
  }
});
