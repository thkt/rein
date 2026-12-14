import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

for (const [option, ...rest] of [
  ['--dry-run', '--base', 'HEAD'],
  ['-V', '--base=HEAD'],
  ['--list'],
] as const) {
  test(`--base直後の${option}を後続の比較元にかかわらず設定を読む前に拒否する`, () => {
    const result = spawnSync(
      process.execPath,
      [join(import.meta.dir, '../scripts/rein/runtime.mjs'), 'affected', '--base', option, ...rest],
      { cwd: import.meta.dir, encoding: 'utf8' },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(option);
    expect(result.stderr).not.toContain('.rein.json');
  });
}
