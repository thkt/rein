import { checkoutFixture } from './support/runner-affected.ts';
import { expect, test } from 'bun:test';
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { run, setup, snapshot } from './support/rein-batch.ts';
import type { Fixture } from './support/rein-batch.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

const strict = { strict: true, skipLibCheck: true, noEmit: true };

const files = {
  'package.json': JSON.stringify({ private: true, type: 'module', packageManager: 'bun@1.5.0' }),
  '.rein/config.json': JSON.stringify({ runner: 'bun', testGlobs: ['tests/**/*.test.*'] }),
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

const bunTools = {
  tsc: `if [ "$1" = "--showConfig" ] && [ "$2" = "-p" ]; then
  exec cat "$3"
fi
exec bun check --no-script "$@"`,
  oxlint: 'exec bun lint --no-script "$@"',
};

async function installBunTools(f: Fixture, ...names: (keyof typeof bunTools)[]) {
  const bin = await binDirectory(f);
  for (const name of names) {
    const path = join(f.runnerTmpdirOutsideRepo, name);
    await writeFile(path, `#!/bin/sh\n${bunTools[name]}\n`, { mode: 0o755 });
    await symlink(path, join(bin, name));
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

test('tsconfigとlintの未指定を示し、tsconfigのexcludeとreferencesから型検査の対象を判定する', async () => {
  await checkoutFixture(files, async (f) => {
    await installBunTools(f, 'tsc');
    expect(report(f, [])).toEqual({
      typecheck: { unchecked: '型検査のtsconfigが指定されていません' },
      lint: { unchecked: 'lintのコマンドが指定されていません' },
    });

    expect(report(f, ['--tsconfig', 'tsconfig.json'])).toMatchObject({
      typecheck: { checker: 'tsc', tsconfigs: ['tsconfig.json'], outside: ['tests/e2e/b.test.ts'] },
    });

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
  await checkoutFixture({ ...files, ...directoryProject }, async (f) => {
    await installBunTools(f, 'tsc');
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
  await checkoutFixture(files, async (f) => {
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
  await checkoutFixture(files, async (f) => {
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
  await checkoutFixture(
    {
      ...files,
      '.rein/config.json': JSON.stringify({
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

test('bun lintでignorePatternsに当たるテストのファイルだけを、lintの対象の外として示す', async () => {
  await checkoutFixture(
    { ...files, '.oxlintrc.json': JSON.stringify({ ignorePatterns: ['tests/e2e/**'] }) },
    async (f) => {
      await installBunTools(f, 'oxlint');
      expect(
        report(f, ['--linter', 'oxlint', '--lint-path', 'src', '--lint-path', 'tests']),
      ).toMatchObject({ lint: { linter: 'oxlint', outside: ['tests/e2e/b.test.ts'] } });
    },
  );
});

test('lintのコマンドが検査するパスの外にあるテストのファイルは、lintを走らせずに対象の外とする', async () => {
  await checkoutFixture({ ...files, 'srcx/c.test.ts': 'export const c = 1;\n' }, async (f) => {
    await fakeTool(f, 'oxlint', 'process.exit(9);\n');
    const config = { runner: 'bun', testGlobs: ['tests/**/*.test.*', 'srcx/*.test.ts'] };
    await writeFile(join(f.repo, '.rein/config.json'), JSON.stringify(config));
    expect(report(f, ['--linter', 'oxlint', '--lint-path', 'src'])).toMatchObject({
      lint: {
        linter: 'oxlint',
        outside: ['srcx/c.test.ts', 'tests/e2e/b.test.ts', 'tests/unit/a.test.ts'],
      },
    });
  });
});

const oxlintArgs = ['--linter', 'oxlint', '--lint-path', 'tests'];

test('Oxlintが全件を検査した場合と全件除外した場合は一括実行だけで判定する', async () => {
  await checkoutFixture(files, async (f) => {
    const paths = ['tests/e2e/b.test.ts', 'tests/unit/a.test.ts'];
    for (const count of [2, 0]) {
      await fakeTool(
        f,
        'oxlint',
        `
        if (args[0] !== '--format=json' || args.length !== 4) process.exit(3);
        if (${count} === 0) console.log('No files found to lint. Please check your paths and ignore patterns.');
        console.log(JSON.stringify({ number_of_files: ${count}, diagnostics: [] }));
        process.exit(${count} === 0 ? 1 : 0);
      `,
      );
      expect(report(f, oxlintArgs)).toMatchObject({ lint: { outside: count === 0 ? paths : [] } });
    }
  });
});

test('Oxlintの検査件数と一覧から、違反ありと違反なしの両方を対象に残す', async () => {
  await checkoutFixture({ ...files, 'tests/unit/c.test.ts': 'debugger;\n' }, async (f) => {
    const log = join(f.runnerTmpdirOutsideRepo, 'calls');
    await fakeTool(
      f,
      'oxlint',
      `
      require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
      if (args[0] === '--format=json') {
        console.log(JSON.stringify({ number_of_files: 2, diagnostics: [{ filename: path }] }));
        process.exit(1);
      }
      if (args[0] !== '--debug=files') process.exit(3);
      console.log('tests/unit/c.test.ts');
      console.log('tests/unit/a.test.ts');
    `,
    );
    expect(report(f, oxlintArgs)).toMatchObject({ lint: { outside: ['tests/e2e/b.test.ts'] } });
    const paths = ['--', 'tests/e2e/b.test.ts', 'tests/unit/a.test.ts', 'tests/unit/c.test.ts'];
    expect(await readFile(log, 'utf8')).toBe(
      [
        JSON.stringify(['--format=json', ...paths]),
        JSON.stringify(['--debug=files', ...paths]),
        '',
      ].join('\n'),
    );
  });
});

for (const [label, included, excluded] of [
  ['LF', '\na.test.ts', 'a.test.ts'],
  ['CR', '\ra.test.ts', 'a.test.ts'],
  ['バックスラッシュ', 't/a\\b.test.ts', 't/a/b.test.ts'],
] as const) {
  test(`Oxlintの候補に${label}があれば個別に照会し、一覧で区別できないパスの除外を取り違えない`, async () => {
    await checkoutFixture(
      {
        'package.json': files['package.json'],
        '.rein/config.json': JSON.stringify({ runner: 'bun', testGlobs: ['**/*.test.ts'] }),
        [included]: 'export const x = 1;\n',
        [excluded]: 'export const y = 1;\n',
      },
      async (f) => {
        const log = join(f.runnerTmpdirOutsideRepo, 'calls');
        await fakeTool(
          f,
          'oxlint',
          `
          require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(args.slice(2)) + '\\n');
          if (args[0] === '--debug=files') {
            console.log(${JSON.stringify(included.replaceAll('\\', '/'))});
          } else if (args.length === 3 && path === ${JSON.stringify(excluded)}) {
            console.log('No files found to lint');
            process.exit(1);
          } else {
            console.log(JSON.stringify({ number_of_files: 1, diagnostics: [] }));
          }
        `,
        );
        expect(report(f, ['--linter', 'oxlint', '--lint-path', '.'])).toMatchObject({
          lint: { outside: [excluded] },
        });
        expect(await readFile(log, 'utf8')).toBe(
          [included, excluded]
            .toSorted()
            .map((path) => JSON.stringify([path]) + '\n')
            .join(''),
        );
      },
    );
  });
}

test('Oxlintの検査件数と一覧が一致しなければ個別に確かめる', async () => {
  await checkoutFixture(files, async (f) => {
    await fakeTool(
      f,
      'oxlint',
      `
      if (args[0] === '--format=json' && args.length > 3) {
        console.log(JSON.stringify({ number_of_files: 1, diagnostics: [] }));
      } else if (args[0] === '--debug=files') {
        console.log(args.slice(2).join('\\n'));
      } else if (path.includes('e2e')) {
        console.log('No files found to lint');
        process.exit(1);
      }
    `,
    );
    expect(report(f, oxlintArgs)).toMatchObject({ lint: { outside: ['tests/e2e/b.test.ts'] } });
  });
});

test('Oxlintの終了1で設定エラーと違反を区別し、診断に除外の文言があっても対象に残す', async () => {
  await checkoutFixture(files, async (f) => {
    const single = ['--linter', 'oxlint', '--lint-path', 'tests/unit'];
    await fakeTool(
      f,
      'oxlint',
      "console.log('Failed to parse oxlint configuration file.'); process.exit(1);",
    );
    for (const args of [single, oxlintArgs]) {
      const result = testTargets(f, args);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('Failed to parse oxlint configuration file.');
      expect(result.stdout).toBe('');
    }
    await fakeTool(
      f,
      'oxlint',
      `
      console.log(JSON.stringify({ number_of_files: 1, diagnostics: [{ filename: path, message: 'No files found to lint' }] }));
      process.exit(1);
    `,
    );
    expect(report(f, single)).toMatchObject({ lint: { outside: ['tests/e2e/b.test.ts'] } });
  });
});

test('Oxlintを起動できなければ対象外とせず失敗する', async () => {
  await checkoutFixture(files, async (f) => {
    await writeFile(join(await binDirectory(f), 'oxlint'), '#!/bin/sh\nexit 0\n', { mode: 0o644 });
    const result = testTargets(f, oxlintArgs);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('を起動できません');
    expect(result.stdout).toBe('');
  });
});

test('Oxlintの設定を上書きすると同じファイルの対象判定が変わる', async () => {
  await checkoutFixture(files, async (f) => {
    await installBunTools(f, 'oxlint');
    for (const directory of ['unit', 'e2e']) {
      await writeFile(
        join(f.repo, '.oxlintrc.json'),
        JSON.stringify({ ignorePatterns: [`tests/${directory}/**`] }),
      );
      const before = await snapshot(f.repo);
      expect(report(f, oxlintArgs)).toMatchObject({
        lint: { outside: [directory === 'unit' ? 'tests/unit/a.test.ts' : 'tests/e2e/b.test.ts'] },
      });
      expect(await snapshot(f.repo)).toEqual(before);
    }
  });
});

test('oxlintが終了2でも、無視の案内を標準出力に出したファイルは対象外になる', async () => {
  await checkoutFixture(files, async (f) => {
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

for (const { linter, body, crash } of [
  { linter: 'eslint', body: fakeEslint, crash: 'Oops! Something went wrong! :(' },
  { linter: 'biome', body: fakeBiome, crash: 'Biome encountered an unexpected error' },
]) {
  test(`${linter}が無視したと表示したテストのファイルだけを、lintの対象の外として示し、違反の終了1と異常終了2を区別する`, async () => {
    await checkoutFixture(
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
        await writeFile(join(f.repo, 'tests/unit/a.test.ts'), 'export const a = 1; // CRASH\n');
        const result = testTargets(f, ['--linter', linter, '--lint-path', 'tests']);
        expect(result.code, result.output).toBe(1);
        expect(result.stderr).toContain(crash);
        expect(result.stderr).toContain('が終了2で終わりました');
        expect(result.stdout).toBe('');
      },
    );
  });
}

test('ESLintが無視しなかったファイルでも、有効な規則が1つも無い設定のものはlintの対象の外とする', async () => {
  await checkoutFixture(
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

const bunLintArgs = ['--linter', 'bun', '--lint-path', 'src', '--lint-path', 'tests'];

for (const { name, config, outside } of [
  { name: '設定がない場合', config: {}, outside: ['other/d.test.ts', 'tests/ignored.test.ts'] },
  {
    name: 'Oxlintの設定でignorePatternsに当たる場合',
    config: {
      '.oxlintrc.json': JSON.stringify({
        ignorePatterns: ['tests/e2e/**'],
        categories: { correctness: 'off' },
        overrides: [{ files: ['tests/unit/**'], rules: { 'no-debugger': 'error' } }],
      }),
    },
    outside: ['other/d.test.ts', 'tests/e2e/b.test.ts', 'tests/ignored.test.ts'],
  },
  {
    name: 'ESLintの設定で無視されるか、有効な規則がない場合',
    config: {
      'eslint.config.js': `export default [
  { ignores: ['tests/e2e/**'] },
  { files: ['**/*.ts'], rules: { 'no-debugger': 'error' } },
  { files: ['tests/off/**'], rules: { 'no-debugger': 'off' } },
];\n`,
    },
    outside: ['other/d.test.ts', 'tests/e2e/b.test.ts', 'tests/off/c.test.ts'],
  },
]) {
  test(`bun lintは、${name}に、実際に検査しないテストのファイルだけを対象の外として示し、PATHの別のBunを使わない`, async () => {
    await checkoutFixture(
      {
        ...files,
        ...config,
        'package.json': JSON.stringify({ private: true, scripts: { lint: 'exit 9' } }),
        '.rein/config.json': JSON.stringify({ runner: 'bun', testGlobs: ['**/*.test.ts'] }),
        '.gitignore': 'tests/ignored.test.ts\n',
        'tests/unit/a.test.ts': 'debugger;\n',
        'tests/off/c.test.ts': 'export const c = 1;\n',
        'tests/ignored.test.ts': 'export const ignored = 1;\n',
        'other/d.test.ts': 'export const d = 1;\n',
      },
      async (f) => {
        const oldBun = join(f.runnerTmpdirOutsideRepo, 'old-bun');
        await mkdir(oldBun);
        await writeFile(join(oldBun, 'bun'), '#!/bin/sh\nexit 9\n', { mode: 0o755 });
        const oldBunFirst = { PATH: [oldBun, process.env.PATH].join(delimiter) };
        const before = await snapshot(f.repo);
        expect(report(f, bunLintArgs, oldBunFirst)).toMatchObject({
          lint: { linter: 'bun lint', outside },
        });
        expect(await snapshot(f.repo)).toEqual(before);
      },
    );
  });
}

test('bun lintの設定が壊れているか、指定したパスがなければ、対象外とせず失敗する', async () => {
  await checkoutFixture(files, async (f) => {
    const missing = testTargets(f, ['--linter', 'bun', '--lint-path', 'missing']);
    await writeFile(join(f.repo, '.oxlintrc.json'), '{ broken');
    const broken = testTargets(f, bunLintArgs);
    for (const [result, message] of [
      [missing, 'No files matching the pattern "missing" were found'],
      [broken, 'Failed to parse oxlint config'],
    ] as const) {
      expect(result.code, result.output).toBe(1);
      expect(result.stderr).toContain(message);
      expect(result.stdout).toBe('');
    }
  });
});

test('確かめられないlintの名前を渡すと、その名前と確かめられるlintの名前を示す', async () => {
  await checkoutFixture(files, async (f) => {
    expect(report(f, ['--linter', 'standard', '--lint-path', '.'])).toMatchObject({
      lint: {
        unchecked:
          'standardの対象は確かめられません。確かめられるのはoxlint・ESLint・Biome・bunです',
      },
    });
  });
});

test('lintの実行ファイルがrepoからGitのルートまでに無ければ、lintの対象を確かめられない理由を示す', async () => {
  await checkoutFixture(files, async (f) => {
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
  await checkoutFixture(nested('workspace', inner), async (f) => {
    await installBunTools(f, 'tsc', 'oxlint');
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
  await checkoutFixture(files, async (f) => {
    await fakeTool({ ...f, repo: dirname(f.repo) }, 'biome', fakeBiome);
    expect(report(f, ['--linter', 'biome', '--lint-path', '.'])).toMatchObject({
      lint: {
        unchecked: 'node_modules/.bin/biomeが見つからないため、lintの対象は確かめられません',
      },
    });
  });
});

test('--linterを渡して--lint-pathを渡さないと、引数の誤りとして終了1になる', async () => {
  await checkoutFixture(files, async (f) => {
    const result = testTargets(f, ['--linter', 'oxlint']);
    expect(result.code, result.output).toBe(1);
    expect(result.stderr).toContain('--lint-path');
    expect(result.stdout).toBe('');
  });
});

test('tscとbun checkとlintで調べても、repoのファイルを変えない', async () => {
  await checkoutFixture(
    { ...files, '.oxlintrc.json': JSON.stringify({ ignorePatterns: ['tests/e2e/**'] }) },
    async (f) => {
      const lintArgs = ['--linter', 'oxlint', '--lint-path', '.'];
      const tsconfigs = ['--tsconfig', 'tsconfig.json', '--tsconfig', 'tsconfig.solution.json'];
      const before = await snapshot(f.repo);
      report(f, [...tsconfigs, ...lintArgs], bunFirst);
      await installBunTools(f, 'tsc', 'oxlint');
      const withTools = await snapshot(f.repo);
      report(f, [...tsconfigs, ...lintArgs]);
      expect(await snapshot(f.repo)).toEqual(withTools);
      expect(withTools).toEqual(before);
    },
  );
});
