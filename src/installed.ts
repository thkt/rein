import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ignoreName } from './config.ts';
import { existingText, sha256 } from './values.ts';

export const packageManagers = ['bun', 'npm', 'pnpm'] as const;
export type PackageManager = (typeof packageManagers)[number];

export function executionRuntime() {
  return {
    rein: join(import.meta.dir, '../bin/rein'),
    bun: process.execPath,
    bunVersion: Bun.version,
  };
}

export function verificationPath(
  directory: string,
  root: string,
  operation: 'classification' | 'affected',
) {
  return join(directory, sha256(root), operation);
}

export const mutatorDirectoryName = '.rein/mutator';

const reinIgnore = '*\n!.gitignore\n!config.json\n';

export function setupReinIgnore(root: string, preview: boolean) {
  const path = join(root, ignoreName);
  const current = existingText(path);
  if (current === undefined && !preview) {
    writeWithParents(path, reinIgnore);
  } else if (current !== reinIgnore) {
    console.log(`${ignoreName}は変更しません。次の除外規則を確認してください。\n${reinIgnore}`);
  }
}

export function outputDirectory(root: string, name: string) {
  const directory = join(root, name);
  mkdirSync(directory, { recursive: true });
  const ignore = join(directory, '.gitignore');
  if (existingText(join(root, ignoreName)) !== reinIgnore && !existsSync(ignore)) {
    writeFileSync(ignore, '*\n');
  }
  return directory;
}

export function writeWithParents(target: string, body: string) {
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, body);
}

export function callsOperation(script: unknown, operation: string): script is string {
  return (
    typeof script === 'string' &&
    new RegExp(`(?:^|[\\s"'/])rein["']?\\s+${operation}(?:\\s|$)`).test(script)
  );
}
