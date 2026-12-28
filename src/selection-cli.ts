import assert from 'node:assert/strict';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { readConfig } from './config.ts';
import { selectFromInventory } from './selection-targets.ts';
import { assertObject, assertRepoRelativePath, assertStringArray, tryRead } from './values.ts';

function paths(value: unknown, name: string) {
  assertStringArray(value, name);
  for (const path of value) {
    assertRepoRelativePath(path);
    assert(
      !path.includes('\0') && path.split('/').every((part) => part !== '' && part !== '.'),
      `不正なパス: ${path}`,
    );
  }
  return new Set(value);
}

export function selectionFromInput(root: string, input: unknown, full: boolean) {
  assertObject(input);
  const { tests, changed, ...extra } = input;
  assert(Object.keys(extra).length === 0, 'selectionの入力はtestsとchangedだけです');
  const available = paths(tests, 'tests');
  const changes = paths(changed, 'changed');
  const config = full || !changes.size ? undefined : tryRead(() => readConfig(root));
  return selectFromInventory(
    config,
    available,
    [...changes],
    (path) => tryRead(() => lstatSync(join(root, path)).isFile()) === true,
  );
}
