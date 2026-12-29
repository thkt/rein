import { linkVitest, vitestModules } from './vitest.ts';
import { expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, readFile, readdir, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { baseEnv, commitFixture, fixture, header, internalRecordFile } from './runner-affected.ts';
import type { Fixture } from './runner-affected.ts';
import { mutatorVersion, skillSetup } from './rein-skill.ts';

export { baseEnv, fixture, header, internalRecordFile };
export type { Fixture };
export const setup = skillSetup;
export const affectedArgs = [
  '--no-env-file',
  join(import.meta.dir, '../../src/runtime.ts'),
  'affected',
];

export const config = {
  runner: 'bun',
  base: 'main',
  collect: [process.execPath, 'scripts/collect.ts'],
  testGlobs: ['test/*.test.ts'],
  assurance: [],
  prepare: [],
  bunArgs: ['--no-env-file'],
  globalChanges: ['scripts/**'],
  dependencies: [],
};
export const files = {
  'package.json': JSON.stringify({
    private: true,
    type: 'module',
    packageManager: 'bun@1.4.4',
    scripts: { check: 'bun test ./test' },
    devDependencies: { '@mizchi/mutator': mutatorVersion },
  }),
  '.rein/config.json': JSON.stringify(config),
  'scripts/collect.ts':
    "import { readdirSync } from 'node:fs'; console.log(JSON.stringify(readdirSync('test').filter(p => p.endsWith('.test.ts')).map(p => 'test/' + p)));\n",
  'src/input.ts': 'export const value = 1;\n',
  'test/a.test.ts':
    header +
    "import { value } from '../src/input.ts'; test('a', () => expect(value).toBeGreaterThan(0));\n",
  'test/b.test.ts': header + "test('b', () => expect(1).toBe(1));\n",
};

export function writeConfig(f: Fixture, value: unknown) {
  return writeFile(join(f.repo, '.rein/config.json'), JSON.stringify(value));
}

export function run(
  f: Fixture,
  args: string[],
  env: NodeJS.ProcessEnv = {},
  timeoutMs = 15000,
  executable = process.execPath,
) {
  const result = spawnSync(executable, args, {
    cwd: f.repo,
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...baseEnv(f), ...env },
  });
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  return {
    code: result.status,
    output: result.stdout + result.stderr,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

export function installed(f: Fixture) {
  const applied = applyFeedback(f, 'bun run check:affected');
  expect(applied.code, applied.output).toBe(0);
  commitFixture(f.repo, 'configured');
}

export async function linkModules(directory: string, source = vitestModules) {
  await linkVitest(directory, source);
  await linkMutator(directory, source);
}

export async function linkMutator(directory: string, source = vitestModules) {
  const scope = join(directory, 'node_modules/@mizchi');
  await mkdir(scope, { recursive: true });
  await symlink(join(source, '@mizchi/mutator'), join(scope, 'mutator'));
}

export const installedFixtureWithModules: typeof fixture = (initialFiles, body) =>
  fixture(initialFiles, async (f) => {
    await linkModules(f.repo);
    installed(f);
    return body(f);
  });

export const installedFixture: typeof fixture = (initialFiles, body) =>
  fixture(initialFiles, (f) => {
    installed(f);
    return body(f);
  });

export async function recordEveryQualityLeavingInputChanged(f: Fixture) {
  await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
  const result = run(f, ['run', 'check:affected']);
  expect(result.code, result.output).toBe(0);
}

export const seededFixture: typeof fixture = (initialFiles, body) =>
  installedFixture(initialFiles, async (f) => {
    await recordEveryQualityLeavingInputChanged(f);
    return body(f);
  });

export function applyFeedback(
  f: Fixture,
  feedbackCommand: string,
  execute: (f: Fixture, args: string[]) => { code: number | null; output: string } = run,
) {
  return execute(f, [setup, 'apply', '--repo', f.repo, '--feedback-command', feedbackCommand]);
}

export const cliConfig = {
  ...config,
  assurance: ['test/assurance.test.ts'],
  dependencies: [{ inputs: ['data/*.json'], tests: ['test/a.test.ts'] }],
};

export const cliFiles = {
  ...files,
  'package.json': JSON.stringify({
    private: true,
    type: 'module',
    packageManager: 'bun@1.4.4',
    scripts: { check: 'bun test test', 'lint:fix': 'echo explicit-fix' },
    devDependencies: { '@mizchi/mutator': mutatorVersion },
  }),
  '.rein/config.json': JSON.stringify(cliConfig),
  'scripts/probe.ts': '\n',
  'data/value.json': '{"value":1}\n',
  'test/a.test.ts':
    header +
    "import { value } from '../src/input.ts'; test('value', () => { console.log('QUALITY_A'); expect(value).toBeLessThan(3); });\n",
  'test/b.test.ts':
    header + "test('normal', () => { console.log('QUALITY_B'); expect(1).toBe(1); });\n",
  'test/assurance.test.ts':
    header + "test('cleanup', () => { console.log('ASSURANCE_RAN'); expect(1).toBe(1); });\n",
};

export const cliClassification = {
  all: ['test/a.test.ts', 'test/assurance.test.ts', 'test/b.test.ts'],
  quality: ['test/a.test.ts', 'test/b.test.ts'],
  assurance: ['test/assurance.test.ts'],
} as const;

export async function snapshot(repo: string) {
  const entries = await readdir(repo, { recursive: true, withFileTypes: true });
  const tracked = entries.filter(
    (entry) => entry.isFile() && !join(entry.parentPath, entry.name).includes('/.git/'),
  );
  return Object.fromEntries(
    await Promise.all(
      tracked.map(async (entry) => {
        const path = join(entry.parentPath, entry.name);
        return [path.slice(repo.length + 1), await readFile(path, 'utf8')] as const;
      }),
    ),
  );
}

export function runSetup(f: Fixture, args: string[], env: NodeJS.ProcessEnv = {}) {
  return run(f, args, env, 30000);
}

export function applyWithProbe(f: Fixture, bunArgs: string[] = []) {
  const result = applyFeedback(
    f,
    'bun scripts/probe.ts && bun run check:affected',
    (target, args) => runSetup(target, [...bunArgs, ...args]),
  );
  expect(result.code, result.output).toBe(0);
}

export function feedbackTraceFile(f: Fixture) {
  return join(f.signalsOutsideRepo, 'executed.log');
}

export async function tracedExecutionsInWrittenOrder(f: Fixture) {
  return (await readFile(feedbackTraceFile(f), 'utf8')).trim().split('\n').filter(Boolean);
}

export async function fakePackageManager(f: Fixture, manager: string) {
  const bin = join(f.signalsOutsideRepo, 'bin');
  await mkdir(bin);
  const command = join(bin, manager);
  await writeFile(
    command,
    `#!${process.execPath}
import { readFileSync, writeFileSync } from 'node:fs';
const installArgv = process.argv.slice(2);
writeFileSync(process.env.INSTALL_ARGS, JSON.stringify(installArgv));
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
pkg.devDependencies ??= {};
for (const spec of installArgv.filter(arg => /^(oxlint|oxfmt|fallow|@mizchi\\/mutator)@/.test(arg))) {
  const at = spec.lastIndexOf('@');
  const [name, version] = [spec.slice(0, at), spec.slice(at + 1)];
  pkg.devDependencies[name] = process.env.INSTALL_WRONG === '1' ? '0.0.0' : version;
}
writeFileSync('package.json', JSON.stringify(pkg));
`,
  );
  await chmod(command, 0o755);
  const log = join(f.signalsOutsideRepo, 'args.json');
  return { log, env: { PATH: bin + ':' + baseEnv(f).PATH, INSTALL_ARGS: log } };
}
