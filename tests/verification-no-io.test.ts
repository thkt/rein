import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

const root = join(import.meta.dir, '..');
const rule = 'ast-grep/rules/verification-no-io.yml';
const read = "import { existsSync } from 'node:fs';\nexistsSync('test.ts');\n";

for (const file of ['src/verification.ts', 'src/verification-policy.ts', 'src/improve.ts']) {
  test(`verification-no-io は判定だけで読み取りを禁止する (${file})`, () => {
    const cwd = mkdtempSync(join(tmpdir(), 'rein-verification-'));
    try {
      mkdirSync(join(cwd, 'ast-grep/rules'), { recursive: true });
      mkdirSync(join(cwd, 'src'));
      for (const path of ['sgconfig.yml', rule]) {
        copyFileSync(join(root, path), join(cwd, path));
      }

      function scan(source: string, violations: number) {
        writeFileSync(join(cwd, file), source);
        const result = spawnSync(
          join(root, 'node_modules/.bin/ast-grep'),
          ['scan', '--json=compact', file],
          {
            cwd,
            encoding: 'utf8',
          },
        );
        expect(result.status, result.stderr).toBe(violations);
        expect(JSON.parse(result.stdout)).toEqual(
          violations ? [expect.objectContaining({ ruleId: 'verification-no-io', file })] : [],
        );
      }

      const source = readFileSync(join(root, file), 'utf8');
      scan(source, 0);
      scan(read, file === 'src/improve.ts' ? 0 : 1);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}
