import { expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export type Fixture = {
  repo: string;
  runnerTmpdirOutsideRepo: string;
  signalsOutsideRepo: string;
};

export function git(repo: string, ...args: string[]): string {
  const result = spawnSync(
    'git',
    [
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd: repo, encoding: 'utf8' },
  );
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

export function internalRecordFile(repo: string): string {
  return join(repo, '.rein-records', 'records.json');
}

export function baseEnv(f: Fixture): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, CI: 'true', TMPDIR: f.runnerTmpdirOutsideRepo };
  const agentMarkers = ['CLAUDECODE', 'AGENT', 'REPL_ID'];
  const scriptNameThatStartedThisTest = 'npm_lifecycle_event';
  const baseAndFullRunChosenByOuterShell = ['REIN_BASE', 'REIN_FULL'];
  for (const key of [
    ...agentMarkers,
    scriptNameThatStartedThisTest,
    ...baseAndFullRunChosenByOuterShell,
  ]) {
    delete env[key];
  }
  return envWithoutOuterRecorder(env);
}

export function envWithoutOuterRecorder(
  env: NodeJS.ProcessEnv = { ...process.env },
): NodeJS.ProcessEnv {
  delete env.BUN_OPTIONS;
  for (const key of Object.keys(env)) {
    if (key.startsWith('REIN_RECORD_')) {
      delete env[key];
    }
  }
  return env;
}

export const header = "import { test, expect } from 'bun:test';\n";

export function bunPassedLine(name: string) {
  return `(pass) ${name}`;
}

export function bunFailedLine(name: string) {
  return `(fail) ${name}`;
}

export async function fixture(
  files: Record<string, string>,
  run: (fixture: Fixture) => Promise<void>,
  remove: (root: string) => Promise<void> = (root) => rm(root, { recursive: true, force: true }),
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'runner-affected-')));
  const repo = join(root, 'repo');
  const runnerTmpdirOutsideRepo = join(root, 'reports');
  const signalsOutsideRepo = join(root, 'signals');
  let failure: { error: unknown } | undefined;
  try {
    await mkdir(repo);
    await mkdir(runnerTmpdirOutsideRepo);
    await mkdir(signalsOutsideRepo);
    for (const [name, body] of Object.entries(files)) {
      await mkdir(dirname(join(repo, name)), { recursive: true });
      await writeFile(join(repo, name), body);
    }
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'maintenance.auto', 'false');
    git(repo, 'config', 'gc.auto', '0');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'base');
    await run({ repo, runnerTmpdirOutsideRepo, signalsOutsideRepo });
  } catch (error) {
    failure = { error };
  }
  await remove(root);
  if (existsSync(root)) {
    throw new Error(
      `fixtureの一時ディレクトリを消し切れませんでした: ${root}`,
      failure === undefined ? undefined : { cause: failure.error },
    );
  }
  if (failure !== undefined) {
    throw failure.error;
  }
}

export function commitFixture(repo: string, message: string) {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', message);
}
