import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { config, files, installedFixtureWithModules } from './support/rein-batch.ts';
import type { Fixture } from './support/rein-batch.ts';
import { baseEnv } from './support/runner-affected.ts';
import { vitestConfig, vitestHeader } from './support/vitest.ts';
import { useGeneratedSkill } from './support/rein-skill.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();
useGeneratedSkill();

async function affectedWithOutputClosedByReader(
  f: Fixture,
  executable: string,
  closedOutputs: readonly ('stdout' | 'stderr')[],
) {
  const child = spawn(executable, ['scripts/rein/runtime.mjs', 'affected'], {
    cwd: f.repo,
    env: baseEnv(f),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = new Promise<number | null>((done) => child.once('close', (code) => done(code)));
  for (const output of ['stdout', 'stderr'] as const) {
    if (closedOutputs.includes(output)) {
      child[output].destroy();
    } else {
      child[output].resume();
    }
  }
  return closed;
}

const vitestFiles = {
  ...files,
  '.gitignore': 'node_modules\n',
  '.rein.json': JSON.stringify(vitestConfig(config)),
  'test/a.test.ts': `${vitestHeader}import { value } from '../src/input.ts';
test('a', () => expect(value).toBeGreaterThan(0));
`,
  'test/b.test.ts': `${vitestHeader}test('b', () => expect(1).toBe(1));\n`,
};

const bothOutputs = ['stdout', 'stderr'] as const;

test('Bunで起動したruntimeは、テストが始まる前に出力の読み手が標準出力と標準エラーを閉じても、テストが通れば0で終わる', async () => {
  await installedFixtureWithModules(files, async (f) => {
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
    expect(await affectedWithOutputClosedByReader(f, process.execPath, bothOutputs)).toBe(0);
  });
}, 120000);

test('Bunで起動したruntimeは、テストが始まる前に出力の読み手が標準出力と標準エラーを閉じても、テストが落ちれば非ゼロで終わる', async () => {
  await installedFixtureWithModules(files, async (f) => {
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 0;\n');
    expect(await affectedWithOutputClosedByReader(f, process.execPath, bothOutputs)).not.toBe(0);
  });
}, 120000);

test('Nodeで起動したVitestの導入先のruntimeは、テストが始まる前に出力の読み手が標準出力と標準エラーを閉じても、テストが通れば0で終わる', async () => {
  await installedFixtureWithModules(vitestFiles, async (f) => {
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
    expect(await affectedWithOutputClosedByReader(f, 'node', bothOutputs)).toBe(0);
  });
}, 120000);

test('Nodeで起動したVitestの導入先のruntimeは、テストが始まる前に出力の読み手が標準出力と標準エラーを閉じても、テストが落ちれば非ゼロで終わる', async () => {
  await installedFixtureWithModules(vitestFiles, async (f) => {
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 0;\n');
    expect(await affectedWithOutputClosedByReader(f, 'node', bothOutputs)).not.toBe(0);
  });
}, 120000);
