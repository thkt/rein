import { expect, test } from 'bun:test';
import { writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, baseEnv, cliFiles, runSetup, setup, writeConfig } from './support/rein-batch.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

test('設定の検証に失敗してもCodexの結果を分けて返す', async () => {
  const invalid = { runner: 'invalid', testGlobs: ['test/*.test.ts'], commitHook: true };
  await fixture({ ...cliFiles, '.rein/config.json': JSON.stringify(invalid) }, async (f) => {
    await writeFile(join(f.signalsOutsideRepo, 'codex'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const verify = () =>
      runSetup(f, [setup, 'verify', '--repo', f.repo, '--codex'], {
        PATH: f.signalsOutsideRepo + ':' + baseEnv(f).PATH,
      });
    const result = verify();
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      projectPassed: false,
      codexHooks: { ready: false },
    });
    expect(result.stdout).toContain('runner');
    await unlink(join(f.repo, '.rein/config.json'));
    const missing = verify();
    expect(missing.stdout).toContain('.rein/config.json');
    expect(JSON.parse(missing.stdout)).toMatchObject({
      projectPassed: false,
      codexHooks: { ready: false },
    });
    await writeConfig(f, { ...invalid, commitHook: false });
    expect(verify()).toMatchObject({ code: 1, stdout: '' });
  });
});
