import { detectPackageManager, gitRoot as findGitRoot, packageScripts } from './inspect.ts';
import assert from 'node:assert/strict';
import { basename, join } from 'node:path';
import { baseVariable, fullVariable } from './changes.ts';
import type { RuntimeBase } from './changes.ts';
import { callsOperation } from './installed.ts';
import type { PackageManager } from './installed.ts';
import { commandRunner } from './command.ts';
import { readObject, shellQuote } from './values.ts';

let detected: PackageManager | undefined;
export function targetManager() {
  return (detected ??= targetFor(process.cwd()).manager);
}

export function targetFor(root: string) {
  const top = findGitRoot(root);
  const manager = detectPackageManager(
    root,
    top,
    readObject(join(root, 'package.json')).packageManager,
  );
  if (manager.packageManager === null) {
    assert.fail(manager.reason);
  }
  return { root, top, manager: manager.packageManager };
}

export type Operation = 'affected' | 'classification' | 'changed' | 'mutation';

export const argumentSeparator: Record<PackageManager, string> = { bun: '', npm: ' --', pnpm: '' };

function directCommand() {
  return [basename(process.execPath), ...process.argv.slice(1)].map(shellQuote).join(' ');
}

export function retryCommand(root: string, operation: Operation, options: string[]) {
  if (operation === 'mutation') {
    return directCommand();
  }
  if (operation === 'changed') {
    const name = process.env.npm_lifecycle_event ?? '';
    return callsOperation(packageScripts(root)[name], operation)
      ? `${targetManager()} run ${shellQuote(name)}`
      : directCommand();
  }
  const scripts = packageScripts(root);
  const connected = `check:${operation}`;
  let name = connected;
  if (typeof scripts[connected] !== 'string') {
    const active = process.env.npm_lifecycle_event ?? '';
    const names = Object.keys(scripts);
    name = callsOperation(scripts[active], operation)
      ? active
      : (names.find((key) => scripts[key] === `rein ${operation}`) ??
        names.find((key) => callsOperation(scripts[key], operation)) ??
        connected);
  }
  const suffix = options.length
    ? argumentSeparator[targetManager()] + ' ' + options.map(shellQuote).join(' ')
    : '';
  return `${targetManager()} run ${shellQuote(name)}${suffix}`;
}

export function runnerFor(
  root: string,
  operation: Operation,
  options: string[],
  specified?: RuntimeBase,
  full = false,
) {
  const envAssignmentsForRetry =
    (full ? `${fullVariable}=1 ` : '') +
    (specified?.from === 'environment' ? `${baseVariable}=${shellQuote(specified.ref)} ` : '');
  return commandRunner(envAssignmentsForRetry + retryCommand(root, operation, options));
}
