import assert from 'node:assert/strict';

import { readFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';

import { join, resolve } from 'node:path';

import { isRecord } from './json.ts';

export const pluginSkills = join(import.meta.dir, '../../skills');

export async function skillDirectories() {
  const entries = await readdir(pluginSkills, { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

export function pluginManifest() {
  const plugin: unknown = JSON.parse(
    readFileSync(resolve(import.meta.dir, '../../.claude-plugin/plugin.json'), 'utf8'),
  );
  assert(
    isRecord(plugin) && typeof plugin.version === 'string' && typeof plugin.repository === 'string',
    'plugin.jsonのversionとrepositoryを文字列で書いてください',
  );
  return { version: plugin.version, repository: plugin.repository };
}

function readMutatorVersion() {
  const pkg: unknown = JSON.parse(
    readFileSync(resolve(import.meta.dir, '../../package.json'), 'utf8'),
  );
  assert(isRecord(pkg) && isRecord(pkg.devDependencies));
  const version = pkg.devDependencies['@mizchi/mutator'];
  assert(typeof version === 'string');
  return version;
}

export const mutatorVersion = readMutatorVersion();

export const skillSetup = resolve(import.meta.dir, '../../src/setup.ts');
