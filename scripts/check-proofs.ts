import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const cwd = join(import.meta.dir, '..');
const lean = ['lean', '+leanprover/lean4:v4.36.0', '-DwarningAsError=true'];
const checks = new Map([
  ['Selection.lean', 'scripts/check-selection.ts'],
  ['Verification.lean', 'scripts/check-verification.ts'],
]);
const proofs = readdirSync(join(cwd, 'proofs'))
  .filter((name) => name.endsWith('.lean'))
  .toSorted();
assert(proofs.length > 0, 'proofs に Lean ファイルがありません');

for (const name of proofs) {
  const file = 'proofs/' + name;
  console.log('Checking ' + file);
  const check = checks.get(name);
  const result = Bun.spawnSync([...lean, ...(check === undefined ? [] : ['--run']), file], {
    cwd,
    stdout: check === undefined ? 'inherit' : 'pipe',
    stderr: 'inherit',
  });
  if (result.exitCode !== 0) {
    if (result.stdout !== undefined) {
      process.stderr.write(result.stdout);
    }
    process.exit(result.exitCode ?? 1);
  }
  if (check !== undefined) {
    assert(result.stdout !== undefined);
    const comparison = Bun.spawnSync([process.execPath, check], {
      cwd,
      stdin: result.stdout,
      stdout: 'inherit',
      stderr: 'inherit',
    });
    if (comparison.exitCode !== 0) {
      process.exit(comparison.exitCode ?? 1);
    }
  }
}
