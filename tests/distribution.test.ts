import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, files, baseEnv, type Fixture } from './support/rein-batch.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

function install(f: Fixture) {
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
  return join(f.repo, 'node_modules/.bin/rein');
}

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
      const local = install(f);
      const options = { cwd: f.repo, encoding: 'utf8', env: baseEnv(f) } as const;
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

test('同じ配布物で導入先ごとにmutationの起動引数とaffectedの案内を切り替える', async () => {
  await fixture({ 'package.json': '{}' }, async (f) => {
    const local = install(f);
    const env = baseEnv(f);
    env.PATH = f.signalsOutsideRepo + ':' + env.PATH;
    const target = join(f.repo, 'target');
    const run = (...args: string[]) => {
      const result = spawnSync(process.execPath, [local, ...args], {
        cwd: target,
        encoding: 'utf8',
        env,
      });
      expect(result.status, result.stderr + result.stdout).toBe(0);
      return result.stdout;
    };
    for (const [manager, command, usage] of [
      ['bun', 'bun run mutation input.ts', 'bun run check:affected'],
      ['npm', 'npm -s run mutation -- input.ts', 'npm run check:affected --'],
    ] as const) {
      await Bun.write(join(target, 'package.json'), JSON.stringify({ packageManager: manager }));
      await writeFile(
        join(f.signalsOutsideRepo, manager),
        `#!/bin/sh
echo "${manager} $*" > ${manager}.txt
echo '{"survived":[],"uncovered":[],"timedOut":[],"errors":[]}'
`,
        { mode: 0o755 },
      );
      run('improve', 'scan', '--module', 'input.ts');
      expect(await Bun.file(join(target, manager + '.txt')).text()).toBe(command + '\n');
      expect(run('affected', '--help')).toContain(usage + ' [オプション]');
    }
  });
});
