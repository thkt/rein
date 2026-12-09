import { expect, test } from 'bun:test';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fixture, run, setup, snapshot } from './support/rein-batch.ts';
import type { Fixture } from './support/rein-batch.ts';
import { useGeneratedSkill } from './support/rein-skill.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();
useGeneratedSkill();

const repoModules = resolve(import.meta.dir, '../node_modules');
const realTools = { tsc: 'typescript/bin/tsc', oxlint: 'oxlint/bin/oxlint' };

const strict = { strict: true, skipLibCheck: true, noEmit: true };

const files = {
  'package.json': JSON.stringify({ private: true, type: 'module', packageManager: 'bun@1.4.5' }),
  '.rein.json': JSON.stringify({ runner: 'bun', testGlobs: ['tests/**/*.test.*'] }),
  'src/a.ts': 'export const a = 1;\n',
  'tests/unit/a.test.ts': 'export const unit: number = 1;\n',
  'tests/e2e/b.test.ts': 'export const typo: string = 1;\n',
  'tsconfig.json': JSON.stringify({
    compilerOptions: strict,
    include: ['src', 'tests'],
    exclude: ['tests/e2e'],
  }),
  'tsconfig.solution.json': JSON.stringify({
    files: [],
    references: [{ path: './tsconfig.app.json' }, { path: './tests' }],
  }),
  'tsconfig.app.json': JSON.stringify({
    compilerOptions: { ...strict, composite: true, noEmit: undefined, outDir: 'out/app' },
    include: ['src'],
  }),
  'tests/tsconfig.json': JSON.stringify({
    compilerOptions: { ...strict, composite: true, noEmit: undefined, outDir: '../out/tests' },
    include: ['**/*'],
  }),
};

async function binDirectory(f: Fixture) {
  const bin = join(f.repo, 'node_modules/.bin');
  await mkdir(bin, { recursive: true });
  return bin;
}

async function linkTools(f: Fixture, ...names: (keyof typeof realTools)[]) {
  const bin = await binDirectory(f);
  for (const name of names) {
    await symlink(join(repoModules, realTools[name]), join(bin, name));
  }
}

async function fakeTool(f: Fixture, name: string, body: string) {
  const path = join(await binDirectory(f), name);
  await writeFile(
    path,
    `#!${process.execPath}\nimport { readFileSync } from 'node:fs';\nconst args = process.argv.slice(2);\nconst path = args.at(-1);\nconst body = readFileSync(path, 'utf8');\n${body}`,
  );
  await chmod(path, 0o755);
}

const fakeEslint = `if (args[0] === '--print-config') {
  const rules = body.includes('NO_RULES')
    ? {}
    : body.includes('OFF_RULES')
      ? { 'no-debugger': 'off', 'no-console': 0, eqeqeq: ['off', 'always'] }
      : { 'no-debugger': [2], 'no-console': 'off' };
  console.log(JSON.stringify({ rules }, null, 2));
  process.exit(0);
}
if (body.includes('CRASH')) {
  console.error('Oops! Something went wrong! :(');
  process.exit(2);
}
if (body.includes('IGNORED')) {
  console.log('\\n' + path + '\\n  0:0  warning  File ignored because of a matching ignore pattern. Use "--no-ignore" to disable file ignore settings or use "--no-warn-ignored" to suppress this warning\\n');
  process.exit(0);
}
if (body.includes('VIOLATION')) {
  console.log(path + '\\n  1:1  error  Unexpected debugger statement  no-debugger\\n');
  process.exit(1);
}
`;

const fakeBiome = `if (args[0] !== 'lint') {
  process.exit(3);
}
if (body.includes('CRASH')) {
  console.error('Biome encountered an unexpected error');
  process.exit(2);
}
if (body.includes('IGNORED')) {
  console.log('Checked 0 files in 1ms. No fixes applied.');
  console.error('internalError/io ━━━\\n\\n  × No files were processed in the specified paths.\\n\\n  i These paths were provided but ignored:\\n\\n  - ' + path + '\\n');
  process.exit(1);
}
if (body.includes('VIOLATION')) {
  console.log(path + ' lint/suspicious/noDebugger ━━━\\n\\n  × This is an unexpected use of the debugger statement.\\n');
  process.exit(1);
}
`;

function testTargets(f: Fixture, args: string[], env: NodeJS.ProcessEnv = {}) {
  return run(f, [setup, 'test-targets', '--repo', f.repo, ...args], env, 60000);
}

function report(f: Fixture, args: string[], env: NodeJS.ProcessEnv = {}) {
  const result = testTargets(f, args, env);
  expect(result.code, result.output).toBe(0);
  const parsed: unknown = JSON.parse(result.stdout);
  return parsed;
}

const bunFirst = { PATH: [dirname(process.execPath), process.env.PATH].join(delimiter) };

test('tsconfigのexcludeが外したテストのファイルを、型検査の対象の外として示す', async () => {
  await fixture(files, async (f) => {
    await linkTools(f, 'tsc');
    expect(report(f, ['--tsconfig', 'tsconfig.json'])).toMatchObject({
      typecheck: { checker: 'tsc', tsconfigs: ['tsconfig.json'], outside: ['tests/e2e/b.test.ts'] },
    });
  });
});

test('filesを空にしてreferencesだけを持つtsconfigは、参照先のtsconfigとディレクトリの下のtsconfig.jsonをたどって調べる', async () => {
  await fixture(files, async (f) => {
    await linkTools(f, 'tsc');
    expect(report(f, ['--tsconfig', 'tsconfig.solution.json'])).toMatchObject({
      typecheck: {
        checker: 'tsc',
        tsconfigs: ['tsconfig.solution.json', 'tsconfig.app.json', 'tests/tsconfig.json'],
        outside: [],
      },
    });
  });
});

const directoryProject = {
  'cfg/tsconfig.json': JSON.stringify({ files: [], references: [{ path: './sub' }] }),
  'cfg/sub/tsconfig.json': JSON.stringify({
    compilerOptions: {
      ...strict,
      composite: true,
      noEmit: undefined,
      outDir: '../../out/sub',
      rootDir: '../..',
    },
    include: ['../../tests/unit'],
  }),
};

test('ディレクトリを渡したtsconfigは、その下のtsconfig.jsonとして調べ、referencesをそのディレクトリから解決する', async () => {
  await fixture({ ...files, ...directoryProject }, async (f) => {
    await linkTools(f, 'tsc');
    expect(report(f, ['--tsconfig', 'cfg', '--tsconfig', 'cfg/tsconfig.json'])).toMatchObject({
      typecheck: {
        checker: 'tsc',
        tsconfigs: ['cfg/tsconfig.json', 'cfg/sub/tsconfig.json'],
        outside: ['tests/e2e/b.test.ts'],
      },
    });
    expect(report(f, ['--tsconfig', '.'])).toMatchObject({
      typecheck: { checker: 'tsc', tsconfigs: ['tsconfig.json'], outside: ['tests/e2e/b.test.ts'] },
    });
  });
});

test('bun checkでも、ディレクトリを渡したtsconfigはその下のtsconfig.jsonとして示す', async () => {
  await fixture(files, async (f) => {
    expect(report(f, ['--tsconfig', '.'], bunFirst)).toMatchObject({
      typecheck: {
        checker: 'bun check',
        tsconfigs: ['tsconfig.json'],
        outside: ['tests/e2e/b.test.ts'],
      },
    });
  });
});

test('tscがなくrunnerがbunのrepoは、bun checkの一覧で型検査の対象を調べ、referencesの参照先のテストを対象の中とする', async () => {
  await fixture(files, async (f) => {
    expect(report(f, ['--tsconfig', 'tsconfig.json'], bunFirst)).toMatchObject({
      typecheck: {
        checker: 'bun check',
        tsconfigs: ['tsconfig.json'],
        outside: ['tests/e2e/b.test.ts'],
      },
    });
    expect(report(f, ['--tsconfig', 'tsconfig.solution.json'], bunFirst)).toMatchObject({
      typecheck: { checker: 'bun check', tsconfigs: ['tsconfig.solution.json'], outside: [] },
    });
  });
});

test('tscがなくrunnerがbunでないrepoは、型検査の対象を確かめられない理由を示して終了0になる', async () => {
  await fixture(
    {
      ...files,
      '.rein.json': JSON.stringify({
        runner: 'vitest',
        collect: [process.execPath, 'scripts/collect.ts'],
        testGlobs: ['tests/**/*.test.*'],
      }),
      'scripts/collect.ts':
        "console.log(JSON.stringify(['tests/e2e/b.test.ts', 'tests/unit/a.test.ts']));\n",
    },
    async (f) => {
      expect(report(f, ['--tsconfig', 'tsconfig.json'])).toMatchObject({
        typecheck: {
          unchecked:
            'node_modules/.bin/tscがなく、runnerがbunでないため、型検査の対象は確かめられません',
        },
      });
    },
  );
});

test('tsconfigとlintを指定しないと、どちらも確かめられない理由を示して終了0になる', async () => {
  await fixture(files, async (f) => {
    await linkTools(f, 'tsc', 'oxlint');
    expect(report(f, [])).toEqual({
      typecheck: { unchecked: '型検査のtsconfigが指定されていません' },
      lint: { unchecked: 'lintのコマンドが指定されていません' },
    });
  });
});

test('oxlintのignorePatternsに当たるテストのファイルだけを、lintの対象の外として示す', async () => {
  await fixture(
    { ...files, '.oxlintrc.json': JSON.stringify({ ignorePatterns: ['tests/e2e/**'] }) },
    async (f) => {
      await linkTools(f, 'oxlint');
      expect(
        report(f, ['--linter', 'oxlint', '--lint-path', 'src', '--lint-path', 'tests']),
      ).toMatchObject({ lint: { linter: 'oxlint', outside: ['tests/e2e/b.test.ts'] } });
    },
  );
});

test('lintのコマンドが検査するパスの外にあるテストのファイルは、lintを走らせずに対象の外とする', async () => {
  await fixture({ ...files, 'srcx/c.test.ts': 'export const c = 1;\n' }, async (f) => {
    await fakeTool(f, 'oxlint', 'process.exit(9);\n');
    const config = { runner: 'bun', testGlobs: ['tests/**/*.test.*', 'srcx/*.test.ts'] };
    await writeFile(join(f.repo, '.rein.json'), JSON.stringify(config));
    expect(report(f, ['--linter', 'oxlint', '--lint-path', 'src'])).toMatchObject({
      lint: {
        linter: 'oxlint',
        outside: ['srcx/c.test.ts', 'tests/e2e/b.test.ts', 'tests/unit/a.test.ts'],
      },
    });
  });
});

test('oxlintが終了2でも、無視の案内を標準出力に出したファイルは対象外になる', async () => {
  await fixture(files, async (f) => {
    const options = ['--linter', 'oxlint', '--lint-path', 'tests'];
    await fakeTool(f, 'oxlint', "console.log('No files found to lint'); process.exit(2);");
    expect(report(f, options)).toMatchObject({
      lint: { outside: ['tests/e2e/b.test.ts', 'tests/unit/a.test.ts'] },
    });
    await fakeTool(f, 'oxlint', "console.error('No files found to lint'); process.exit(2);");
    const result = testTargets(f, options);
    expect(result.code, result.output).toBe(1);
    expect(result.stderr).toContain('が終了2で終わりました');
  });
});

for (const { linter, body } of [
  { linter: 'eslint', body: fakeEslint },
  { linter: 'biome', body: fakeBiome },
]) {
  test(`${linter}が無視したと表示したテストのファイルだけを、lintの対象の外として示し、違反の終了1は対象の中とする`, async () => {
    await fixture(
      {
        ...files,
        'tests/unit/a.test.ts': 'export const a = 1; // VIOLATION\n',
        'tests/e2e/b.test.ts': 'export const b = 1; // IGNORED\n',
        'tests/unit/c.test.ts': 'export const c = 1;\n',
      },
      async (f) => {
        await fakeTool(f, linter, body);
        expect(report(f, ['--linter', linter, '--lint-path', '.'])).toMatchObject({
          lint: { linter, outside: ['tests/e2e/b.test.ts'] },
        });
      },
    );
  });
}

test('ESLintが無視しなかったファイルでも、有効な規則が1つも無い設定のものはlintの対象の外とする', async () => {
  await fixture(
    {
      ...files,
      'tests/unit/a.test.js': 'export const a = 1;\n',
      'tests/unit/b.test.js': 'export const b = 1; // NO_RULES\n',
      'tests/unit/c.test.js': 'export const c = 1; // OFF_RULES\n',
    },
    async (f) => {
      await fakeTool(f, 'eslint', fakeEslint);
      expect(report(f, ['--linter', 'eslint', '--lint-path', 'tests'])).toMatchObject({
        lint: { linter: 'eslint', outside: ['tests/unit/b.test.js', 'tests/unit/c.test.js'] },
      });
    },
  );
});

for (const { linter, body, crash } of [
  { linter: 'eslint', body: fakeEslint, crash: 'Oops! Something went wrong! :(' },
  { linter: 'biome', body: fakeBiome, crash: 'Biome encountered an unexpected error' },
]) {
  test(`${linter}が0と1のほかの終了コードで終わると、lintの出力を表示して終了1になる`, async () => {
    await fixture(
      { ...files, 'tests/unit/a.test.ts': 'export const a = 1; // CRASH\n' },
      async (f) => {
        await fakeTool(f, linter, body);
        const result = testTargets(f, ['--linter', linter, '--lint-path', 'tests']);
        expect(result.code, result.output).toBe(1);
        expect(result.stderr).toContain(crash);
        expect(result.stderr).toContain('が終了2で終わりました');
        expect(result.stdout).toBe('');
      },
    );
  });
}

test('確かめられないlintの名前を渡すと、その名前と確かめられるlintの名前を示す', async () => {
  await fixture(files, async (f) => {
    expect(report(f, ['--linter', 'standard', '--lint-path', '.'])).toMatchObject({
      lint: {
        unchecked: 'standardの対象は確かめられません。確かめられるのはoxlint・ESLint・Biomeです',
      },
    });
  });
});

test('lintの実行ファイルがrepoからGitのルートまでに無ければ、lintの対象を確かめられない理由を示す', async () => {
  await fixture(files, async (f) => {
    expect(report(f, ['--linter', 'biome', '--lint-path', '.'])).toMatchObject({
      lint: {
        unchecked: 'node_modules/.bin/biomeが見つからないため、lintの対象は確かめられません',
      },
    });
  });
});

function nested(directory: string, inner: Record<string, string>) {
  return {
    'package.json': '{"private":true}\n',
    ...Object.fromEntries(
      Object.entries(inner).map(([path, body]) => [`${directory}/${path}`, body]),
    ),
  };
}

function inDirectory(f: Fixture, directory: string): Fixture {
  return { ...f, repo: join(f.repo, directory) };
}

test('repoがGitのルートの下にあり、tscとlintの実行ファイルがGitのルートにだけあれば、それを使って対象を確かめる', async () => {
  const inner = {
    ...files,
    '.oxlintrc.json': JSON.stringify({ ignorePatterns: ['tests/e2e/**'] }),
  };
  await fixture(nested('workspace', inner), async (f) => {
    await linkTools(f, 'tsc', 'oxlint');
    expect(
      report(inDirectory(f, 'workspace'), [
        '--tsconfig',
        'tsconfig.json',
        '--linter',
        'oxlint',
        '--lint-path',
        'src',
        '--lint-path',
        'tests',
      ]),
    ).toMatchObject({
      typecheck: { checker: 'tsc', tsconfigs: ['tsconfig.json'], outside: ['tests/e2e/b.test.ts'] },
      lint: { linter: 'oxlint', outside: ['tests/e2e/b.test.ts'] },
    });
  });
});

test('lintの実行ファイルがGitのルートの外にだけあれば、それを使わずにlintの対象を確かめられない理由を示す', async () => {
  await fixture(files, async (f) => {
    await fakeTool({ ...f, repo: dirname(f.repo) }, 'biome', fakeBiome);
    expect(report(f, ['--linter', 'biome', '--lint-path', '.'])).toMatchObject({
      lint: {
        unchecked: 'node_modules/.bin/biomeが見つからないため、lintの対象は確かめられません',
      },
    });
  });
});

test('--linterを渡して--lint-pathを渡さないと、引数の誤りとして終了1になる', async () => {
  await fixture(files, async (f) => {
    const result = testTargets(f, ['--linter', 'oxlint']);
    expect(result.code, result.output).toBe(1);
    expect(result.stderr).toContain('--lint-path');
    expect(result.stdout).toBe('');
  });
});

test('tscとbun checkとlintで調べても、repoのファイルを変えない', async () => {
  await fixture(
    { ...files, '.oxlintrc.json': JSON.stringify({ ignorePatterns: ['tests/e2e/**'] }) },
    async (f) => {
      const lintArgs = ['--linter', 'oxlint', '--lint-path', '.'];
      const tsconfigs = ['--tsconfig', 'tsconfig.json', '--tsconfig', 'tsconfig.solution.json'];
      const before = await snapshot(f.repo);
      report(f, [...tsconfigs, ...lintArgs], bunFirst);
      await linkTools(f, 'tsc', 'oxlint');
      const withTools = await snapshot(f.repo);
      report(f, [...tsconfigs, ...lintArgs]);
      expect(await snapshot(f.repo)).toEqual(withTools);
      expect(withTools).toEqual(before);
    },
  );
});
