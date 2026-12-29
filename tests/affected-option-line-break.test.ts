import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

for (const option of ['-\nfoo', '-\rbar']) {
  test(`ハイフン直後に改行を含む未対応の引数${JSON.stringify(option)}を設定を読む前に拒否する`, () => {
    const result = spawnSync(
      process.execPath,
      [join(import.meta.dir, '../src/runtime.ts'), 'affected', option],
      { cwd: import.meta.dir, encoding: 'utf8' },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain('.rein/config.json');
    expect(result.stderr).toContain(option);
  });
}
