import { vitestConfig as createVitestConfig, vitestHeader } from './support/vitest.ts';
import { expect, test } from 'bun:test';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { config, files, run, installedFixtureWithModules } from './support/rein-batch.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { verifiedPath } from '../src/records.ts';
import { useGeneratedSkill } from './support/rein-skill.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();
useGeneratedSkill();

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
        '.rein.json': JSON.stringify(vitestConfig),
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

function skipFiles(allowSkipped: boolean, tests: Record<'a' | 'b' | 'c', string>) {
  return {
    ...files,
    '.gitignore': 'node_modules\n',
    '.rein.json': JSON.stringify(createVitestConfig({ ...config, allowSkipped })),
    'test/a.test.ts': vitestHeader + tests.a,
    'test/b.test.ts': vitestHeader + tests.b,
    'test/c.test.ts': vitestHeader + tests.c,
  };
}

for (const { kind, unexecuted, allowSkipped, code, diagnostic } of [
  { kind: 'skip', unexecuted: skipped, allowSkipped: true, code: 0, diagnostic: 'quality選択: 3' },
  { kind: 'todo', unexecuted: todo, allowSkipped: true, code: 0, diagnostic: 'quality選択: 3' },
  {
    kind: 'skip',
    unexecuted: skipped,
    allowSkipped: false,
    code: 1,
    diagnostic: '未実行: Vitestにskipまたはtodoがあります',
  },
  {
    kind: 'todo',
    unexecuted: todo,
    allowSkipped: false,
    code: 1,
    diagnostic: '未実行: Vitestにskipまたはtodoがあります',
  },
]) {
  test(`Vitestで成功したテストに${kind}が混在すると、allowSkipped=${allowSkipped}に従う`, async () => {
    await installedFixtureWithModules(
      skipFiles(allowSkipped, { a: unexecuted, b: passed, c: passed }),
      async (f) => {
        await writeFile(join(f.repo, 'scripts/changed.ts'), 'export {};\n');
        const mixed = run(f, ['run', 'check:affected']);
        expect(mixed.code, mixed.output).toBe(code);
        expect(mixed.output).toContain(diagnostic);
      },
    );
  });
}

for (const { kind, unexecuted } of [
  { kind: 'skip', unexecuted: skipped },
  { kind: 'todo', unexecuted: todo },
]) {
  test(`Vitestで全テストが${kind}なら、allowSkippedがtrueでも失敗する`, async () => {
    await installedFixtureWithModules(
      skipFiles(true, { a: unexecuted, b: unexecuted, c: unexecuted }),
      async (f) => {
        await writeFile(join(f.repo, 'scripts/changed.ts'), 'export {};\n');
        const none = expectFailure(run(f, ['run', 'check:affected']));
        expect(none.output).toContain('未実行: Vitestで成功したテストがありません');
      },
    );
  });
}
