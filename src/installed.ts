import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { existingText } from './values.ts';

export const packageManagers = ['bun', 'npm', 'pnpm'] as const;
export type PackageManager = (typeof packageManagers)[number];

export const installedDirectory = 'scripts/rein';

export const runtimePath = `${installedDirectory}/runtime.mjs`;

export const recorderPath = `${installedDirectory}/record-modules.ts`;

export const improveTestsPath = 'scripts/rein/improve-tests.md';

export const improveLintPath = 'scripts/rein/improve-lint.md';

export const mutationPreloadPath = `${installedDirectory}/mutation-preload.ts`;

export const packageManagerToken = '__REIN_TARGET_PACKAGE_MANAGER__';

export function versionLine(version: string) {
  return `export const reinVersion = '${version}';\n`;
}

export function generatedVersion(body: string): string | undefined {
  const [first = '', second = ''] = body.split('\n', 2);
  return (
    /^export const reinVersion = '(\d+\.\d+\.\d+)';\s*$/.exec(first)?.[1] ??
    /^\/\/ バージョン: (\d+\.\d+\.\d+)\s*$/.exec(second)?.[1]
  );
}

export function installedFiles(
  readSkillFile: (skillRelativePath: string) => string,
  packageManager: PackageManager,
  runner: 'bun' | 'vitest',
  mutation: boolean,
) {
  const bun = runner === 'bun';
  const runtime = readSkillFile('scripts/runtime.mjs').replaceAll(
    packageManagerToken,
    packageManager,
  );
  const files = new Map([[runtimePath, runtime]]);
  for (const [target, source, enabled] of [
    [recorderPath, 'scripts/record-modules.ts', bun],
    [mutationPreloadPath, 'scripts/mutation-preload.ts', bun && mutation],
    [improveTestsPath, 'references/improve-tests.md', mutation],
    [improveLintPath, 'references/improve-lint.md', true],
  ] as const) {
    if (enabled) {
      files.set(target, readSkillFile(source));
    }
  }
  return files;
}

export function* changedPlacements(root: string, files: Iterable<readonly [string, string]>) {
  for (const [path, body] of files) {
    const target = join(root, path);
    const previous = existingText(target);
    if (previous !== body) {
      yield { path, target, body, previous };
    }
  }
}

export function writePlaced(target: string, body: string) {
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, body);
}
