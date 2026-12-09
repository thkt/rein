import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { appendFile, chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  config,
  files,
  fixture,
  header,
  installed,
  installedFixture,
  run,
} from './support/rein-batch.ts';
import type { Fixture } from './support/rein-batch.ts';
import { commitFixture } from './support/runner-affected.ts';
import { expectSuccess } from './support/command-exit.ts';
import { useGeneratedSkill } from './support/rein-skill.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();
useGeneratedSkill();

const base = {
  'package.json': files['package.json'],
  '.rein.json': JSON.stringify({
    ...config,
    testGlobs: ['test/*.test.ts', 'test/*.test.tsx'],
  }),
  'scripts/collect.ts':
    "import { readdirSync } from 'node:fs'; console.log(JSON.stringify(readdirSync('test').filter(p => /\\.test\\.tsx?$/.test(p)).map(p => 'test/' + p)));\n",
  '.gitignore': 'node_modules/\nbuild/\n*.log\n',
  'notes.md': 'notes\n',
  'src/other.ts': 'export const other = 1;\n',
  'test/other.test.ts': `${header}import { other } from '../src/other.ts';
test('other', () => { console.log('RAN_OTHER'); expect(other).toBeGreaterThan(0); });\n`,
};

function affected(f: Fixture) {
  return run(f, ['run', 'check:affected'], {}, 30000);
}

function readerTest(name: string, body: string) {
  return `${header}${body}
test('${name}', async () => { console.log('RAN_${name.toUpperCase()}'); expect(await read()).toContain('${name}'); });\n`;
}

const readerBodies = {
  named:
    "import { readFileSync } from 'node:fs';\nconst read = () => readFileSync('data/named.txt', 'utf8');",
  namespace:
    "import * as fs from 'node:fs';\nconst read = () => fs.readFileSync('data/namespace.txt', 'utf8');",
  default:
    "import fs from 'node:fs';\nconst read = () => fs.readFileSync('data/default.txt', 'utf8');",
  promises:
    "import { readFile } from 'node:fs/promises';\nconst read = () => readFile('data/promises.txt', 'utf8');",
  required:
    "const { readFileSync } = require('node:fs');\nconst read = () => readFileSync('data/required.txt', 'utf8');",
  bunfile: "const read = () => Bun.file('data/bunfile.txt').text();",
  module: "import { readData } from '../src/reader.ts';\nconst read = () => readData('module');",
  child:
    "import { spawnSync } from 'node:child_process';\nconst read = () => spawnSync(process.execPath, ['src/child.ts'], { env: process.env, encoding: 'utf8' }).stdout;",
  library:
    "import { readText } from 'reader-lib';\nconst read = () => readText('data/library.txt');",
  restored:
    "import { mock } from 'bun:test';\nimport { readFileSync } from 'node:fs';\nconst read = () => { mock.restore(); return readFileSync('data/restored.txt', 'utf8'); };",
};

const readerNames = [...Object.keys(readerBodies), 'jsx'];
const readerFiles = {
  ...base,
  ...Object.fromEntries(
    Object.entries(readerBodies).map(([name, body]) => [
      `test/${name}.test.ts`,
      readerTest(name, body),
    ]),
  ),
  'test/jsx.test.tsx': `#!/usr/bin/env bun
/** @jsxRuntime classic */
/** @jsx h */
${readerTest('jsx', "import { readFileSync } from 'node:fs';\nfunction h(tag: string) { return tag; }\nconst element = <div />;\nconst read = () => element + readFileSync('data/jsx.txt', 'utf8');")}`,
  ...Object.fromEntries(readerNames.map((name) => [`data/${name}.txt`, `${name}\n`])),
  'src/reader.ts':
    "import { readFileSync } from 'node:fs';\nexport const readData = (name: string) => readFileSync(`data/${name}.txt`, 'utf8');\n",
  'src/child.ts':
    "import { readFileSync } from 'node:fs';\nprocess.stdout.write(readFileSync('data/child.txt', 'utf8'));\n",
};

async function addLibrary(f: Fixture) {
  const library = join(f.repo, 'node_modules/reader-lib');
  await mkdir(library, { recursive: true });
  await writeFile(
    join(library, 'package.json'),
    JSON.stringify({ name: 'reader-lib', type: 'module', main: 'index.js' }),
  );
  await writeFile(
    join(library, 'index.js'),
    "import { readFileSync } from 'fs';\nexport const readText = (path) => readFileSync(path, 'utf8');\n",
  );
  await writeFile(join(library, 'own.txt'), 'library\n');
}

async function recordEveryQuality(f: Fixture, selected: string) {
  await writeFile(join(f.repo, 'notes.md'), 'seed\n');
  const result = expectSuccess(affected(f));
  expect(result.output).toContain(selected);
  await writeFile(join(f.repo, 'notes.md'), 'notes\n');
}

function expectOnly(result: ReturnType<typeof run>, ran: string[], notRan: string[]) {
  expect(result.code, result.output).toBe(0);
  expect(result.output).not.toContain('quality全件の理由:');
  for (const marker of ran) {
    expect(result.output).toContain(marker);
  }
  for (const marker of notRan) {
    expect(result.output).not.toContain(marker);
  }
  expect(result.output).toContain(`quality選択: ${ran.length}件`);
}

test('node:fs、node:fs/promises、require、Bun.file、importしたモジュール、子のBun、node_modulesのライブラリ、JSXのテストのどれで読んだファイルを変えても、読んだテストだけを選ぶ', async () => {
  await fixture(readerFiles, async (f) => {
    await addLibrary(f);
    installed(f);
    await recordEveryQuality(f, `quality選択: ${readerNames.length + 1}件`);

    for (const name of readerNames) {
      await appendFile(join(f.repo, `data/${name}.txt`), 'changed\n');
      const result = affected(f);
      expectOnly(result, [`RAN_${name.toUpperCase()}`], ['RAN_OTHER']);
      commitFixture(f.repo, `${name}の変更`);
    }
  });
}, 120000);

test('node_modulesの下、Gitのルートの外、Gitが無視するファイルの読み込みは記録に入らず、その変更でテストを選ばない', async () => {
  await fixture(
    {
      ...base,
      'data/kept.txt': 'kept\n',
      'test/excluded.test.ts': `${header}import { readFileSync } from 'node:fs';
import { join } from 'node:path';
test('excluded', () => {
  console.log('RAN_EXCLUDED');
  for (const path of ['node_modules/reader-lib/own.txt', join('..', 'outside.txt'), 'build/ignored.txt', 'data/kept.txt']) {
    expect(readFileSync(path, 'utf8')).not.toBe('');
  }
});\n`,
    },
    async (f) => {
      await addLibrary(f);
      await writeFile(join(f.repo, '..', 'outside.txt'), 'outside\n');
      await mkdir(join(f.repo, 'build'));
      await writeFile(join(f.repo, 'build/ignored.txt'), 'ignored\n');
      installed(f);
      await recordEveryQuality(f, 'quality選択: 2件');

      await appendFile(join(f.repo, 'node_modules/reader-lib/own.txt'), 'changed\n');
      await appendFile(join(f.repo, '..', 'outside.txt'), 'changed\n');
      await appendFile(join(f.repo, 'build/ignored.txt'), 'changed\n');
      await writeFile(join(f.repo, 'src/other.ts'), 'export const other = 2;\n');
      const unrecorded = affected(f);
      expectOnly(unrecorded, ['RAN_OTHER'], ['RAN_EXCLUDED']);
      expect(unrecorded.output).not.toContain('依存記録が古いため');

      await appendFile(join(f.repo, 'data/kept.txt'), 'changed\n');
      expectOnly(affected(f), ['RAN_EXCLUDED', 'RAN_OTHER'], []);
    },
  );
}, 60000);

const listingFiles = {
  ...base,
  'data/dir/a.txt': 'a\n',
  'data/tree/sub/a.txt': 'a\n',
  'data/checked/a.txt': 'a\n',
  'test/listing.test.ts': `${header}import { readdirSync } from 'node:fs';
test('listing', () => { console.log('RAN_LISTING'); expect(readdirSync('data/dir').length).toBeGreaterThan(0); });\n`,
  'test/tree.test.ts': `${header}import { readdirSync } from 'node:fs';
test('tree', () => { console.log('RAN_TREE'); expect(readdirSync('data/tree', { recursive: true }).length).toBeGreaterThan(0); });\n`,
  'test/checked.test.ts': `${header}import { existsSync } from 'node:fs';
test('checked', () => { console.log('RAN_CHECKED'); expect(existsSync('data/checked')).toBe(true); });\n`,
  'test/flag.test.ts': `${header}import { existsSync } from 'node:fs';
test('flag', () => { console.log('RAN_FLAG'); expect(typeof existsSync('data/flag.txt')).toBe('boolean'); });\n`,
};
const listingMarkers = ['RAN_LISTING', 'RAN_TREE', 'RAN_CHECKED', 'RAN_FLAG', 'RAN_OTHER'];

function expectFullRunFor(result: ReturnType<typeof run>, path: string) {
  expect(result.code, result.output).toBe(0);
  expect(result.stdout.split('\n')).toContain(`quality全件の理由: 未追跡: ${path}`);
}

test('一覧したディレクトリに、どのテストも読まないファイルを足すと全件にし、Gitが無視するファイルを足しても一覧したテストを選ばない。有無を確かめた無いファイルを足すと、確かめたテストを選ぶ', async () => {
  await installedFixture(listingFiles, async (f) => {
    await recordEveryQuality(f, 'quality選択: 5件');

    await writeFile(join(f.repo, 'data/dir/b.txt'), 'b\n');
    expectFullRunFor(affected(f), 'data/dir/b.txt');
    commitFixture(f.repo, '一覧するディレクトリにファイルを足す');

    await writeFile(join(f.repo, 'data/dir/skipped.log'), 'log\n');
    await writeFile(join(f.repo, 'src/other.ts'), 'export const other = 2;\n');
    const ignored = affected(f);
    expectOnly(
      ignored,
      ['RAN_OTHER'],
      listingMarkers.filter((marker) => marker !== 'RAN_OTHER'),
    );
    expect(ignored.output).not.toContain('依存記録が古いため');
    commitFixture(f.repo, 'ソースを変える');

    await writeFile(join(f.repo, 'data/flag.txt'), 'flag\n');
    expectOnly(
      affected(f),
      ['RAN_FLAG'],
      listingMarkers.filter((marker) => marker !== 'RAN_FLAG'),
    );
  });
}, 90000);

test('有無だけを確かめたディレクトリに、どのテストも読まないファイルを足すと全件にする', async () => {
  await installedFixture(listingFiles, async (f) => {
    await recordEveryQuality(f, 'quality選択: 5件');

    await writeFile(join(f.repo, 'data/checked/b.txt'), 'b\n');
    expectFullRunFor(affected(f), 'data/checked/b.txt');
  });
}, 60000);

for (const { label, path, marker } of [
  { label: '直下', path: 'data/dir/c.txt', marker: 'RAN_LISTING' },
  { label: 'recursiveの一覧の下の階層', path: 'data/tree/sub/deeper/c.txt', marker: 'RAN_TREE' },
]) {
  test(`記録の後に、一覧したディレクトリの${label}へファイルを足す変更を比較元へ取り込むと、ほかのソースを変えた実行は一覧したテストを選ぶ`, async () => {
    await installedFixture(listingFiles, async (f) => {
      await recordEveryQuality(f, 'quality選択: 5件');

      await mkdir(join(f.repo, path, '..'), { recursive: true });
      await writeFile(join(f.repo, path), 'c\n');
      commitFixture(f.repo, '一覧するディレクトリにファイルを取り込む');
      await writeFile(join(f.repo, 'src/other.ts'), 'export const other = 2;\n');
      const result = affected(f);
      expectOnly(
        result,
        [marker, 'RAN_OTHER'],
        listingMarkers.filter((other) => other !== marker && other !== 'RAN_OTHER'),
      );
      expect(result.output).toContain('依存記録が古いため、1件のqualityを記録なしとして選びます');
    });
  }, 60000);
}

test('テストが親のディレクトリを一覧した後に、差分にあったファイルを実行の途中で消すと、そのテストの記録を保存しない', async () => {
  await installedFixture(
    {
      ...base,
      'data/gone/keep.txt': 'keep\n',
      'data/gone/removed.txt': 'removed\n',
      'test/gone.test.ts': `${header}import { readdirSync, rmSync } from 'node:fs';
test('gone', () => {
  console.log('RAN_GONE');
  expect(readdirSync('data/gone')).toContain('keep.txt');
  rmSync('data/gone/removed.txt', { force: true });
});\n`,
    },
    async (f) => {
      await writeFile(join(f.repo, 'data/gone/removed.txt'), 'changed\n');
      const seeded = expectSuccess(affected(f));
      expect(seeded.output).toContain('quality選択: 2件');
      commitFixture(f.repo, '消したファイルを取り込む');

      await writeFile(join(f.repo, 'src/other.ts'), 'export const other = 2;\n');
      expectOnly(affected(f), ['RAN_GONE', 'RAN_OTHER'], []);
    },
  );
}, 60000);

for (const { label, tracked } of [
  { label: 'Gitが追跡する', tracked: true },
  { label: 'Gitが追跡しない', tracked: false },
]) {
  test(`--repoがGitのルートより下にあるとき、テストが読んだ--repoの外の${label}ファイルを実行の途中で書き換えると、そのテストの記録を保存しない`, async () => {
    await fixture(
      {
        'package.json': '{"private":true}\n',
        ...(tracked ? { 'shared/data.txt': 'shared\n' } : {}),
        ...Object.fromEntries(
          Object.entries({
            ...base,
            'test/shared.test.ts': `${header}import { readFileSync, writeFileSync } from 'node:fs';
test('shared', () => {
  console.log('RAN_SHARED');
  expect(readFileSync('../shared/data.txt', 'utf8')).not.toBe('');
  writeFileSync('../shared/data.txt', 'rewritten\\n');
});\n`,
          }).map(([path, body]) => [`workspace/${path}`, body]),
        ),
      },
      async (top) => {
        const f = { ...top, repo: join(top.repo, 'workspace') };
        installed(f);
        if (!tracked) {
          await mkdir(join(top.repo, 'shared'));
          await writeFile(join(top.repo, 'shared/data.txt'), 'shared\n');
        }
        await recordEveryQuality(f, 'quality選択: 2件');
        expect(await readFile(join(top.repo, 'shared/data.txt'), 'utf8')).toBe('rewritten\n');
        if (tracked) {
          commitFixture(top.repo, '書き換えた中身を取り込む');
        }

        await writeFile(join(f.repo, 'src/other.ts'), 'export const other = 2;\n');
        expectOnly(affected(f), ['RAN_SHARED', 'RAN_OTHER'], []);
      },
    );
  }, 60000);
}

test('テストがrepoの中のFIFOの有無をexistsSyncで確かめても、check:affectedは止まらずに終了0で終わる', async () => {
  await installedFixture(
    {
      ...base,
      'test/pipe.test.ts': `${header}import { existsSync } from 'node:fs';
test('pipe', () => { console.log('RAN_PIPE'); expect(existsSync('data/pipe')).toBe(true); });\n`,
    },
    async (f) => {
      await mkdir(join(f.repo, 'data'));
      const made = spawnSync('mkfifo', [join(f.repo, 'data/pipe')]);
      expect(made.status).toBe(0);
      await recordEveryQuality(f, 'quality選択: 2件');

      await writeFile(join(f.repo, 'src/other.ts'), 'export const other = 2;\n');
      expectOnly(affected(f), ['RAN_OTHER'], ['RAN_PIPE']);
    },
  );
}, 60000);

test('テストが読んだファイルを記録の保存より前に読めなくしても、check:affectedは終了0で終わり、次の実行はそのテストを選ぶ', async () => {
  await installedFixture(
    {
      ...base,
      'data/locked.txt': 'locked\n',
      'test/locked.test.ts': `${header}import { chmodSync, readFileSync } from 'node:fs';
import { afterAll } from 'bun:test';
afterAll(() => chmodSync('data/locked.txt', 0o000));
test('locked', () => { console.log('RAN_LOCKED'); expect(readFileSync('data/locked.txt', 'utf8')).toBe('locked\\n'); });\n`,
    },
    async (f) => {
      const locked = join(f.repo, 'data/locked.txt');
      try {
        await recordEveryQuality(f, 'quality選択: 2件');
        await chmod(locked, 0o644);

        await writeFile(join(f.repo, 'src/other.ts'), 'export const other = 2;\n');
        expectOnly(affected(f), ['RAN_LOCKED', 'RAN_OTHER'], []);
      } finally {
        await chmod(locked, 0o644);
      }
    },
  );
}, 60000);

for (const { label, inDiff } of [
  { label: '差分に無かった', inDiff: false },
  { label: '差分にあった', inDiff: true },
]) {
  test(`テストが読んだ後に${label}ファイルを実行の途中で書き換えると、終了0で終わり、書き換えた中身で比較元へ取り込んだ後の実行はそのテストを選ぶ`, async () => {
    await installedFixture(
      {
        ...base,
        'data/rewritten.txt': 'original\n',
        'test/rewrite.test.ts': `${header}import { readFileSync, writeFileSync } from 'node:fs';
test('rewrite', () => {
  console.log('RAN_REWRITE');
  expect(readFileSync('data/rewritten.txt', 'utf8')).not.toBe('');
  writeFileSync('data/rewritten.txt', 'rewritten\\n');
});\n`,
      },
      async (f) => {
        if (inDiff) {
          await writeFile(join(f.repo, 'data/rewritten.txt'), 'changed\n');
        }
        await recordEveryQuality(f, 'quality選択: 2件');
        expect(await readFile(join(f.repo, 'data/rewritten.txt'), 'utf8')).toBe('rewritten\n');
        commitFixture(f.repo, '書き換えた中身を取り込む');

        await writeFile(join(f.repo, 'src/other.ts'), 'export const other = 2;\n');
        expectOnly(affected(f), ['RAN_REWRITE', 'RAN_OTHER'], []);
      },
    );
  }, 60000);
}
