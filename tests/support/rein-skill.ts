import { afterAll, beforeAll } from 'bun:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { generate } from '../../scripts/build.ts';
import { isRecord } from './json.ts';

export const pluginSkills = join(import.meta.dir, '../../plugins/setup-rein/skills');

export async function skillDirectories() {
  const entries = await readdir(pluginSkills, { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

export function pluginManifest() {
  const plugin: unknown = JSON.parse(
    readFileSync(
      resolve(import.meta.dir, '../../plugins/setup-rein/.claude-plugin/plugin.json'),
      'utf8',
    ),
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

const root = join(tmpdir(), `rein-skill-${randomUUID()}`);
let generated: ReturnType<typeof generate> | undefined;

export const skillSetup = join(root, 'scripts/setup.mjs');

export function useGeneratedSkill() {
  beforeAll(async () => {
    mkdirSync(root);
    assert(
      spawnSync('git', ['rev-parse', '--git-dir'], { cwd: root }).status !== 0,
      `スキルの置き場がGit checkoutの中にあります。この中では、スキルがこのrepoのgitとnode_modulesに頼っていてもテストが通ります: ${root}`,
    );
    generated ??= generate();
    for (const [path, body] of await generated) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), body);
    }
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });
}
