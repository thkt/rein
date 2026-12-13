import { expect } from 'bun:test';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { run, type Fixture } from './rein-batch.ts';
import { expectSuccess } from './command-exit.ts';
import { expectOutputToContain, expectOutputNotToContain } from './command-output.ts';

export async function recordEveryQuality(
  f: Fixture,
  expectedOutput?: string,
  env?: NodeJS.ProcessEnv,
) {
  const untrackedFileNoTestImports = join(f.repo, 'seed.txt');
  await writeFile(untrackedFileNoTestImports, 'seed\n');
  const result = expectSuccess(run(f, ['run', 'check:affected'], env));
  if (expectedOutput !== undefined) {
    expect(result.output).toContain(expectedOutput);
  }
  await rm(untrackedFileNoTestImports);
}

export function expectPartialQuality(
  result: { output: string },
  count: number,
  passed: string[],
  absent: string[],
) {
  expectOutputToContain(result, ...passed);
  expectOutputNotToContain(result, ...absent);
  expect(result.output).toContain(`quality選択: ${count}`);
  expect(result.output).not.toContain('quality全件の理由:');
}

export const fullReason = 'quality全件の理由: REIN_FULLの指定';

export function fullReasonLine(output: string) {
  return output.split('\n').find((line) => line.startsWith('quality全件の理由:'));
}
