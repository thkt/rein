import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { delimiter, dirname, join, resolve as resolvePath, sep } from 'node:path';
import { commandRunner } from './command.ts';
import { withoutGitLocation } from './process-environment.ts';
import { mutation, type KeyReport, type MutationReport } from './mutator.ts';
import { dependencyRange, errorMessage } from './values.ts';

type Target = { root: string; module: string; key?: string };
interface KeyTarget extends Target {
  key: string;
}
interface ModuleTarget extends Target {
  key?: undefined;
}
type Result = KeyReport | MutationReport | { error: string };

function apiEnvironment(root: string) {
  const env = withoutGitLocation(process.env);
  delete env.BUN_OPTIONS;
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  delete env.INIT_CWD;
  const { directory, top } = dependencyRange(root);
  const bin = join('node_modules', '.bin');
  const local = [];
  for (let current = directory; ; current = dirname(current)) {
    local.push(join(current, bin));
    if (current === top) {
      break;
    }
  }
  const system = (env.PATH ?? '/usr/bin:/bin')
    .split(delimiter)
    .filter((entry) => entry !== '' && !resolvePath(entry).endsWith(sep + bin));
  env.PATH = [...local, ...system].join(delimiter);
  env.PWD = directory;
  return env;
}

export function verifyMutation(target: KeyTarget): Promise<KeyReport>;
export function verifyMutation(target: ModuleTarget): Promise<MutationReport>;
export async function verifyMutation({
  root,
  module,
  key,
}: Target): Promise<KeyReport | MutationReport> {
  assert(key !== '', '再検査する鍵が空です');
  const child = fork(import.meta.path, key === undefined ? [module] : [module, key], {
    cwd: root,
    execArgv: ['--no-env-file'],
    env: apiEnvironment(root),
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
