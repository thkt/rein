import assert from 'node:assert/strict';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { type FeedbackConfig, matchesAny, readConfig } from './config.ts';
import { declaredChanges } from './selection.ts';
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

function requiredTests(
  root: string,
  config: FeedbackConfig,
  changes: Set<string>,
  available: Set<string>,
) {
  const declaredChange = declaredChanges(config);
  const selected = new Set(config.assurance);
  for (const path of changes) {
    const { global, mapped } = declaredChange(path);
    if (
      global ||
      path === 'bun.lockb' ||
      tryRead(() => lstatSync(join(root, path)).isFile()) !== true
    ) {
      return undefined;
    }
    if (available.has(path)) {
      selected.add(path);
    } else if (!mapped.length || matchesAny(path, config.testGlobs)) {
      return undefined;
    }
    for (const test of mapped) {
      selected.add(test);
    }
  }
  return selected.isSubsetOf(available) ? selected : undefined;
}

export function selectTests(root: string, input: unknown, full: boolean) {
  assertObject(input);
  const { tests, changed, ...extra } = input;
  assert(Object.keys(extra).length === 0, 'select-testsの入力はtestsとchangedだけです');
  const available = paths(tests, 'tests');
  const changes = paths(changed, 'changed');
  const all = { kind: 'all', tests: [...available] };
  if (full || !changes.size) {
    return all;
  }
  const config = tryRead(() => readConfig(root));
  if (config?.runner !== 'bun') {
    return all;
  }
  const selected = requiredTests(root, config, changes, available);
  if (!selected) {
    return all;
  }
  const subset = all.tests.filter(
    (path) => selected.has(path) || !matchesAny(path, config.testGlobs),
  );
  return subset.length === available.size ? all : { kind: 'some', tests: subset };
}
