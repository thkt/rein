import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sha256 } from './values.ts';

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
