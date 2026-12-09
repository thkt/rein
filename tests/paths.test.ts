import { expectOutputToContain, expectOutputNotToContain } from './support/command-output.ts';
import { expect, test } from 'bun:test';
import { symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { files, fixture, header, installed, run } from './support/rein-batch.ts';
import { expectSuccess } from './support/command-exit.ts';
import { useGeneratedSkill } from './support/rein-skill.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();
useGeneratedSkill();

const dynamicFiles = {
  ...files,
  'test/a.test.ts': `${header}test('dynamic', async () => {
  console.log('DYNAMIC_RAN');
  expect((await import(['..', 'src', 'input.ts'].join('/'))).value).toBeGreaterThan(0);
});\n`,
  'test/b.test.ts': `${header}test('unrelated', () => console.log('UNRELATED_RAN'));\n`,
};

test('repo内のシンボリックリンク経由の動的importから関連選択する', async () => {
  await fixture(dynamicFiles, async (f) => {
    await symlink('src', join(f.repo, 'linked-src'), 'dir');
    await writeFile(
      join(f.repo, 'test/a.test.ts'),
      dynamicFiles['test/a.test.ts'].replace("'src'", "'linked-src'"),
    );
    installed(f);
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
    const first = expectSuccess(run(f, ['run', 'check:affected']));
    expect(first.output).toContain('UNRELATED_RAN');

    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 3;\n');
    const partial = expectSuccess(run(f, ['run', 'check:affected']));
    expectOutputToContain(partial, 'DYNAMIC_RAN', 'quality選択: 1件');
    expectOutputNotToContain(partial, 'UNRELATED_RAN', 'quality全件の理由:');
  });
});

test('repo外のモジュールが未変更なら関連選択を保ち、変更されたらそのモジュールを読むqualityだけを記録なしとして選ぶ', async () => {
  await fixture(
    {
      ...dynamicFiles,
      'test/b.test.ts': `${header}import { value } from '../../external.ts';
test('external', () => { console.log('EXTERNAL_RAN'); expect(value).toBeGreaterThan(0); });\n`,
    },
    async (f) => {
      const external = join(f.repo, '..', 'external.ts');
      await writeFile(external, 'export const value = 1;\n');
      installed(f);
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
      expectSuccess(run(f, ['run', 'check:affected']));
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 3;\n');
      const partial = expectSuccess(run(f, ['run', 'check:affected']));
      expectOutputToContain(partial, 'DYNAMIC_RAN', 'quality選択: 1件');
      expectOutputNotToContain(partial, 'EXTERNAL_RAN', 'quality全件の理由:');

      await writeFile(external, 'export const value = 2;\n');
      const stale = expectSuccess(run(f, ['run', 'check:affected']));
      expect(stale.output).toContain('依存記録が古いため、1件のqualityを記録なしとして選びます');
      expect(stale.output).not.toContain('quality全件の理由:');
      expectOutputToContain(stale, 'EXTERNAL_RAN', 'quality選択: 2件');
    },
  );
});
