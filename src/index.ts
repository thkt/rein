import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { delimiter, dirname, join, resolve as resolvePath, sep } from 'node:path';
import { commandRunner } from './command.ts';
import { mutation, type KeyReport, type MutationReport } from './mutator.ts';
import { dependencyRange, errorMessage } from './values.ts';

type Target = { root: string; module: string };
type Result = KeyReport | MutationReport | { error: string };

function mutationPath(root: string, path: string) {
  const { directory, top } = dependencyRange(root);
  const bin = join('node_modules', '.bin');
  const local = [];
  for (let current = directory; ; current = dirname(current)) {
    local.push(join(current, bin));
    if (current === top) {
      break;
    }
  }
  const system = path
    .split(delimiter)
    .filter((entry) => entry !== '' && !resolvePath(entry).endsWith(sep + bin));
  return [...local, ...system].join(delimiter);
}

export function verifyMutation(target: Target & { key: string }): Promise<KeyReport>;
export function verifyMutation(target: Target & { key?: undefined }): Promise<MutationReport>;
export async function verifyMutation({ root, module, key }: Target & { key?: string }) {
  assert(key !== '', '再検査する鍵が空です');
  const env = { ...process.env };
  delete env.BUN_OPTIONS;
  delete env.NODE_OPTIONS;
  env.PATH = mutationPath(root, env.PATH ?? '/usr/bin:/bin');
  const child = fork(import.meta.path, key === undefined ? [module] : [module, key], {
    cwd: root,
    execArgv: ['--no-env-file'],
    env,
  });
  return new Promise<KeyReport | MutationReport>((resolve, reject) => {
    child.once('message', (result: Result) => {
      if ('error' in result) {
        reject(new Error(result.error));
      } else {
        resolve(result);
      }
    });
    child.once('error', reject);
    child.once('close', (code, signal) =>
      reject(new Error(`検査結果を受信できませんでした: ${signal ?? code}`)),
    );
  });
}

if (import.meta.main && process.send) {
  try {
    const [, , module, key] = process.argv;
    assert(module !== undefined);
    const run = commandRunner('verifyMutationを同じ引数で再実行');
    process.send(await mutation(process.cwd(), run, { module, key, withAssurance: false }));
  } catch (error) {
    process.send({ error: errorMessage(error) });
  }
}
