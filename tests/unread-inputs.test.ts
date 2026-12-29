import { expect, test } from 'bun:test';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import {
  config,
  files,
  fixture,
  installedFixture,
  runSetup,
  seededFixture,
  setup,
} from './support/rein-batch.ts';
import type { Fixture } from './support/rein-batch.ts';
import { commitFixture } from './support/runner-affected.ts';
import { vitestHeader, linkVitest } from './support/vitest.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

function unreadInputs(f: Fixture) {
  return runSetup(f, [setup, 'unread-inputs', '--repo', f.repo]);
}

function listed(stdout: string): unknown {
  return JSON.parse(stdout);
}

const bunFiles = {
  ...files,
  '.rein/config.json': JSON.stringify({
    ...config,
    ignoredChanges: ['docs/ignored/**'],
    dependencies: [{ inputs: ['data/mapped.json'], tests: ['test/b.test.ts'] }],
  }),
  'tsconfig.json': '{}\n',
  'bun.lock': '{}\n',
  'mutator.accepted.json': '{}\n',
  'data/mapped.json': '{}\n',
  'data/unread.json': '{}\n',
  'docs/ignored/note.md': 'note\n',
  'docs/guide.md': 'guide\n',
};

test('unread-inputsは、Bunの依存記録にあるファイル、テスト、設定に当たるファイルを除き、どのテストも読まないファイルを未追跡のものも含めて並べる', async () => {
  await seededFixture(bunFiles, async (f) => {
    await writeFile(join(f.repo, 'untracked.txt'), 'new\n');

    const result = expectSuccess(unreadInputs(f));

    expect(listed(result.stdout)).toEqual(['data/unread.json', 'docs/guide.md', 'untracked.txt']);
  });
});

test('unread-inputsは、Bunの依存記録が無いと、候補を並べずに終了1で終わり、先にcheck:affectedを成功させるよう示す', async () => {
  await installedFixture(bunFiles, async (f) => {
    const result = expectFailure(unreadInputs(f));

    expect(result.stderr).toContain(
      '依存記録がありません。先にcheck:affectedで全qualityを成功させてください',
    );
    expect(result.stdout).toBe('');
  });
});

test('Bunが読んだ__proto__も依存記録から復元して未読の一覧から外す', async () => {
  await seededFixture(
    {
      ...files,
      ['__proto__']: 'input',
      'test/b.test.ts':
        files['test/b.test.ts'] +
        "import { readFileSync } from 'node:fs'; readFileSync('__proto__');",
    },
    async (f) => {
      expect(listed(expectSuccess(unreadInputs(f)).stdout)).toEqual([]);
    },
  );
});

const vitestFiles = {
  '.gitignore': 'node_modules\n',
  'package.json': JSON.stringify({
    private: true,
    type: 'module',
    packageManager: 'npm@11.0.0',
    scripts: { check: 'vitest run' },
  }),
  '.rein/config.json': JSON.stringify({
    runner: 'vitest',
    base: 'main',
    collect: [process.execPath, 'scripts/collect.ts'],
    testGlobs: ['test/*.test.ts'],
    globalChanges: ['scripts/**'],
    mutation: false,
  }),
  'scripts/collect.ts':
    "import { readdirSync } from 'node:fs'; console.log(JSON.stringify(readdirSync('test').filter(p => p.endsWith('.test.ts')).map(p => 'test/' + p)));\n",
  'src/shared.ts': 'export const value = 1;\n',
  'src/orphan.ts': 'export const orphan = 1;\n',
  'test/imported.test.ts': `${vitestHeader}import { value } from '../src/shared.ts';\ntest('imported', () => expect(value).toBe(1));\n`,
};

async function applyVitest(f: Fixture) {
  await linkVitest(f.repo);
  const applied = runSetup(f, [
    setup,
    'apply',
    '--repo',
    f.repo,
    '--feedback-command',
    'npm run check:affected',
  ]);
  expect(applied.code, applied.output).toBe(0);
  commitFixture(f.repo, 'configured');
}

test('unread-inputsは、Vitestでは、関連するテストが無いファイルだけを並べ、テストがimportするファイルを並べない', async () => {
  await fixture(vitestFiles, async (f) => {
    await applyVitest(f);

    const result = expectSuccess(unreadInputs(f));

    expect(listed(result.stdout)).toEqual(['.gitignore', 'src/orphan.ts']);
  });
}, 120_000);

test.each([
  ['5.1.1', false],
  ['5.1.2', true],
])(
  'unread-inputsがVitest %sを受け付けるかは%s',
  async (version, accepted) => {
    await fixture(vitestFiles, async (f) => {
      await applyVitest(f);
      const vitest = join(f.repo, 'node_modules/vitest');
      await unlink(vitest);
      await mkdir(vitest, { recursive: true });
      await writeFile(
        join(vitest, 'package.json'),
        JSON.stringify({ version, bin: { vitest: './cli.mjs' } }),
      );
      await writeFile(join(vitest, 'cli.mjs'), "console.error('Vitestを起動');process.exit(1);\n");

      const { stderr } = expectFailure(unreadInputs(f));

      expect(stderr.includes('Vitest 5.1.2以上を導入してください（現在: 5.1.1）')).toBe(!accepted);
      expect(stderr.includes('Vitestを起動')).toBe(accepted);
    });
  },
  120_000,
);

test.each([
  ['結果のファイルを書かずに終了0で終わる', '', '.gitignoreが結果を書きませんでした'],
  [
    '結果にファイルの一覧を書かない',
    "import { writeFileSync } from 'node:fs'; writeFileSync(process.argv.find((arg) => arg.startsWith('--outputFile=')).slice('--outputFile='.length), '{}');\n",
    '.gitignoreの結果にファイルの一覧がありません',
  ],
  ['終了1で終わる', 'process.exit(1);\n', '.gitignoreが終了1で終わりました'],
])(
  'unread-inputsは、Vitestが%sと、候補を並べずに終了1で終わる',
  async (_case, cli, message) => {
    await fixture(vitestFiles, async (f) => {
      await applyVitest(f);
      await unlink(join(f.repo, 'node_modules/vitest'));
      await mkdir(join(f.repo, 'node_modules/vitest'), { recursive: true });
      await writeFile(
        join(f.repo, 'node_modules/vitest/package.json'),
        JSON.stringify({ version: '5.1.2', bin: { vitest: './cli.mjs' } }),
      );
      await writeFile(join(f.repo, 'node_modules/vitest/cli.mjs'), cli);

      const result = expectFailure(unreadInputs(f));

      expect(result.stderr).toContain(`vitest related ${message}`);
      expect(result.stdout).toBe('');
    });
  },
  120_000,
);
