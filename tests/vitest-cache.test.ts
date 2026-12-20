import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { readdir, readFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { baseEnv, fixture, linkModules } from './support/rein-batch.ts';
import { vitestHeader, vitestModules } from './support/vitest.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

test('一時環境でVitestを繰り返し、並行して実行しても、成功・失敗とも共有キャッシュに変更を残さない', async () => {
  const files = { 'shared/.vitest-cache/other': 'keep', 'shared/@mizchi/other/package.json': '{}' };
  await fixture(files, async (outer) => {
    const shared = join(outer.repo, 'shared');
    const cache = join(shared, '.vitest-cache');
    for (const name of ['vitest', '@mizchi/mutator']) {
      await symlink(join(vitestModules, name), join(shared, name));
    }

    async function checkRun(fail: boolean) {
      let repo = '';
      const failure = new Error('Vitest failed');
      const run = fixture(
        {
          'sample.test.ts': vitestHeader + `test('sample', () => expect(1).toBe(${fail ? 2 : 1}));`,
        },
        async (f) => {
          repo = f.repo;
          await linkModules(repo, shared);
          expect(await readdir(join(repo, 'node_modules/@mizchi'))).toEqual(['mutator']);
          const child = Bun.spawn(['node', join(shared, 'vitest/vitest.mjs'), 'run'], {
            cwd: repo,
            env: baseEnv(f),
            stdout: 'pipe',
            stderr: 'pipe',
          });
          const [code, stdout, stderr] = await Promise.all([
            child.exited,
            child.stdout.text(),
            child.stderr.text(),
          ]);
          expect(code, stdout + stderr).toBe(fail ? 1 : 0);
          const local = await readdir(join(repo, 'node_modules/.vitest-cache'));
          expect(local.some((name) => name.startsWith('_manifest-'))).toBe(true);
          if (fail) {
            expect(stderr).toContain('expected 1 to be 2');
            throw failure;
          }
        },
      );
      if (fail) {
        await expect(run).rejects.toBe(failure);
      } else {
        await run;
      }
      expect(existsSync(repo)).toBe(false);
      expect(await readFile(join(cache, 'other'), 'utf8')).toBe('keep');
      expect(await readdir(cache)).toEqual(['other']);
    }

    await checkRun(false);
    await checkRun(false);
    await Promise.all([checkRun(false), checkRun(true)]);
  });
});
