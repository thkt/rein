import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  readdirSync,
  existsSync,
  symlinkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { readFile, readlink, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { commandRunner, type Run } from '../src/command.ts';
import { readConfig } from '../src/config.ts';
import { checkFaults } from '../src/faults.ts';
import { bunTestCopies, judgeInCopy } from '../src/mutation-copy.ts';
import { commitFixture, fixture, git } from './support/runner-affected.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

test('改行と末尾の空白がある作業ツリーから変更中のファイルを写す', async () => {
  await fixture({ 'input.txt': 'original' }, async (f) => {
    const repo = f.repo + '\nlinked ';
    git(f.repo, 'worktree', 'add', '--detach', repo);
    writeFileSync(join(repo, 'input.txt'), 'edited');
    const contents = await bunTestCopies(repo)((copy) =>
      readFile(join(copy.root, 'input.txt'), 'utf8'),
    );
    expect(contents).toBe('edited');
  });
});

test('作業中の実行権限と相対リンクを保ち、削除済みと無視したファイルは写さない', async () => {
  await fixture({ 'bin/run': 'run', deleted: 'old', '.gitignore': 'ignored' }, async ({ repo }) => {
    chmodSync(join(repo, 'bin/run'), 0o755);
    rmSync(join(repo, 'deleted'));
    writeFileSync(join(repo, 'ignored'), 'secret');
    symlinkSync('../deleted', join(repo, 'bin/link'));
    await bunTestCopies(repo)(async ({ root }) => {
      expect((await stat(join(root, 'bin/run'))).mode & 0o777).toBe(0o755);
      expect(await readlink(join(root, 'bin/link'))).toBe('../deleted');
      expect(existsSync(join(root, 'deleted'))).toBe(false);
      expect(existsSync(join(root, 'ignored'))).toBe(false);
    });
  });
});

test('追跡ディレクトリを移動して相対リンクに置き換えてもリンク先を写す', async () => {
  await fixture({ 'src/input.ts': 'before' }, async ({ repo }) => {
    renameSync(join(repo, 'src'), join(repo, 'real'));
    symlinkSync('real', join(repo, 'src'));
    await bunTestCopies(repo)(async ({ root }) => {
      expect(await readlink(join(root, 'src'))).toBe('real');
      expect(await readFile(join(root, 'src/input.ts'), 'utf8')).toBe('before');
    });
  });
});

test('HEAD と同名のタグがあっても写しのブランチを維持する', async () => {
  await fixture({ 'input.txt': 'original' }, async (f) => {
    git(f.repo, 'checkout', '-b', 'feature');
    git(f.repo, 'update-ref', 'refs/tags/HEAD', 'HEAD');
    await bunTestCopies(f.repo)(async (copy) => {
      expect(git(copy.root, 'symbolic-ref', 'HEAD')).toBe('refs/heads/feature');
    });
  });
});

const failedReport = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="1" assertions="1" failures="1" skipped="0" time="0.1">
  <testsuite name="tests/a.test.ts" file="tests/a.test.ts" tests="1" assertions="1" failures="1" skipped="0" time="0.1">
    <testcase name="a" classname="a" time="0.1" file="tests/a.test.ts" line="1" assertions="1">
      <failure type="AssertionError" />
    </testcase>
  </testsuite>
</testsuites>
`;

const passed = { code: 0, writesFailedReport: false };
const cases = [
  {
    name: '確かめの実行が成功で返った',
    baselineThenMutatedThenConfirming: [passed, { code: 1, writesFailedReport: true }, passed],
  },
  {
    name: '壊したコードの実行が報告を書かずに失敗で返った',
    baselineThenMutatedThenConfirming: [passed, { code: 1, writesFailedReport: false }],
  },
];

for (const { name, baselineThenMutatedThenConfirming } of cases) {
  test(`${name}直後にSIGTERMが届くと、判定を返さずに取消で終わる`, () =>
    cancelledAfter(baselineThenMutatedThenConfirming));
}

async function cancelledAfter(results: (typeof passed)[]) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'rein-copy-cancel-')));
  try {
    mkdirSync(join(repo, '.rein'));
    mkdirSync(join(repo, 'src'));
    writeFileSync(join(repo, 'src/a.ts'), 'export const a = 1;\n');
    writeFileSync(
      join(repo, '.rein/config.json'),
      JSON.stringify({ runner: 'bun', testGlobs: ['tests/*.test.ts'] }),
    );
    git(repo, 'init', '--quiet');
    commitFixture(repo, 'fixture');

    let calls = 0;
    const run: Run = async (argv) => {
      const { code, writesFailedReport } = results[calls++] ?? passed;
      if (writesFailedReport) {
        writeFileSync(argv.at(-1) ?? '', failedReport);
      }
      if (calls === results.length) {
        process.kill(process.pid, 'SIGTERM');
      }
      return { stdout: '', stderr: '', code, signal: null, timedOut: false };
    };

    const judgment = judgeInCopy({
      root: repo,
      config: readConfig(repo),
      run,
      tests: ['tests/a.test.ts'],
      path: 'src/a.ts',
      source: 'export const a = 1;\n',
      mutated: 'export const a = 2;\n',
    });

    const settled = await judgment.then(
      () => 'returned',
      () => 'rejected',
    );
    expect(settled).toBe('rejected');
    expect(calls).toBe(results.length);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

test('通常版と故障版のprepareとテストが書き換えた依存を次の写しに残さない', async () => {
  const files = {
    '.gitignore': 'node_modules/\n',
    'package.json': '{"workspaces":["packages/*"]}',
    'packages/lib/package.json': '{}',
    'src.ts': 'export const value = 1;',
    '.rein/config.json': JSON.stringify({
      runner: 'bun',
      testGlobs: ['*.test.ts'],
      prepare: [process.execPath, 'prepare.ts'],
    }),
    'prepare.ts': `import {existsSync,readFileSync,writeFileSync,statSync} from 'node:fs';
for (const modules of ['node_modules', 'node_modules/lib/node_modules']) {
  if (existsSync(modules + '/.vitest-cache')) throw Error(modules);
}
if (!existsSync('draft/package.json') || existsSync('draft/node_modules')) throw Error('draft');
if ((statSync('node_modules').mode & 0o777) !== 0o711) throw Error('mode');
for (const path of ['node_modules/pkg/value', 'node_modules/lib/node_modules/dep']) {
  if (readFileSync(path, 'utf8') !== 'original') throw Error(path);
  writeFileSync(path, 'prepared');
}`,
    'value.test.ts': `import {test,expect} from 'bun:test';
import {readFileSync,writeFileSync} from 'node:fs';
import {value} from './src';
test('value', () => {
  for (const path of ['node_modules/pkg/value', 'node_modules/lib/node_modules/dep']) {
    expect(readFileSync(path, 'utf8')).toBe('prepared');
    writeFileSync(path, 'tested');
  }
  expect(readFileSync('untracked', 'utf8')).toBe('new');
  expect(value).toBe(2);
});`,
    'plan.json': JSON.stringify({
      test: ['value.test.ts'],
      module: 'src.ts',
      faults: [
        { from: '2', to: '3' },
        { from: '2', to: '4' },
      ],
    }),
  };
  await fixture(files, async ({ repo }) => {
    const modules = join(repo, 'node_modules');
    mkdirSync(join(modules, 'pkg'), { recursive: true });
    chmodSync(modules, 0o711);
    mkdirSync(join(repo, 'packages/lib/node_modules'));
    symlinkSync('../packages/lib', join(modules, 'lib'));
    const caches = [
      join(modules, '.vitest-cache'),
      join(modules, 'lib/node_modules/.vitest-cache'),
    ];
    for (const cache of caches) {
      mkdirSync(cache);
      writeFileSync(join(cache, 'entry'), 'cached');
    }
    for (let i = 0; i < 12; i++) {
      writeFileSync(join(modules, String(i)), 'file');
    }
    const paths = [join(modules, 'pkg/value'), join(modules, 'lib/node_modules/dep')];
    for (const path of paths) {
      writeFileSync(path, 'original');
    }
    writeFileSync(join(repo, 'src.ts'), 'export const value = 2;');
    writeFileSync(join(repo, 'untracked'), 'new');
    mkdirSync(join(repo, 'draft/node_modules'), { recursive: true });
    writeFileSync(join(repo, 'draft/package.json'), '{}');
    writeFileSync(join(repo, 'draft/node_modules/ignored'), 'ignored');
    const { results } = await checkFaults(repo, 'plan.json', undefined, 'review');
    expect(results).toMatchObject([
      { after: [{ failed: ['value'] }] },
      { after: [{ failed: ['value'] }] },
    ]);
    for (const cache of caches) {
      expect(await readFile(join(cache, 'entry'), 'utf8')).toBe('cached');
    }
    for (const path of paths) {
      expect(await readFile(path, 'utf8')).toBe('original');
    }
  });
});

test('依存直下のVitestキャッシュだけを除き、同名のユーザーデータと相対リンクを保つ', async () => {
  await fixture(
    {
      '.gitignore': 'node_modules/\n',
      '.vitest-cache/data': 'tracked',
      'package.json': '{}',
      'file/package.json': '{}',
      'link/package.json': '{}',
    },
    async ({ repo }) => {
      for (const dir of [
        'node_modules/.pnpm',
        'node_modules/.vitest-cache',
        'node_modules/pkg/.vitest-cache',
        'file/node_modules',
        'link/node_modules',
      ]) {
        mkdirSync(join(repo, dir), { recursive: true });
      }
      writeFileSync(join(repo, 'node_modules/pkg/.vitest-cache/data'), 'dependency');
      writeFileSync(join(repo, 'file/node_modules/.vitest-cache'), 'file');
      symlinkSync('../../.vitest-cache', join(repo, 'link/node_modules/.vitest-cache'));
      await bunTestCopies(repo)(async ({ root }) => {
        expect(existsSync(join(root, 'node_modules/.vitest-cache'))).toBe(false);
        expect(await readFile(join(root, 'node_modules/pkg/.vitest-cache/data'), 'utf8')).toBe(
          'dependency',
        );
        expect(await readFile(join(root, 'file/node_modules/.vitest-cache'), 'utf8')).toBe('file');
        writeFileSync(join(root, 'link/node_modules/.vitest-cache/data'), 'copy');
        expect(await readFile(join(root, '.vitest-cache/data'), 'utf8')).toBe('copy');
      });
      expect(await readFile(join(repo, '.vitest-cache/data'), 'utf8')).toBe('tracked');
    },
  );
});

test('mutationではキャッシュなしの依存を使って検出した故障と通過した変更を区別する', async () => {
  const source = 'export const value = 1;';
  await fixture(
    {
      '.gitignore': 'node_modules/\n.rein/records/\n',
      'package.json': '{}',
      '.rein/config.json': '{"runner":"bun","testGlobs":["*.test.ts"]}',
      'src.ts': source,
      'value.test.ts': `import {test,expect} from 'bun:test';
import {existsSync,readFileSync} from 'node:fs';
import {value} from './src';
test('value', () => {
  expect(existsSync('node_modules/.vitest-cache')).toBe(false);
  expect(value).toBe(Number(readFileSync('node_modules/expected', 'utf8')));
});`,
    },
    async ({ repo }) => {
      mkdirSync(join(repo, 'node_modules/.vitest-cache'), { recursive: true });
      writeFileSync(join(repo, 'node_modules/expected'), '1');
      const request = {
        root: repo,
        config: readConfig(repo),
        run: commandRunner('rein mutation'),
        tests: ['value.test.ts'],
        path: 'src.ts',
        source,
      };
      expect(await judgeInCopy({ ...request, mutated: 'export const value = 2;' })).toBe('killed');
      expect(await judgeInCopy({ ...request, mutated: 'export const value = 1 + 0;' })).toBe(
        'unchanged',
      );
    },
  );
});

test('写しで失敗または取消が起きたら一時ディレクトリを片付ける', async () => {
  await fixture({ 'package.json': '{}' }, async ({ repo }) => {
    const withCopy = bunTestCopies(repo);
    for (const cancel of [false, true]) {
      let temporary = '';
      const result = withCopy(async (copy) => {
        temporary = dirname(copy.root);
        if (cancel) {
          process.kill(process.pid, 'SIGTERM');
          return;
        }
        throw new Error('failed');
      });
      await expect(result).rejects.toThrow(cancel ? 'SIGTERM' : 'failed');
      expect(temporary).not.toBe('');
      expect(existsSync(temporary)).toBe(false);
    }
  });
});

test('reviewのテスト中に取り消すと次の故障へ進まず写しを片付ける', async () => {
  await fixture(
    {
      '.rein/config.json': '{"runner":"bun","testGlobs":["*.test.ts"]}',
      'src.ts': 'export const value = 1;',
      'plan.json': JSON.stringify({
        test: ['cancel.test.ts'],
        module: 'src.ts',
        faults: [
          { from: '1', to: '2' },
          { from: '1', to: '3' },
        ],
      }),
      'cancel.test.ts': `import {test} from 'bun:test';
import {appendFileSync} from 'node:fs';
test('cancel', () => {
  appendFileSync(process.env.RUN_LOG, 'x');
  process.kill(Number(process.env.REVIEW_PID), 'SIGTERM');
});`,
    },
    async (f) => {
      const log = join(f.signalsOutsideRepo, 'runs');
      const result = spawnSync(
        process.execPath,
        [
          '-e',
          `
      import {checkFaults} from './src/faults.ts';
      process.env.REVIEW_PID = String(process.pid);
      await checkFaults(process.argv[1], 'plan.json', undefined, 'review');
    `,
          f.repo,
        ],
        {
          cwd: join(import.meta.dir, '..'),
          env: { ...process.env, TMPDIR: f.runnerTmpdirOutsideRepo, RUN_LOG: log },
          encoding: 'utf8',
        },
      );
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain('検査失敗または取消: SIGTERM');
      expect(await readFile(log, 'utf8')).toBe('x');
      expect(readdirSync(f.runnerTmpdirOutsideRepo)).toEqual([]);
    },
  );
});

for (const dir of ['src', 'node_modules']) {
  test.skipIf(
    (dir === 'node_modules' && process.platform !== 'darwin') || process.getuid?.() === 0,
  )(`${dir}の並行コピーの一部が失敗しても全コピーが終わってから写しを消す`, async () => {
    await fixture({ 'package.json': '{}', '.gitignore': 'node_modules/' }, async (f) => {
      const directory = join(f.repo, dir);
      mkdirSync(directory);
      writeFileSync(join(directory, '000'), 'denied', { mode: 0 });
      for (let i = 0; i < 100; i++) {
        mkdirSync(join(directory, 'pkg' + i));
        writeFileSync(join(directory, 'pkg' + i, 'index.js'), 'ok');
      }
      const result = spawnSync(
        process.execPath,
        [
          '-e',
          `
      import {bunTestCopies} from './src/mutation-copy.ts';
      await bunTestCopies(process.argv[1])(async () => {}).catch(error => {
        console.error(error.message);
        process.exitCode = 1;
      });
    `,
          f.repo,
        ],
        {
          cwd: join(import.meta.dir, '..'),
          env: { ...process.env, TMPDIR: f.runnerTmpdirOutsideRepo },
          encoding: 'utf8',
        },
      );
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain('EACCES');
      expect(readdirSync(f.runnerTmpdirOutsideRepo)).toEqual([]);
    });
  });
}

for (const sync of [true, false]) {
  test.skipIf(!sync && process.platform !== 'darwin')(
    `${sync ? '同期' : '並行'}コピー中の取消では本体を開始せず写しを消して非ゼロで終わる`,
    async () => {
      await fixture({ 'package.json': '{}', '.gitignore': 'node_modules/' }, async (f) => {
        const modules = join(f.repo, 'node_modules');
        mkdirSync(modules);
        if (sync) {
          mkdirSync(join(modules, '.bun'));
        }
        for (let i = 0; i < 512; i++) {
          writeFileSync(join(modules, String(i)), 'file');
        }
        const child = Bun.spawn(
          [
            process.execPath,
            '-e',
            `
          import { bunTestCopies } from './src/mutation-copy.ts';
          await bunTestCopies(process.argv[1])(async () => console.log('started'));
        `,
            f.repo,
          ],
          {
            cwd: join(import.meta.dir, '..'),
            env: { ...process.env, TMPDIR: f.runnerTmpdirOutsideRepo },
            stdout: 'pipe',
            stderr: 'pipe',
            timeout: 15000,
          },
        );
        const copied = new Bun.Glob('rein-mutation-*/repo/node_modules/*');
        while (child.exitCode === null && child.signalCode === null) {
          if (copied.scanSync(f.runnerTmpdirOutsideRepo).next().done !== true) {
            child.kill('SIGTERM');
            break;
          }
          await Bun.sleep(1);
        }
        const code = await child.exited;
        const stderr = await new Response(child.stderr).text();
        expect(code, stderr).toBe(1);
        expect(stderr).toContain('検査失敗または取消: SIGTERM');
        expect(await new Response(child.stdout).text()).toBe('');
        expect(readdirSync(f.runnerTmpdirOutsideRepo)).toEqual([]);
      });
    },
  );
}
