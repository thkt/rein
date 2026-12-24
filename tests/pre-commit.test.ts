import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { useDefaultTimeout } from './support/default-timeout.ts';
import { baseEnv, fixture, type Fixture } from './support/rein-batch.ts';

useDefaultTimeout();

const repoRoot = resolve(import.meta.dir, '..');
const unformatted = 'export const a   =  "x"\n';
const formatted = "export const a = 'x';\n";

function git(f: Fixture, ...args: string[]) {
  const result = spawnSync(
    'git',
    [
      '-c',
      `core.hooksPath=${join(repoRoot, '.githooks')}`,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      ...args,
    ],
    {
      cwd: f.repo,
      encoding: 'utf8',
      env: baseEnv(f),
    },
  );
  return { status: result.status, stdout: result.stdout, output: result.stdout + result.stderr };
}

async function withUnformattedSource(run: (f: Fixture) => Promise<void>) {
  const oxfmtrc = await Bun.file(join(repoRoot, '.oxfmtrc.json')).text();
  const placeholder = 'export {};\n';
  await fixture(
    {
      '.oxfmtrc.json': oxfmtrc,
      'models/a.ts': placeholder,
      'scripts/a.ts': placeholder,
      'src/a.ts': placeholder,
      'tests/a.ts': placeholder,
    },
    async (f) => {
      await writeFile(join(f.repo, 'src/a.ts'), unformatted);
      await run(f);
    },
  );
}

test.each([
  ['addしてからのcommit', ['add', 'src/a.ts'], ['commit', '-m', 'x']],
  ['commit -a', ['status'], ['commit', '-am', 'x']],
])('%sでは、整形した内容をcommitし、作業ツリーに差分を残さない', async (_, prepare, commit) => {
  await withUnformattedSource(async (f) => {
    expect(git(f, ...prepare).status).toBe(0);
    const committed = git(f, ...commit);
    expect(committed.status, committed.output).toBe(0);
    expect(git(f, 'show', 'HEAD:src/a.ts').stdout).toBe(formatted);
    expect(git(f, 'status', '--short').stdout).toBe('');
  });
});

test('パスを指定したcommitは、未整形なら書き換えずに止め、整形済みなら通す', async () => {
  await withUnformattedSource(async (f) => {
    const path = join(f.repo, 'src/a.ts');
    const rejected = git(f, 'commit', '-m', 'x', 'src/a.ts');
    expect(rejected.status).not.toBe(0);
    expect(rejected.output).toContain('src/a.ts');
    expect(await Bun.file(path).text()).toBe(unformatted);
    await writeFile(path, formatted);
    const committed = git(f, 'commit', '-m', 'x', 'src/a.ts');
    expect(committed.status, committed.output).toBe(0);
    expect(git(f, 'status', '--short').stdout).toBe('');
  });
});

test('同じファイルに未ステージの変更があれば、書き換えずにcommitを止める', async () => {
  await withUnformattedSource(async (f) => {
    const path = join(f.repo, 'src/a.ts');
    const wip = `${unformatted}export const wip   = 2\n`;
    expect(git(f, 'add', 'src/a.ts').status).toBe(0);
    await writeFile(path, wip);
    const rejected = git(f, 'commit', '-m', 'x');
    expect(rejected.status).not.toBe(0);
    expect(rejected.output).toContain('src/a.ts has both staged and unstaged changes');
    expect(await Bun.file(path).text()).toBe(wip);
    expect(git(f, 'show', ':src/a.ts').stdout).toBe(unformatted);
  });
});
