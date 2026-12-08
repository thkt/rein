import { expectOutputToContain, expectOutputNotToContain } from './support/command-output.ts';
import { expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  writeConfig,
  cliClassification,
  applyFeedback,
  cliFiles as files,
  cliConfig,
  runSetup as run,
  snapshot,
} from './support/rein-batch.ts';
import { fixture } from './support/runner-affected.ts';
import type { Fixture } from './support/runner-affected.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { useGeneratedSkill } from './support/rein-skill.ts';

useGeneratedSkill();

const requiredOnlyConfig = {
  runner: cliConfig.runner,
  testGlobs: cliConfig.testGlobs,
};

for (const collect of [undefined, cliConfig.collect]) {
  test(`testGlobs外の読めないディレクトリがあっても分類と関連実行が通る（collect=${collect !== undefined}）`, async () => {
    await fixture(
      {
        ...files,
        '.gitignore': 'dist/\n',
        '.rein.json': JSON.stringify({ ...requiredOnlyConfig, collect }),
      },
      async (f) => {
        expectSuccess(applyFeedback(f, 'bun run check:affected', run));
        const blocked = join(f.repo, 'dist');
        await mkdir(blocked);
        await chmod(blocked, 0o000);
        try {
          expect(() => readdirSync(blocked)).toThrow('EACCES');
          const classified = expectSuccess(run(f, ['run', 'check:classification', '--json']));
          expect(JSON.parse(classified.stdout)).toEqual({
            all: ['test/a.test.ts', 'test/assurance.test.ts', 'test/b.test.ts'],
            quality: ['test/a.test.ts', 'test/assurance.test.ts', 'test/b.test.ts'],
            assurance: [],
          });
          await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
          const affected = expectSuccess(run(f, ['run', 'check:affected']));
          expectOutputToContain(affected, 'QUALITY_A', 'quality選択: 3件');
        } finally {
          await chmod(blocked, 0o755);
        }
      },
    );
  });
}

for (const { collect, expected } of [
  { collect: undefined, expected: [] },
  {
    collect: [process.execPath, '-e', 'console.log(JSON.stringify(["test/.hidden/a.test.ts"]))'],
    expected: ['test/.hidden/a.test.ts'],
  },
]) {
  test(`固定部分が隠しディレクトリでも収集方法ごとの扱いを保つ（collect=${collect !== undefined}）`, async () => {
    await fixture(
      {
        ...files,
        '.rein.json': JSON.stringify({
          ...requiredOnlyConfig,
          testGlobs: ['test/.hidden/*.test.ts'],
          collect,
        }),
        'test/.hidden/a.test.ts': files['test/a.test.ts'],
      },
      async (f) => {
        expectSuccess(applyFeedback(f, 'bun run check:affected', run));
        const classified = expectSuccess(run(f, ['run', 'check:classification', '--json']));
        expect(JSON.parse(classified.stdout)).toEqual({
          all: expected,
          quality: expected,
          assurance: [],
        });
      },
    );
  });
}

test('collect省略では、名前が.で始まるテストファイルを一覧に入れ、.で始まるディレクトリの下は除く', async () => {
  await fixture(
    {
      ...files,
      '.rein.json': JSON.stringify({ ...requiredOnlyConfig, testGlobs: ['test/**/*.test.ts'] }),
      'test/.hidden.test.ts': files['test/b.test.ts'],
      'test/.dir/x.test.ts': files['test/b.test.ts'],
    },
    async (f) => {
      applyUncommitted(f);
      const expected = [
        'test/.hidden.test.ts',
        'test/a.test.ts',
        'test/assurance.test.ts',
        'test/b.test.ts',
      ];
      const classified = expectSuccess(run(f, ['run', 'check:classification', '--json']));
      expect(JSON.parse(classified.stdout)).toEqual({
        all: expected,
        quality: expected,
        assurance: [],
      });
    },
  );
});

for (const command of ['check:classification', 'check:affected']) {
  test(`collect省略では存在しない探索場所を診断して${command}を止める`, async () => {
    await fixture(files, async (f) => {
      expectSuccess(applyFeedback(f, 'bun run check:affected', run));
      await writeConfig(f, {
        ...requiredOnlyConfig,
        testGlobs: [...requiredOnlyConfig.testGlobs, 'absent/**/*.test.ts'],
      });
      const result = expectFailure(run(f, ['run', command]));
      expect(result.output).toContain('rein未完了: testGlobsの探索場所がありません: absent/');
      expect(result.output).not.toContain('QUALITY_A');
    });
  });
}

const filesWithExistingTestsOutsideTestGlobs = {
  ...files,
  'other/a.test.ts': '',
  'other/c.test.ts': '',
};

function applyUncommitted(f: Fixture) {
  expectSuccess(applyFeedback(f, 'bun run check:affected', run));
}

async function runRuntimeDirectlyWithCollected(f: Fixture, collected: string[], operation: string) {
  await writeFile(
    join(f.repo, 'scripts/collect.ts'),
    `console.log(${JSON.stringify(JSON.stringify(collected))});\n`,
  );
  return run(f, ['--no-env-file', 'scripts/rein/runtime.mjs', operation]);
}

const fixGuidanceForCollectedPathsOutsideTestGlobs =
  '直し方: 上のパスがテストなら、.rein.jsonのtestGlobsへ、そのパスに当たるglobを足してください。globに当たるテストは、同じファイルのassuranceへ登録しなければqualityになります。テストでなければ、収集用コマンドの出力から外してください';

for (const { name, collected, operation, diagnostic } of [
  {
    name: '収集だけにtestGlobs外のテストがある',
    collected: [
      'test/a.test.ts',
      'test/assurance.test.ts',
      'test/b.test.ts',
      'other/c.test.ts',
      'other/a.test.ts',
    ],
    operation: 'classification',
    diagnostic: `収集にあってtestGlobsに当たらない: ["other/a.test.ts","other/c.test.ts"]\n${fixGuidanceForCollectedPathsOutsideTestGlobs}`,
  },
  {
    name: 'testGlobsに当たるテストが収集にない',
    collected: ['test/a.test.ts', 'test/assurance.test.ts'],
    operation: 'classification',
    diagnostic: 'testGlobsに当たって収集にない: ["test/b.test.ts"]',
  },
  {
    name: '両方の向きに食い違う',
    collected: ['test/a.test.ts', 'test/assurance.test.ts', 'other/c.test.ts'],
    operation: 'classification',
    diagnostic: `収集にあってtestGlobsに当たらない: ["other/c.test.ts"]\n${fixGuidanceForCollectedPathsOutsideTestGlobs}\ntestGlobsに当たって収集にない: ["test/b.test.ts"]`,
  },
  {
    name: '両方の向きに食い違う',
    collected: ['test/a.test.ts', 'test/assurance.test.ts', 'other/c.test.ts'],
    operation: 'affected',
    diagnostic: `収集にあってtestGlobsに当たらない: ["other/c.test.ts"]\n${fixGuidanceForCollectedPathsOutsideTestGlobs}\ntestGlobsに当たって収集にない: ["test/b.test.ts"]`,
  },
]) {
  test(`${name}と、${operation}は片方にしかないパスだけを向きごとに示して止める`, async () => {
    await fixture(filesWithExistingTestsOutsideTestGlobs, async (f) => {
      applyUncommitted(f);
      const result = expectFailure(await runRuntimeDirectlyWithCollected(f, collected, operation));
      expect(result.stderr, '診断は向きごとの行だけで終わり、両方にあるパスを出さない').toEndWith(
        `rein未完了: 通常収集とtestGlobsの集合が一致しません\n${diagnostic}\n`,
      );
      expect(result.output).not.toContain('QUALITY_A');
    });
  });
}

test('収集だけにあるパスを、実在しない・testGlobsに当たらない・探索で見つからないに分けて示す', async () => {
  await fixture({ ...files, 'other/c.test.ts': '' }, async (f) => {
    applyUncommitted(f);
    const symlinksUnfollowedBySearch = {
      'test/link.test.ts': '../other/c.test.ts',
      'test/dangling.test.ts': '../other/nowhere.test.ts',
    };
    const placedAfterApplySoItsCollectionMatchesSearch = Object.entries(symlinksUnfollowedBySearch);
    for (const [link, target] of placedAfterApplySoItsCollectionMatchesSearch) {
      await symlink(target, join(f.repo, link));
    }
    const untraversablePathThroughRegularFile = 'test/a.test.ts/inner.test.ts';
    const result = await runRuntimeDirectlyWithCollected(
      f,
      [
        'test/a.test.ts',
        'test/assurance.test.ts',
        'test/b.test.ts',
        'test/nonexistent.test.ts',
        'other/gone.test.ts',
        untraversablePathThroughRegularFile,
        'other/c.test.ts',
        ...Object.keys(symlinksUnfollowedBySearch),
      ],
      'classification',
    );
    expect(result.code, result.output).not.toBe(0);
    expect(result.stderr).toEndWith(
      'rein未完了: 通常収集とtestGlobsの集合が一致しません\n' +
        '収集にあって実在しない: ["other/gone.test.ts","test/a.test.ts/inner.test.ts","test/nonexistent.test.ts"]\n' +
        `収集にあってtestGlobsに当たらない: ["other/c.test.ts"]\n${fixGuidanceForCollectedPathsOutsideTestGlobs}\n` +
        '収集にあってtestGlobsに当たるが、探索で見つからない（シンボリックリンク、ディレクトリ、node_modules・.gitの下、表記の違いなど）: ["test/dangling.test.ts","test/link.test.ts"]\n',
    );
  });
});

test('collect指定では、testGlobsの探索が隠しディレクトリをたどり、.gitとnode_modulesの下を数えない', async () => {
  const collected = [
    'test/.hidden/c.test.ts',
    'test/a.test.ts',
    'test/assurance.test.ts',
    'test/b.test.ts',
  ];
  const strayTestsUnderGitAndNodeModulesBelowSearchRoot = {
    'test/fixtures/repo/.git/stray.test.ts': '',
    'test/fixtures/repo/node_modules/pkg/stray.test.ts': '',
  };
  const strayTestsInSearchRootsUnderGitAndNodeModules = {
    'vendor/.git/stray.test.ts': '',
    'vendor/node_modules/stray.test.ts': '',
  };
  await fixture(
    {
      ...files,
      '.rein.json': JSON.stringify({
        ...cliConfig,
        testGlobs: ['test/**/*.test.ts', 'vendor/.git/*.test.ts', 'vendor/node_modules/*.test.ts'],
      }),
      'scripts/collect.ts': `console.log(${JSON.stringify(JSON.stringify(collected))});\n`,
      'test/.hidden/c.test.ts': files['test/b.test.ts'],
      ...strayTestsUnderGitAndNodeModulesBelowSearchRoot,
      ...strayTestsInSearchRootsUnderGitAndNodeModules,
    },
    async (f) => {
      applyUncommitted(f);
      const classified = expectSuccess(run(f, ['run', 'check:classification', '--json']));
      expect(JSON.parse(classified.stdout)).toEqual({
        all: collected,
        quality: collected.filter((path) => path !== 'test/assurance.test.ts'),
        assurance: ['test/assurance.test.ts'],
      });
    },
  );
});

test('collect指定では存在しない固定ディレクトリのglobを空集合として扱う', async () => {
  await fixture(files, async (f) => {
    expectSuccess(applyFeedback(f, 'bun run check:affected', run));
    await writeConfig(f, {
      ...cliConfig,
      testGlobs: [...requiredOnlyConfig.testGlobs, 'absent/**/*.test.ts'],
    });
    const classified = expectSuccess(run(f, ['run', 'check:classification', '--json']));
    expect(JSON.parse(classified.stdout)).toEqual(cliClassification);
  });
});

test('未知のキーは導入・分類検査・関連実行のどれでも、収集とテストの前に拒否する', async () => {
  await fixture(files, async (f) => {
    expectSuccess(applyFeedback(f, 'bun run check:affected', run));
    await writeConfig(f, {
      ...cliConfig,
      version: 1,
      fullCheck: ['bun', 'run', 'check'],
      globalChange: [],
    });
    await writeFile(join(f.repo, 'scripts/collect.ts'), "throw new Error('COLLECT_RAN');\n");
    const before = await snapshot(f.repo);
    const unknownKeys = '.rein.jsonの未知のキーです: version, fullCheck, globalChange';

    const reapplied = expectFailure(applyFeedback(f, 'bun run check:affected', run));
    expect(reapplied.output).toContain(`setup-rein未完了: ${unknownKeys}`);
    expect(reapplied.output).not.toContain('COLLECT_RAN');

    const classified = expectFailure(run(f, ['run', 'check:classification']));
    expect(classified.output).toContain(`rein未完了: ${unknownKeys}`);
    expect(classified.output).not.toContain('COLLECT_RAN');

    const affected = expectFailure(run(f, ['run', 'check:affected']));
    expect(affected.output).toContain(`rein未完了: ${unknownKeys}`);
    expectOutputNotToContain(affected, 'COLLECT_RAN', 'QUALITY_A');

    expect(await snapshot(f.repo)).toEqual(before);
  });
});

for (const { name, changed, diagnostic } of [
  {
    name: 'runnerがない',
    changed: { ...requiredOnlyConfig, runner: undefined },
    diagnostic: 'runnerはbunまたはvitestです',
  },
  {
    name: 'baseが空',
    changed: { ...requiredOnlyConfig, base: '' },
    diagnostic: '比較元baseが必要です',
  },
  {
    name: 'baseが文字列でない',
    changed: { ...requiredOnlyConfig, base: 1 },
    diagnostic: '比較元baseが必要です',
  },
  {
    name: 'Vitestでcollectがない',
    changed: { ...requiredOnlyConfig, runner: 'vitest' },
    diagnostic: 'collectは空でない文字列の配列で指定してください',
  },
  {
    name: 'testGlobsがない',
    changed: { ...requiredOnlyConfig, testGlobs: undefined },
    diagnostic: 'testGlobsは空でない文字列の配列で指定してください',
  },
  {
    name: 'collectが空',
    changed: { ...requiredOnlyConfig, collect: [] },
    diagnostic: '収集コマンドは空にできません',
  },
  {
    name: 'testGlobsが空',
    changed: { ...requiredOnlyConfig, testGlobs: [] },
    diagnostic: 'テストglobは必須です',
  },
  {
    name: 'mutationが文字列',
    changed: { ...requiredOnlyConfig, mutation: 'false' },
    diagnostic: 'mutationはbooleanです',
  },
  {
    name: 'mutationがnull',
    changed: { ...requiredOnlyConfig, mutation: null },
    diagnostic: 'mutationはbooleanです',
  },
  {
    name: 'commitHookが文字列',
    changed: { ...requiredOnlyConfig, commitHook: 'false' },
    diagnostic: 'commitHookはbooleanです',
  },
  {
    name: 'commitHookがnull',
    changed: { ...requiredOnlyConfig, commitHook: null },
    diagnostic: 'commitHookはbooleanです',
  },
  {
    name: 'ignoredChangesが配列でない',
    changed: { ...requiredOnlyConfig, ignoredChanges: 'docs/**' },
    diagnostic: 'ignoredChangesは空でない文字列の配列で指定してください',
  },
  {
    name: 'ignoredChangesがrepoの外を指す',
    changed: { ...requiredOnlyConfig, ignoredChanges: ['../docs/**'] },
    diagnostic: 'repo相対パスが必要です: ../docs/**',
  },
]) {
  test(`${name}設定は分類検査で拒否する`, async () => {
    await fixture(files, async (f) => {
      applyUncommitted(f);
      await writeConfig(f, changed);
      const result = expectFailure(run(f, ['run', 'check:classification']));
      expect(result.output).toContain(`rein未完了: ${diagnostic}`);
    });
  });
}
