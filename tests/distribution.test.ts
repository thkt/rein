import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, files, baseEnv } from './support/rein-batch.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

test('単独利用ではローカルにインストールしたCLIがPATHの共有版より優先され、対象に実行部を置かない', async () => {
  await fixture(
    {
      ...files,
      'package.json': JSON.stringify({
        packageManager: 'npm@11.0.0',
        scripts: { check: 'bun test' },
      }),
      '.rein.json': JSON.stringify({ ...JSON.parse(files['.rein.json']), mutation: false }),
    },
    async (f) => {
      const options = { cwd: f.repo, encoding: 'utf8', env: baseEnv(f) } as const;
      const archive = join(f.runnerTmpdirOutsideRepo, 'rein.tgz');
      const packed = spawnSync(process.execPath, ['pm', 'pack', '--filename', archive], {
        ...options,
        cwd: join(import.meta.dir, '..'),
      });
      expect(packed.status, packed.stderr).toBe(0);
      const installed = spawnSync(
        'npm',
        ['install', '--offline', '--ignore-scripts', '--save-dev', archive],
        options,
      );
      expect(installed.status, installed.stderr).toBe(0);
      const local = join(f.repo, 'node_modules/.bin/rein');
      const applied = spawnSync(
        local,
        ['setup', 'apply', '--repo', f.repo, '--feedback-command', 'bun run check:affected'],
        options,
      );
      expect(applied.status, applied.stderr).toBe(0);
      await writeFile(join(f.signalsOutsideRepo, 'rein'), '#!/bin/sh\nexit 71\n', { mode: 0o755 });
      const checked = spawnSync('npm', ['run', 'check:classification'], {
        ...options,
        env: { ...options.env, PATH: f.signalsOutsideRepo + ':' + options.env.PATH },
      });
      expect(checked.status, checked.stdout + checked.stderr).toBe(0);
      expect(await Bun.file(join(f.repo, 'scripts/rein/runtime.mjs')).exists()).toBe(false);
    },
  );
});
