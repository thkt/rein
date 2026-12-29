import {
  expectPartialQuality,
  recordEveryQuality,
  fullReason,
  fullReasonLine,
} from './support/quality-records.ts';
import { expectOutputToContain } from './support/command-output.ts';
import { expect, test } from 'bun:test';
import { changesSinceMergeBase, resolveCommit } from '../src/git.ts';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  cliFiles,
  config,
  files,
  fixture,
  header,
  installed,
  installedFixture,
  internalRecordFile,
  run,
} from './support/rein-batch.ts';

import { commitFixture, git, bunPassedLine, reusableFixture } from './support/runner-affected.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

const configuredFixture = reusableFixture(installedFixture, files);

const environment = { CLAUDECODE: '1' };

const selectionConfig = {
  ...config,
  dependencies: [{ inputs: ['data/value.json'], tests: ['test/file.test.ts'] }],
};

const selection = {
  ...files,
  '.rein/config.json': JSON.stringify(selectionConfig),
  'data/value.json': '{"value":1}\n',
  'src/imported.ts': 'export const value = 1;\n',
  'test/a.test.ts': `${header}import { value } from '../src/imported.ts';
test('imported', () => { console.log('IMPORT_RAN'); expect(value).toBeGreaterThan(0); });\n`,
  'test/b.test.ts': `${header}test('unrelated', () => console.log('UNRELATED_RAN'));\n`,
  'test/file.test.ts': `${header}import { readFileSync } from 'node:fs';
test('file', () => { console.log('FILE_RAN'); expect(readFileSync(['data', 'value.json'].join('/'), 'utf8')).toContain('value'); });\n`,
};

const selectionFixture = reusableFixture(installedFixture, selection);

function expectNoUnrelated(output: string) {
  expect(output).not.toContain('UNRELATED_RAN');
  expect(output).not.toContain('quality全件の理由:');
}

test('CLAUDECODE=1でも、importでつながるqualityだけを実行する', async () => {
  await selectionFixture(async (f) => {
    await recordEveryQuality(f, 'quality全件の理由: 未追跡: seed.txt', environment);
    await writeFile(join(f.repo, 'src/imported.ts'), 'export const value = 2;\n');
    const result = expectSuccess(run(f, ['run', 'check:affected'], environment));
    expect(result.output).toContain('IMPORT_RAN');
    expect(result.output).not.toContain('FILE_RAN');
    expect(result.output).toContain('quality選択: 1');
    expectNoUnrelated(result.output);
  });
}, 60000);

for (const [name, env] of [
  ['通常の環境', {}],
  ['CLAUDECODE=1', environment],
] as const) {
  test(`${name}で、importでつながるqualityがなくても、明示依存のqualityだけを実行して成功する`, async () => {
    await selectionFixture(async (f) => {
      await recordEveryQuality(f, 'quality全件の理由: 未追跡: seed.txt', env);
      await writeFile(join(f.repo, 'data/value.json'), '{"value":2}\n');
      const result = expectSuccess(run(f, ['run', 'check:affected'], env));
      expect(result.output).toContain('FILE_RAN');
      expect(result.output).not.toContain('IMPORT_RAN');
      expect(result.output).toContain('quality選択: 1');
      expectNoUnrelated(result.output);
    });
  }, 60000);
}

test('記録のないqualityと変更されたquality自身を選び、無関係qualityを除外する', async () => {
  await configuredFixture(async (f) => {
    await recordEveryQuality(f, 'quality全件の理由: 未追跡: seed.txt', {});
    await writeFile(join(f.repo, 'test/b.test.ts'), `${files['test/b.test.ts']}\n`);
    await writeFile(
      join(f.repo, 'test/c.test.ts'),
      `${header}test('c', () => expect(1).toBe(1));\n`,
    );
    const result = expectSuccess(run(f, ['run', 'check:affected']));
    expectPartialQuality(result, 2, [bunPassedLine('b'), bunPassedLine('c')], [bunPassedLine('a')]);
  });
});

const commitBeforeWorkChange = 'HEAD~1';

for (const { name, base, gitStepsAfterWorkCommit } of [
  {
    name: 'origin/main',
    base: undefined,
    gitStepsAfterWorkCommit: [
      ['update-ref', 'refs/remotes/origin/main', commitBeforeWorkChange],
      ['branch', '-f', 'main', 'HEAD'],
      ['branch', '-f', 'master', 'HEAD'],
    ],
  },
  { name: 'main', base: undefined, gitStepsAfterWorkCommit: [] },
  {
    name: '明示したbase',
    base: 'main',
    gitStepsAfterWorkCommit: [['update-ref', 'refs/remotes/origin/main', 'HEAD']],
  },
]) {
  test(`${name}を比較元にコミット済み変更の関連テストを選ぶ`, async () => {
    await installedFixture(
      { ...selection, '.rein/config.json': JSON.stringify({ ...selectionConfig, base }) },
      async (f) => {
        git(f.repo, 'checkout', '-b', 'work');
        await writeFile(join(f.repo, 'src/imported.ts'), 'export const value = 2;\n');
        commitFixture(f.repo, 'input changed');
        for (const args of gitStepsAfterWorkCommit) {
          git(f.repo, ...args);
        }
        const firstRunRecordingEveryQuality = expectSuccess(run(f, ['run', 'check:affected']));
        expect(firstRunRecordingEveryQuality.output).toContain('quality選択: 3');
        const result = expectSuccess(run(f, ['run', 'check:affected']));
        expect(result.output).toContain('IMPORT_RAN');
        expect(result.output).not.toContain('FILE_RAN');
        expect(result.output).toContain('quality選択: 1');
        expectNoUnrelated(result.output);
      },
    );
  }, 60000);
}

test('比較元が作業の変更を取り込むと、変更なしとして止まる', async () => {
  const followingOriginHeadWithoutBase = {
    ...selection,
    '.rein/config.json': JSON.stringify({ ...selectionConfig, base: undefined }),
  };
  await installedFixture(followingOriginHeadWithoutBase, async (f) => {
    git(f.repo, 'checkout', '-b', 'work');
    await writeFile(join(f.repo, 'src/imported.ts'), 'export const value = 2;\n');
    commitFixture(f.repo, 'input changed');
    git(f.repo, 'update-ref', 'refs/remotes/origin/trunk', commitBeforeWorkChange);
    git(f.repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
    const before = expectSuccess(run(f, ['run', 'check:affected']));
    expect(before.output).toContain('IMPORT_RAN');

    git(f.repo, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD');
    const after = run(f, ['run', 'check:affected']);
    expect(after.code, after.output).toBe(1);
    expect(after.output).toContain('変更なし: テストを実行しません');
    expect(after.output).not.toContain('IMPORT_RAN');
  });
}, 60000);

for (const { name, base, gitStepsOnWorkBranch, diagnostic } of [
  {
    name: 'originのないrepoで比較元を決められなければ、baseの指定を示す',
    base: undefined,
    gitStepsOnWorkBranch: [['branch', '-D', 'main']],
    diagnostic:
      '比較元を決められません（origin/HEADがなく、mainもmasterもありません）。差分を取る比較元を、.rein/config.jsonのbase（例: "main"）で決めてください',
  },
  {
    name: 'originのあるrepoで比較元を決められなければ、baseの指定とorigin/HEADの設定を示す',
    base: undefined,
    gitStepsOnWorkBranch: [
      ['branch', '-D', 'main'],
      ['remote', 'add', 'origin', 'https://example.invalid/repo.git'],
    ],
    diagnostic:
      '比較元を決められません（origin/HEADがなく、mainもmasterもありません）。差分を取る比較元を、.rein/config.jsonのbase（例: "origin/main"）か、git remote set-head origin --autoで決めてください',
  },
  {
    name: 'baseに指定した参照がなければ、読めない参照を示す',
    base: 'origin/main',
    gitStepsOnWorkBranch: [],
    diagnostic: '.rein/config.jsonのbaseをGitのcommitとして読めません: origin/main',
  },
  {
    name: 'リモートで既定のブランチを改名した後のfetch --pruneでorigin/HEADの指す先が消えていれば、origin/HEADの設定を示す',
    base: undefined,
    gitStepsOnWorkBranch: [
      ['remote', 'add', 'origin', 'https://example.invalid/repo.git'],
      ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/gone'],
    ],
    diagnostic:
      '比較元を決められません（origin/HEADの指す先のorigin/goneがありません）。差分を取る比較元を、.rein/config.jsonのbase（例: "origin/main"）か、git remote set-head origin --autoで決めてください',
  },
]) {
  test(`${name}。収集の前に止まる`, async () => {
    await installedFixture(
      { ...selection, '.rein/config.json': JSON.stringify({ ...config, base }) },
      async (f) => {
        git(f.repo, 'checkout', '-b', 'work');
        for (const args of gitStepsOnWorkBranch) {
          git(f.repo, ...args);
        }
        await writeFile(join(f.repo, 'src/imported.ts'), 'export const value = 2;\n');
        const result = expectFailure(run(f, ['run', 'check:affected']));
        expect(result.output).toContain(`rein未完了: ${diagnostic}`);
        expect(result.output).not.toMatch(/収集: |IMPORT_RAN|FILE_RAN|UNRELATED_RAN/);
      },
    );
  }, 60000);
}

test('indexが壊れていて、分岐点を求められても変更を読めなければ、gitの失敗をそのまま示し、分岐点の診断にしない', async () => {
  await selectionFixture(async (f) => {
    await writeFile(join(f.repo, 'src/imported.ts'), 'export const value = 2;\n');
    await writeFile(join(f.repo, '.git/index'), 'broken');
    const result = expectFailure(run(f, ['run', 'check:affected']));
    expect(result.output).toContain('rein未完了: git ');
    expect(result.output).not.toContain('分岐点を求められません');
    expect(result.output).not.toMatch(/IMPORT_RAN|FILE_RAN|UNRELATED_RAN/);
  });
}, 60000);

const rerunGuidanceKeepingBaseOption = '再実行: bun run check:affected --base HEAD';

test('導入したブランチでも、--baseとREIN_BASEで関連qualityだけを選び、--baseを優先する', async () => {
  await fixture(selection, async (f) => {
    git(f.repo, 'checkout', '-b', 'introduce');
    installed(f);
    await writeFile(join(f.repo, 'src/imported.ts'), 'export const value = 2;\n');
    const whileMainLacksTheIntroduction = expectSuccess(run(f, ['run', 'check:affected']));
    expect(whileMainLacksTheIntroduction.output).toContain(
      'quality全件の理由: 全件の入力: package.json',
    );
    expect(whileMainLacksTheIntroduction.output).not.toContain('比較元:');

    const overridden = expectSuccess(run(f, ['run', 'check:affected', '--base', 'HEAD']));
    expect(overridden.output).toContain('比較元: HEAD（実行時の指定）');
    expect(overridden.output).toContain(rerunGuidanceKeepingBaseOption);
    expect(overridden.output).toContain('IMPORT_RAN');
    expect(overridden.output).toContain('quality選択: 1');
    expectNoUnrelated(overridden.output);

    const specified = expectSuccess(run(f, ['run', 'check:affected'], { REIN_BASE: 'HEAD' }));
    expect(specified.output).toContain('比較元: HEAD（REIN_BASEの指定）');
    expect(specified.output).toContain('再実行: REIN_BASE=HEAD bun run check:affected');
    expect(specified.output).toContain('IMPORT_RAN');
    expect(specified.output).toContain('quality選択: 1');
    expectNoUnrelated(specified.output);

    const baseOptionOverridingReinBase = run(f, ['run', 'check:affected', '--base', 'HEAD'], {
      REIN_BASE: 'no-such-ref',
    });
    expect(baseOptionOverridingReinBase.code, baseOptionOverridingReinBase.output).toBe(0);
    expect(baseOptionOverridingReinBase.output).toContain('比較元: HEAD（実行時の指定）');
    expect(baseOptionOverridingReinBase.output).toContain(rerunGuidanceKeepingBaseOption);
    expect(baseOptionOverridingReinBase.output).toContain('quality選択: 1');
  });
}, 60000);

test('空の比較元、存在しない参照、除外やオプションの指定は収集前に拒否する', async () => {
  await selectionFixture(async (f) => {
    await writeFile(join(f.repo, 'src/imported.ts'), 'export const value = 2;\n');
    for (const [args, env, message] of [
      [[], { REIN_BASE: '' }, 'REIN_BASEには参照を指定してください'],
      [
        [],
        { REIN_BASE: 'no-such-ref' },
        'REIN_BASEに指定した参照をGitのcommitとして読めません: no-such-ref',
      ],
      ...['no-such-ref', '^HEAD', '--all'].map(
        (ref) =>
          [
            ['--base', ref],
            {},
            `--baseに指定した参照をGitのcommitとして読めません: ${ref}`,
          ] as const,
      ),
      ...['--base', '--base='].map(
        (arg) => [[arg], {}, `--baseには参照を指定してください: ${arg}`] as const,
      ),
    ] as const) {
      const result = expectFailure(run(f, ['run', 'check:affected', ...args], env));
      expect(result.output).toContain(message);
      expect(result.output).not.toMatch(/収集: |IMPORT_RAN|FILE_RAN|UNRELATED_RAN/);
    }
  });
});

const helpOptions = ['-h', '--help'];
const unsupportedOptions = ['--dry-run', '--list', '--version', '-V', '--explan', '--audit=false'];

test('check:affectedは設定がなくても使用法か未対応のオプションを示す', async () => {
  await fixture({ 'package.json': '{}' }, (f) => {
    const runtime = join(import.meta.dir, '../src/runtime.ts');
    for (const option of helpOptions) {
      const { stdout } = expectSuccess(run(f, [runtime, 'affected', option]));
      expect(stdout).toContain('使い方');
      expect(stdout).toContain('check:affected');
      const words = stdout.split(/[\s,]+/);
      for (const flag of [...helpOptions, '--base', '--audit', '--explain']) {
        expect(words).toContain(flag);
      }
    }
    for (const option of unsupportedOptions) {
      const { stderr } = expectFailure(run(f, [runtime, 'affected', option]));
      expect(stderr).toContain(option);
    }
    return Promise.resolve();
  });
});

function trace(step: string) {
  return `if (process.env.AFFECTED_STEPS) require('node:fs').appendFileSync(process.env.AFFECTED_STEPS, '${step}\\n');\n`;
}

test('check:affectedはヘルプと未対応のオプションで収集、prepare、テストを実行しない', async () => {
  await installedFixture(
    {
      ...files,
      '.rein/config.json': JSON.stringify({
        ...config,
        prepare: [process.execPath, 'scripts/prepare.ts'],
      }),
      'scripts/collect.ts': trace('collect') + files['scripts/collect.ts'],
      'scripts/prepare.ts': trace('prepare'),
      'test/a.test.ts': header + `test('a', () => { ${trace('test')} });\n`,
    },
    async (f) => {
      await appendFile(join(f.repo, 'test/a.test.ts'), '\n');
      const env = { AFFECTED_STEPS: join(f.signalsOutsideRepo, 'steps') };
      for (const option of [...helpOptions, ...unsupportedOptions]) {
        const result = run(f, ['run', 'check:affected', option], env);
        expect(existsSync(env.AFFECTED_STEPS), result.output).toBe(false);
        expect(result.code, result.output).toBe(helpOptions.includes(option) ? 0 : 1);
      }
      expectSuccess(run(f, ['run', 'check:affected'], env));
      expect(await readFile(env.AFFECTED_STEPS, 'utf8')).toBe('collect\nprepare\ntest\n');
    },
  );
});

test('check:affectedは位置引数を無視し、最後の--baseを使う', async () => {
  await selectionFixture(async (f) => {
    await recordEveryQuality(f, 'quality全件の理由: 未追跡: seed.txt', {});
    await writeFile(join(f.repo, 'src/imported.ts'), 'export const value = 2;\n');
    const rejected = expectFailure(
      run(f, ['run', 'check:affected', 'src/imported.ts', '--verbose']),
    );
    expect(rejected.stderr).toMatch(/^rein未完了: .*--verbose$/m);
    expect(rejected.output).not.toMatch(/収集: |IMPORT_RAN|FILE_RAN|UNRELATED_RAN/);

    const ignored = expectSuccess(run(f, ['run', 'check:affected', 'src/imported.ts']));
    expect(ignored.output).toContain('quality選択: 1');
    expect(ignored.output).not.toContain('比較元:');

    const assigned = expectSuccess(
      run(f, ['run', 'check:affected', 'src/imported.ts', '--base=HEAD']),
    );
    expect(assigned.output).toContain('比較元: HEAD（実行時の指定）');
    expect(assigned.output).toContain('quality選択: 1');

    const last = expectSuccess(
      run(f, ['run', 'check:affected', '--base', 'no-such-ref', '--base', 'HEAD']),
    );
    expect(last.output).toContain('比較元: HEAD（実行時の指定）');

    const inBunRepoWithInheritedNpmConfigBaseAndUnreadArg = run(
      f,
      ['run', 'check:affected', 'src/imported.ts'],
      { npm_config_base: 'true' },
    );
    expect(
      inBunRepoWithInheritedNpmConfigBaseAndUnreadArg.code,
      inBunRepoWithInheritedNpmConfigBaseAndUnreadArg.output,
    ).toBe(0);
  });
}, 60000);

test('実行中にHEADが別の枝へ移っても新しい分岐点から作業中の差分を取る', async () => {
  await fixture({ 'common.txt': 'base' }, async ({ repo }) => {
    git(repo, 'branch', 'topic');
    await writeFile(join(repo, 'main.txt'), 'main');
    commitFixture(repo, 'main only');
    git(repo, 'tag', '-a', 'release', '-m', 'release');
    const commit = resolveCommit(repo, 'release', 'base');
    expect(commit).toBe(git(repo, 'rev-parse', 'main'));

    git(repo, 'checkout', 'topic');
    await writeFile(join(repo, 'common.txt'), 'edited');
    await writeFile(join(repo, 'new.txt'), 'new');
    const changes = await changesSinceMergeBase(repo, commit, false);
    expect(changes).toEqual(['common.txt', 'new.txt']);
  });
});

test('実行後の未追跡ファイルと内外の追跡ファイルを対象ディレクトリからのパスで返す', async () => {
  await fixture({ 'pkg/input.ts': 'base', 'shared.ts': 'base' }, async ({ repo }) => {
    const root = join(repo, 'pkg');
    const base = git(repo, 'rev-parse', 'HEAD');
    await writeFile(join(root, 'added.ts'), 'new');
    expect(await changesSinceMergeBase(root, base, false)).toEqual(['added.ts']);
    await writeFile(join(root, 'input.ts'), 'edited');
    await writeFile(join(repo, 'shared.ts'), 'edited');
    expect((await changesSinceMergeBase(root, base, false)).toSorted()).toEqual([
      '../shared.ts',
      'added.ts',
      'input.ts',
    ]);
  });
});

test('実行後に分岐点が複数あっても従来のmerge-baseで差分を取る', async () => {
  await fixture({ 'common.txt': 'base' }, async ({ repo }) => {
    const tree = git(repo, 'rev-parse', 'HEAD^{tree}');
    const commit = (message: string, ...parents: string[]) =>
      git(repo, 'commit-tree', tree, '-m', message, ...parents.flatMap((id) => ['-p', id]));
    const a = commit('a', 'HEAD');
    const b = commit('b', 'HEAD');
    const base = commit('left', a, b);
    git(repo, 'checkout', '--detach', commit('right', b, a));
    expect(git(repo, 'merge-base', '--all', base, 'HEAD').split('\n')).toHaveLength(2);
    await writeFile(join(repo, 'common.txt'), 'edited');
    expect(await changesSinceMergeBase(repo, base, true)).toEqual(['common.txt']);
  });
});

test('--baseは、commitの文で指す参照（:/<文>）もcommitとして読む', async () => {
  await selectionFixture(async (f) => {
    await writeFile(join(f.repo, 'src/imported.ts'), 'export const value = 2;\n');
    const result = expectSuccess(run(f, ['run', 'check:affected', '--base', ':/configured']));
    expect(result.output).toContain('比較元: :/configured（実行時の指定）');
  });
}, 60000);

test('--baseの参照とHEADに分岐点がなければ、参照を示して止まる', async () => {
  await selectionFixture(async (f) => {
    const branchSharingNoHistoryAsInShallowClone = 'unrelated';
    git(f.repo, 'checkout', '-q', '--orphan', branchSharingNoHistoryAsInShallowClone);
    commitFixture(f.repo, 'unrelated');
    git(f.repo, 'checkout', '-q', 'main');
    await writeFile(join(f.repo, 'src/imported.ts'), 'export const value = 2;\n');
    const result = expectFailure(
      run(f, ['run', 'check:affected', '--base', branchSharingNoHistoryAsInShallowClone]),
    );
    expect(result.output).toContain(
      '--baseに指定した参照とHEADの分岐点を求められません: unrelated',
    );
    expect(result.output).not.toMatch(/IMPORT_RAN|FILE_RAN|UNRELATED_RAN/);
  });
}, 60000);

test('分岐点以降のcommit・未commit・未追跡を選び、mainだけが進んだ変更を除外する', async () => {
  await installedFixture(
    {
      ...files,
      '.rein/config.json': JSON.stringify({
        ...config,
        dependencies: [{ inputs: ['untracked.json'], tests: ['test/b.test.ts'] }],
      }),
      'src/committed.ts': 'export const value = 1;\n',
      'src/main-only.ts': 'export const value = 1;\n',
      'test/committed.test.ts': `${header}test('committed', async () => expect((await import(['..', 'src', 'committed.ts'].join('/'))).value).toBeGreaterThan(0));\n`,
      'test/main-only.test.ts': `${header}test('main-only', async () => expect((await import(['..', 'src', 'main-only.ts'].join('/'))).value).toBeGreaterThan(0));\n`,
    },
    async (f) => {
      git(f.repo, 'switch', '-c', 'work');
      await writeFile(join(f.repo, 'src/committed.ts'), 'export const value = 2;\n');
      commitFixture(f.repo, 'work commit');
      git(f.repo, 'switch', 'main');
      await writeFile(join(f.repo, 'src/main-only.ts'), 'export const value = 2;\n');
      commitFixture(f.repo, 'main advances');
      git(f.repo, 'switch', 'work');
      expectSuccess(run(f, ['run', 'check:affected']));
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
      await writeFile(join(f.repo, 'untracked.json'), '{}\n');
      const selected = expectSuccess(run(f, ['run', 'check:affected']));
      expectPartialQuality(
        selected,
        3,
        [bunPassedLine('committed'), bunPassedLine('a'), bunPassedLine('b')],
        [bunPassedLine('main-only')],
      );
    },
  );
});

test('作業用ディレクトリの変更も未知入力として全qualityを選ぶ', async () => {
  await configuredFixture(async (f) => {
    await recordEveryQuality(f, 'quality全件の理由: 未追跡: seed.txt', {});
    await mkdir(join(f.repo, '.claude/workspace/plan'), { recursive: true });
    await writeFile(join(f.repo, '.claude/workspace/plan/state.json'), 'draft\n');
    await mkdir(join(f.repo, 'docs/issues'), { recursive: true });
    await writeFile(join(f.repo, 'docs/issues/draft.md'), 'draft\n');
    await mkdir(join(f.repo, '.issue-drafts'));
    await writeFile(join(f.repo, '.issue-drafts/451.md'), 'draft\n');
    const result = expectSuccess(run(f, ['run', 'check:affected']));
    expect(result.stdout.split('\n')).toContain(
      'quality全件の理由: 未追跡: .claude/workspace/plan/state.json, .issue-drafts/451.md, docs/issues/draft.md',
    );
    expect(result.output).toContain('quality選択: 2');
    expect(result.output).toContain(bunPassedLine('a'));
    expect(result.output).toContain(bunPassedLine('b'));
  });
});

function lineStartingWith(output: string, prefix: string) {
  return output.split('\n').find((line) => line.startsWith(prefix));
}

test('REIN_FULL=1なら、依存記録が無くpackage.jsonを変えていても、全件の理由をREIN_FULLの指定だけにして全qualityを実行し、テストへ変数を渡さない', async () => {
  await installedFixture(
    {
      ...selection,
      'test/env.test.ts': `${header}test('env', () => console.log('REIN_FULL_IN_TEST=' + String(process.env.REIN_FULL)));\n`,
    },
    async (f) => {
      await appendFile(join(f.repo, 'package.json'), '\n');
      expect(existsSync(internalRecordFile(f.repo))).toBe(false);
      const result = expectSuccess(run(f, ['run', 'check:affected'], { REIN_FULL: '1' }));
      expect(fullReasonLine(result.output)).toBe(fullReason);
      expectOutputToContain(
        result,
        'IMPORT_RAN',
        'FILE_RAN',
        'UNRELATED_RAN',
        'REIN_FULL_IN_TEST=undefined',
        'quality選択: 4件',
      );
      expect(lineStartingWith(result.output, '実行: ')).toContain(
        '再実行: REIN_FULL=1 bun run check:affected',
      );

      const based = expectSuccess(
        run(f, ['run', 'check:affected'], { REIN_FULL: '1', REIN_BASE: 'HEAD' }),
      );
      expect(fullReasonLine(based.output)).toBe(fullReason);
      expect(lineStartingWith(based.output, '実行: ')).toContain(
        '再実行: REIN_FULL=1 REIN_BASE=HEAD bun run check:affected',
      );
    },
  );
}, 60000);

test('変更なしでもassuranceだけの変更でも、REIN_FULL=1ならqualityだけを全件実行する', async () => {
  await installedFixture(cliFiles, async (f) => {
    const checkFull = () => {
      const result = expectSuccess(run(f, ['run', 'check:affected'], { REIN_FULL: '1' }));
      expect(fullReasonLine(result.output)).toBe(fullReason);
      expectOutputToContain(result, 'QUALITY_A', 'QUALITY_B', 'quality選択: 2件');
      expect(result.output).not.toContain('ASSURANCE_RAN');
    };
    checkFull();
    await appendFile(join(f.repo, 'test/assurance.test.ts'), '\n');
    checkFull();
  });
}, 60000);

test('REIN_FULLの不正値は収集前に拒否し、空白だけなら部分選択する', async () => {
  await selectionFixture(async (f) => {
    await recordEveryQuality(f, 'quality全件の理由: 未追跡: seed.txt');
    await writeFile(join(f.repo, 'src/imported.ts'), 'export const value = 2;\n');
    for (const value of ['true', '0', 'yes']) {
      const result = expectFailure(run(f, ['run', 'check:affected'], { REIN_FULL: value }));
      expect(result.output).toContain(`REIN_FULLに指定できる値は1だけです: ${value}`);
      expect(result.output).not.toMatch(/収集: |IMPORT_RAN|FILE_RAN|UNRELATED_RAN/);
    }
    for (const value of ['', '  ']) {
      const result = expectSuccess(run(f, ['run', 'check:affected'], { REIN_FULL: value }));
      expect(result.output).toContain('IMPORT_RAN');
      expect(result.output).toContain('quality選択: 1');
      expectNoUnrelated(result.output);
    }
  });
}, 60000);
