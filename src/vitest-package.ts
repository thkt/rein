import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { assertObject, dependencyManifest, readObject, versionAtLeast } from './values.ts';

const minimumVitest = '5.1.2';

export function vitestPackage(root: string) {
  const packagePath = dependencyManifest(root, 'vitest');
  const require = createRequire(packagePath);
  const installed = readObject(packagePath);
  assertObject(installed.bin);
  assert(typeof installed.bin.vitest === 'string', 'Vitestの公開CLIがありません');
  const cli = join(dirname(packagePath), installed.bin.vitest);
  assert(typeof installed.version === 'string', 'Vitestのバージョンがありません');
  assert(
    versionAtLeast(installed.version, minimumVitest),
    `Vitest ${minimumVitest}以上を導入してください（現在: ${installed.version}）`,
  );
  return { require, cli };
}
