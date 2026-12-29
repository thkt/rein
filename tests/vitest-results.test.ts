import { vitestConfig as createVitestConfig, vitestHeader } from './support/vitest.ts';
import { expect, test } from 'bun:test';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { config, files, run, installedFixtureWithModules } from './support/rein-batch.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { verifiedPath } from '../src/records.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

const vitestFiles = {
  ...files,
  '.gitignore': 'node_modules\n',
  'vitest.config.ts': `import { configDefaults, defineConfig } from 'vitest/config';
export default defineConfig({
  test: { exclude: [...configDefaults.exclude, ...(process.env.DROP_B ? ['test/b.test.ts'] : [])] },
});
`,
  'test/a.test.ts': `${vitestHeader}import { value } from '../src/input.ts';\ntest('a', () => expect(value).toBeGreaterThan(0));\n`,
  'test/b.test.ts': `${vitestHeader}test('b', () => expect(1).toBe(1));\n`,
  'test/c.test.ts': `${vitestHeader}test('c', () => expect(1).toBe(1));\n`,
};

for (const { title, changedPath, dependencies, selected } of [
  {
    title: '全qualityの実行で、Vitestが実行しなかったqualityがあれば成功にしない',
    changedPath: 'scripts/changed.ts',
    dependencies: config.dependencies,
    selected: 3,
  },
  {
    title: '明示依存で選んだqualityをVitestが実行しなければ成功にしない',
    changedPath: 'src/input.ts',
    dependencies: [{ inputs: ['src/input.ts'], tests: ['test/b.test.ts'] }],
    selected: 2,
  },
]) {
  test(title, async () => {
    const vitestConfig = createVitestConfig({ ...config, dependencies });
    await installedFixtureWithModules(
      {
        ...vitestFiles,
        '.rein/config.json': JSON.stringify(vitestConfig),
      },
      async (f) => {
        await writeFile(join(f.repo, changedPath), 'export const value = 2;\n');
        const control = expectSuccess(run(f, ['run', 'check:affected'], {}, 60000));
        expect(control.output).toContain(`quality選択: ${selected}`);
        await rm(verifiedPath(f.repo), { force: true });
        const missing = expectFailure(run(f, ['run', 'check:affected'], { DROP_B: '1' }, 60000));
        expect(missing.output).toContain('Vitestの選択したテストの結果が欠落しています');
        expect(missing.output).not.toContain('選択したqualityが成功しました');
      },
    );
  });
}

const skipped = "test.skip('unexecuted', () => expect(1).toBe(2));\n";
const todo = "test.todo('unexecuted');\n";
const passed = "test('passed', () => expect(1).toBe(1));\n";

for (const [kind, unexecuted] of Object.entries({ skip: skipped, todo })) {
  for (const { allowSkipped, mixed, diagnostic } of [
    { allowSkipped: true, mixed: true, diagnostic: 'quality選択: 3' },
    { allowSkipped: false, mixed: true, diagnostic: '未実行: Vitestにskipまたはtodoがあります' },
    { allowSkipped: true, mixed: false, diagnostic: '未実行: Vitestで成功したテストがありません' },
  ]) {
    test(`Vitestで${kind}が${mixed ? '混在' : '全件'}、allowSkipped=${allowSkipped}`, async () => {
      const other = vitestHeader + (mixed ? passed : unexecuted);
      await installedFixtureWithModules(
        {
          ...files,
          '.gitignore': 'node_modules\n',
          '.rein/config.json': JSON.stringify(createVitestConfig({ ...config, allowSkipped })),
          'test/a.test.ts': vitestHeader + unexecuted,
          'test/b.test.ts': other,
          'test/c.test.ts': other,
        },
        async (f) => {
          await writeFile(join(f.repo, 'scripts/changed.ts'), 'export {};\n');
          const result = run(f, ['run', 'check:affected']);
          expect(result.code, result.output).toBe(mixed && allowSkipped ? 0 : 1);
          expect(result.output).toContain(diagnostic);
        },
      );
    });
  }
}
