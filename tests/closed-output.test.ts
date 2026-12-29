import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { config, files, installedFixtureWithModules } from './support/rein-batch.ts';
import type { Fixture } from './support/rein-batch.ts';
import { baseEnv, reusableFixture } from './support/runner-affected.ts';
import { vitestConfig, vitestHeader } from './support/vitest.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

async function affectedExitCode(f: Fixture, executable: string) {
  const child = spawn(executable, [join(import.meta.dir, '../src/runtime.ts'), 'affected'], {
    cwd: f.repo,
    env: baseEnv(f),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.destroy();
  child.stderr.destroy();
  return new Promise<number | null>((done, fail) => {
    child.once('error', fail);
    child.once('close', done);
  });
}

const vitestFiles = {
  ...files,
  '.gitignore': 'node_modules\n',
  '.rein/config.json': JSON.stringify(vitestConfig(config)),
  'test/a.test.ts': `${vitestHeader}import { value } from '../src/input.ts';
test('a', () => expect(value).toBeGreaterThan(0));
`,
  'test/b.test.ts': `${vitestHeader}test('b', () => expect(1).toBe(1));\n`,
};

for (const [runner, executable, project] of [
  ['Bun', process.execPath, files],
  ['Vitest', process.execPath, vitestFiles],
] as const) {
  const runnerFixture = reusableFixture(installedFixtureWithModules, project);

  test(`${runner}の検査が通れば、出力の読み手が先に閉じてもaffectedの終了コードは0になる`, async () => {
    await runnerFixture(async (f) => {
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
      expect(await affectedExitCode(f, executable)).toBe(0);
    });
  }, 120000);

  test(`${runner}の検査が落ちれば、出力の読み手が先に閉じてもaffectedの終了コードは非ゼロになる`, async () => {
    await runnerFixture(async (f) => {
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 0;\n');
      expect(await affectedExitCode(f, executable)).toBeGreaterThan(0);
    });
  }, 120000);
}
