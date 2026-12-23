import { afterAll, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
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

export function recordChanges(f: Fixture, changedInRootAndAncestorLockfiles: string[]) {
  return {
    gitRootPath: f.repo,
    mergeBaseCommit: git(f.repo, 'rev-parse', 'HEAD'),
    changedInRootAndAncestorLockfiles,
    otherChangedOutsideRoot: [],
    untracked: [],
    changedAncestorLockfiles: [],
    existingAncestorLockfiles: [],
  };
}

export function internalRecordFile(repo: string): string {
  return join(repo, '.rein-records', 'records.json');
}

export function baseEnv(f: Fixture): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: join(import.meta.dir, '../../bin') + ':' + process.env.PATH,
    CI: 'true',
    TMPDIR: f.runnerTmpdirOutsideRepo,
  };
  for (const key of [
    'CLAUDECODE',
    'AGENT',
    'REPL_ID',
    'npm_lifecycle_event',
    'REIN_BASE',
    'REIN_FULL',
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

type RemoveFixture = (root: string) => Promise<void>;

export function fileFixture(
  files: Record<string, string>,
  run: (fixture: Fixture) => Promise<void>,
  remove?: RemoveFixture,
) {
  return withFixtureDirectory(async (f) => {
    const { repo } = f;
    for (const [name, body] of Object.entries(files)) {
      await mkdir(dirname(join(repo, name)), { recursive: true });
      await writeFile(join(repo, name), body);
    }
    await run(f);
  }, remove);
}

export const checkoutFixture: typeof fileFixture = (files, run, remove) =>
  fileFixture(
    files,
    async (f) => {
      git(f.repo, 'init', '-b', 'main');
      await run(f);
    },
    remove,
  );

export const fixture: typeof fileFixture = (files, run, remove) =>
  checkoutFixture(
    files,
    async (f) => {
      const { repo } = f;
      await appendFile(
        join(repo, '.git/config'),
        '\n[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n',
      );
      commitFixture(repo, 'base');
      await run(f);
    },
    remove,
  );

export function reusableFixture(create: typeof fixture, files: Record<string, string>) {
  let template: string;
  let prepared: Promise<void> | undefined;
  const copy = { recursive: true, verbatimSymlinks: true };

  afterAll(async () => {
    if (template) {
      await rm(template, { recursive: true, force: true });
    }
  });

  return async (body: (f: Fixture) => Promise<void>) => {
    prepared ??= create(files, async (f) => {
      template = await mkdtemp(join(tmpdir(), 'rein-template-'));
      cpSync(f.repo, template, copy);
    });
    await prepared;
    await withFixtureDirectory(async (f) => {
      cpSync(template, f.repo, copy);
      await body(f);
    });
  };
}

async function withFixtureDirectory(
  run: (fixture: Fixture) => Promise<void>,
  remove: RemoveFixture = (root) => rm(root, { recursive: true, force: true }),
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
