import { expectOutputToContain, expectOutputNotToContain } from './support/command-output.ts';
import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  baseEnv,
  files,
  fixture,
  installed,
  installedFixture,
  run,
  type Fixture,
} from './support/rein-batch.ts';
import { mutatorVersion, useGeneratedSkill } from './support/rein-skill.ts';
import { isStringArray } from './support/json.ts';
import { commitFixture, git } from './support/runner-affected.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';

useGeneratedSkill();

const argsPrintingCommandSource =
  "console.log('ARGS:' + JSON.stringify(process.argv.slice(2))); process.exit(Number(process.env.RECORD_EXIT ?? 0));\n";

const changedFiles = {
  ...files,
  'package.json': JSON.stringify({
    private: true,
    type: 'module',
    packageManager: 'bun@1.4.4',
    devDependencies: { '@mizchi/mutator': mutatorVersion },
    scripts: {
      check: 'bun test ./test',
      'lint:feedback':
        'bun scripts/rein/runtime.mjs changed --ext .ts,.tsx -- bun tools/record-args.ts --max-warnings 0',
      'feedback:both': 'bun run check:affected && bun run lint:feedback',
      'lint:head':
        'bun scripts/rein/runtime.mjs changed --base HEAD --ext .tsx -- bun tools/record-args.ts',
    },
  }),
  'tools/record-args.ts': argsPrintingCommandSource,
  'src/removed.ts': 'export const removed = 1;\n',
  'src/renamed.ts': 'export const renamed = 1;\n',
  'src/Case.ts': 'export const cased = 1;\n',
  'docs/guide.md': '# guide\n',
};

async function write(f: Fixture, path: string, body: string) {
  await mkdir(dirname(join(f.repo, path)), { recursive: true });
  await writeFile(join(f.repo, path), body);
}

function executedArgs(output: string): string[] | undefined {
  const line = output.split('\n').find((text) => text.startsWith('ARGS:'));
  if (line === undefined) {
    return undefined;
  }
  const args: unknown = JSON.parse(line.slice('ARGS:'.length));
  assert(isStringArray(args), line);
  return args;
}

const uncommittedTypeScriptPaths = [
  './-notes.ts',
  'src/case.ts',
  'src/input.ts',
  'src/moved.ts',
  'src/新しい file.ts',
];

function changed(f: Fixture, args: string[], env: NodeJS.ProcessEnv = {}) {
  return run(
    f,
    [
      'scripts/rein/runtime.mjs',
      'changed',
      ...args,
      '--',
      process.execPath,
      'tools/record-args.ts',
    ],
    env,
  );
}

async function installOnMainThenChangeWorkBranchInEveryWay(f: Fixture) {
  installed(f);
  git(f.repo, 'checkout', '-b', 'work');
  await write(f, 'src/committed.ts', 'export const committed = 1;\n');
  commitFixture(f.repo, 'committed');
  git(f.repo, 'checkout', '-q', 'main');
  await write(f, 'src/main-only.ts', 'export const mainOnly = 1;\n');
  commitFixture(f.repo, 'main only');
  git(f.repo, 'checkout', '-q', 'work');
  await write(f, 'src/staged.tsx', 'export const staged = 1;\n');
  git(f.repo, 'add', 'src/staged.tsx');
  await write(f, 'src/input.ts', 'export const value = 2;\n');
  await write(f, 'src/新しい file.ts', 'export const untracked = 1;\n');
  await write(f, 'docs/guide.md', '# changed\n');
  await rm(join(f.repo, 'src/removed.ts'));
  git(f.repo, 'mv', 'src/renamed.ts', 'src/moved.ts');
  const caseOnlyRename = {
    oldPathStillResolvingOnCaseInsensitiveFilesystems: 'src/Case.ts',
    newPath: 'src/case.ts',
  };
  git(
    f.repo,
    'mv',
    caseOnlyRename.oldPathStillResolvingOnCaseInsensitiveFilesystems,
    caseOnlyRename.newPath,
  );
  await write(f, '-notes.ts', 'export const notes = 1;\n');
  const nonFilePathsGitReportsAsChanged = {
    brokenSymlink: 'src/broken.ts',
    symlinkToDirectory: 'src/linked.ts',
  };
  await symlink('missing.ts', join(f.repo, nonFilePathsGitReportsAsChanged.brokenSymlink));
  await symlink('../docs', join(f.repo, nonFilePathsGitReportsAsChanged.symlinkToDirectory));
}

test('分岐点以降に変更した実在するファイルを、指定したコマンドの引数に足して実行する', async () => {
  await fixture(changedFiles, async (f) => {
    await installOnMainThenChangeWorkBranchInEveryWay(f);
    const launchedWithoutPackageScript = expectSuccess(changed(f, []));
    const dashNamePrefixedSoCommandDoesNotReadItAsOption = './-notes.ts';
    const pathWithSpaceAndNonAsciiAsOneArgument = 'src/新しい file.ts';
    const existingChangedPathsSortedByName = [
      dashNamePrefixedSoCommandDoesNotReadItAsOption,
      'docs/guide.md',
      'src/case.ts',
      'src/committed.ts',
      'src/input.ts',
      'src/moved.ts',
      'src/staged.tsx',
      pathWithSpaceAndNonAsciiAsOneArgument,
    ];
    expect(
      executedArgs(launchedWithoutPackageScript.output),
      launchedWithoutPackageScript.output,
    ).toEqual(existingChangedPathsSortedByName);
    expectOutputToContain(launchedWithoutPackageScript, '再実行: bun ', 'runtime.mjs changed -- ');
    expectOutputNotToContain(launchedWithoutPackageScript, '再実行: bun run', '比較元:');
  });
}, 60000);

test('--extで拡張子を絞り、package scriptから呼んでも同じファイルを渡す', async () => {
  await fixture(changedFiles, async (f) => {
    await installOnMainThenChangeWorkBranchInEveryWay(f);
    const withoutLeadingDot = expectSuccess(changed(f, ['--ext', 'tsx']));
    expect(executedArgs(withoutLeadingDot.output), withoutLeadingDot.output).toEqual([
      'src/staged.tsx',
    ]);
    const assigned = expectSuccess(changed(f, ['--ext=.tsx']));
    expect(executedArgs(assigned.output), assigned.output).toEqual(['src/staged.tsx']);
    const withTwoExtOptions = expectSuccess(changed(f, ['--ext', '.md', '--ext', '.tsx']));
    expect(executedArgs(withTwoExtOptions.output), withTwoExtOptions.output).toEqual([
      'docs/guide.md',
      'src/staged.tsx',
    ]);

    const script = expectSuccess(run(f, ['run', 'lint:feedback']));
    const commandArgsWrittenInScript = ['--max-warnings', '0'];
    expect(executedArgs(script.output), script.output).toEqual([
      ...commandArgsWrittenInScript,
      './-notes.ts',
      'src/case.ts',
      'src/committed.ts',
      'src/input.ts',
      'src/moved.ts',
      'src/staged.tsx',
      'src/新しい file.ts',
    ]);
    expect(script.output).toContain('再実行: bun run lint:feedback');
  });
}, 60000);

test('Vitestのrepoと同じく実行部をNode.jsで起動しても、変更したファイルをコマンドへ渡す', async () => {
  await fixture(changedFiles, async (f) => {
    await installOnMainThenChangeWorkBranchInEveryWay(f);
    const result = spawnSync(
      'node',
      [
        'scripts/rein/runtime.mjs',
        'changed',
        '--ext',
        '.tsx',
        '--',
        process.execPath,
        'tools/record-args.ts',
      ],
      { cwd: f.repo, encoding: 'utf8', timeout: 30000, env: baseEnv(f) },
    );
    const output = result.stdout + result.stderr;
    expect(result.status, output).toBe(0);
    expect(executedArgs(output), output).toEqual(['src/staged.tsx']);

    const changedParsedByNodeParseArgs = (options: string[]) => {
      const spawned = spawnSync(
        'node',
        [
          'scripts/rein/runtime.mjs',
          'changed',
          ...options,
          '--',
          process.execPath,
          'tools/record-args.ts',
        ],
        { cwd: f.repo, encoding: 'utf8', timeout: 30000, env: baseEnv(f) },
      );
      return { code: spawned.status, output: spawned.stdout + spawned.stderr };
    };
    const overridden = expectSuccess(
      changedParsedByNodeParseArgs(['--base', 'HEAD', '--ext', '.ts']),
    );
    expect(overridden.output).toContain('比較元: HEAD（実行時の指定）');
    expect(executedArgs(overridden.output), overridden.output).toEqual(uncommittedTypeScriptPaths);
    const valueless = expectFailure(changedParsedByNodeParseArgs(['--base']));
    expect(valueless.output).toContain('--baseには参照を指定してください: --base');
    expect(executedArgs(valueless.output), valueless.output).toBeUndefined();
  });
}, 60000);

test('変更したファイルが21件以上なら、実行の表示には先頭の20件と残りの件数を並べる', async () => {
  await installedFixture(changedFiles, async (f) => {
    const names = Array.from(
      { length: 25 },
      (_, index) => `many/${String(index).padStart(2, '0')}.ts`,
    );
    await mkdir(join(f.repo, 'many'));
    await Promise.all(names.map((name) => writeFile(join(f.repo, name), '')));
    const result = expectSuccess(changed(f, ['--ext', '.ts']));
    expect(result.output).toContain('many/19.ts …ほか5件; 再実行: ');
    expect(result.output).not.toContain('many/20.ts …');
  });
}, 60000);

test('パスの長さの合計が1回に渡せる上限を超えれば、分けて実行し、すべてのファイルを順に1回ずつ渡す', async () => {
  await installedFixture(changedFiles, async (f) => {
    const countWhoseTotalPathBytesExceedThe100kLimitPerRun = 3000;
    const names = Array.from(
      { length: countWhoseTotalPathBytesExceedThe100kLimitPerRun },
      (_, index) => `generated/${String(index).padStart(4, '0')}-${'x'.repeat(40)}.ts`,
    );
    await mkdir(join(f.repo, 'generated'));
    await Promise.all(names.map((name) => writeFile(join(f.repo, name), '')));
    const result = expectSuccess(changed(f, ['--ext', '.ts']));
    const runs = result.output
      .split('\n')
      .filter((line) => line.startsWith('ARGS:'))
      .map((line) => executedArgs(line) ?? []);
    expect(runs.length).toBeGreaterThan(1);
    expect(runs.flat()).toEqual(names);
    const executionDisplayLines = result.output
      .split('\n')
      .filter((line) => line.startsWith('実行: '));
    expect(executionDisplayLines).toHaveLength(runs.length);
  });
}, 60000);

test('対象のファイルが0件なら、コマンドを実行せず終了0にする', async () => {
  await installedFixture(changedFiles, async (f) => {
    const clean = expectSuccess(changed(f, []));
    expect(executedArgs(clean.output), clean.output).toBeUndefined();
    expect(clean.output).toContain('変更したファイルがありません。コマンドを実行しません');
    const unspecifiedBaseShownBecauseNothingIsTargeted = '比較元: main（.rein.jsonのbase）\n';
    expect(clean.output).toContain(unspecifiedBaseShownBecauseNothingIsTargeted);

    const withBaseAppendedAfterScriptName = run(f, [
      'scripts/rein/runtime.mjs',
      'changed',
      '--',
      process.execPath,
      'tools/record-args.ts',
      '--base',
      'HEAD',
    ]);
    expect(withBaseAppendedAfterScriptName.code, withBaseAppendedAfterScriptName.output).toBe(0);
    expect(
      executedArgs(withBaseAppendedAfterScriptName.output),
      withBaseAppendedAfterScriptName.output,
    ).toBeUndefined();
    expect(withBaseAppendedAfterScriptName.output).toContain(
      unspecifiedBaseShownBecauseNothingIsTargeted,
    );

    await write(f, 'docs/guide.md', '# changed\n');
    const withOnlyChangesOutsideExt = expectSuccess(changed(f, ['--ext', '.ts']));
    expect(
      executedArgs(withOnlyChangesOutsideExt.output),
      withOnlyChangesOutsideExt.output,
    ).toBeUndefined();
    expect(withOnlyChangesOutsideExt.output).toContain(
      '変更したファイルがありません。コマンドを実行しません',
    );
  });
}, 60000);

test('--baseで比較元を指定すれば、その実行だけ、指定した参照からの変更を渡す', async () => {
  await fixture(changedFiles, async (f) => {
    await installOnMainThenChangeWorkBranchInEveryWay(f);
    const uncommitted = [
      './-notes.ts',
      'docs/guide.md',
      'src/case.ts',
      'src/input.ts',
      'src/moved.ts',
      'src/staged.tsx',
      'src/新しい file.ts',
    ];
    const overridden = expectSuccess(changed(f, ['--base', 'HEAD']));
    expect(executedArgs(overridden.output), overridden.output).toEqual(uncommitted);
    expect(overridden.output).toContain('比較元: HEAD（実行時の指定）');
    const launchedCommandShownAsRerunKeepingSameBase = 'runtime.mjs changed --base HEAD -- ';
    expect(overridden.output).toContain(launchedCommandShownAsRerunKeepingSameBase);
    const assigned = expectSuccess(changed(f, ['--base=HEAD']));
    expect(executedArgs(assigned.output), assigned.output).toEqual(uncommitted);
    const envOfShellStartedFromScriptNotCallingChanged = { npm_lifecycle_event: 'check' };
    const inherited = expectSuccess(
      changed(f, ['--base', 'HEAD'], envOfShellStartedFromScriptNotCallingChanged),
    );
    expect(inherited.output).toContain(launchedCommandShownAsRerunKeepingSameBase);
    expect(inherited.output).not.toContain('再実行: bun run');
    const usingLastOfTwoBaseOptions = expectSuccess(
      changed(f, ['--base', 'no-such-ref', '--base', 'HEAD']),
    );
    expect(
      executedArgs(usingLastOfTwoBaseOptions.output),
      usingLastOfTwoBaseOptions.output,
    ).toEqual(uncommitted);

    const narrowed = expectSuccess(changed(f, ['--ext', '.ts', '--base', 'HEAD']));
    expect(executedArgs(narrowed.output), narrowed.output).toEqual(uncommittedTypeScriptPaths);

    const fromScriptWritingBase = expectSuccess(run(f, ['run', 'lint:head']));
    expect(executedArgs(fromScriptWritingBase.output), fromScriptWritingBase.output).toEqual([
      'src/staged.tsx',
    ]);
    const rerunByScriptNameKeepingBaseWrittenInScript = '再実行: bun run lint:head';
    expect(fromScriptWritingBase.output).toContain(rerunByScriptNameKeepingBaseWrittenInScript);

    const withBaseAfterDoubleDashAsCommandArg = run(f, [
      'scripts/rein/runtime.mjs',
      'changed',
      '--ext',
      '.ts',
      '--',
      process.execPath,
      'tools/record-args.ts',
      '--base',
      'no-such-ref',
    ]);
    expect(
      withBaseAfterDoubleDashAsCommandArg.code,
      withBaseAfterDoubleDashAsCommandArg.output,
    ).toBe(0);
    expect(
      executedArgs(withBaseAfterDoubleDashAsCommandArg.output),
      withBaseAfterDoubleDashAsCommandArg.output,
    ).toEqual([
      '--base',
      'no-such-ref',
      './-notes.ts',
      'src/case.ts',
      'src/committed.ts',
      'src/input.ts',
      'src/moved.ts',
      'src/新しい file.ts',
    ]);
    expect(withBaseAfterDoubleDashAsCommandArg.output).not.toContain('比較元:');
  });
}, 60000);

test('.rein.jsonのbaseより、--baseに指定した参照を比較元にする', async () => {
  await installedFixture(changedFiles, async (f) => {
    const path = join(f.repo, '.rein.json');
    const config: unknown = JSON.parse(await readFile(path, 'utf8'));
    assert(typeof config === 'object' && config !== null);
    await writeFile(path, JSON.stringify({ ...config, base: 'no-such-ref' }));
    await write(f, 'src/input.ts', 'export const value = 2;\n');
    const configured = expectFailure(changed(f, ['--ext', '.ts']));
    expect(configured.output).toContain(
      '.rein.jsonのbaseをGitのcommitとして読めません: no-such-ref',
    );
    const overridden = expectSuccess(changed(f, ['--ext', '.ts', '--base', 'HEAD']));
    expect(executedArgs(overridden.output), overridden.output).toEqual(['src/input.ts']);
  });
}, 60000);

test('REIN_BASEで比較元を指定すれば、changedはその参照からの変更を渡す', async () => {
  await fixture(changedFiles, async (f) => {
    await installOnMainThenChangeWorkBranchInEveryWay(f);
    const specified = expectSuccess(changed(f, ['--ext', '.ts'], { REIN_BASE: 'HEAD' }));
    expect(executedArgs(specified.output), specified.output).toEqual(uncommittedTypeScriptPaths);
    expect(specified.output).toContain('比較元: HEAD（REIN_BASEの指定）');
    const rerunGuidanceKeepingSameBase = /再実行: REIN_BASE=HEAD bun \S+runtime\.mjs changed /;
    expect(specified.output).toMatch(rerunGuidanceKeepingSameBase);

    const script = expectSuccess(run(f, ['run', 'lint:feedback'], { REIN_BASE: 'HEAD' }));
    expect(script.output).toContain('再実行: REIN_BASE=HEAD bun run lint:feedback');

    const baseOptionOverridingReinBase = changed(f, ['--ext', '.tsx', '--base', 'HEAD'], {
      REIN_BASE: 'no-such-ref',
    });
    expect(baseOptionOverridingReinBase.code, baseOptionOverridingReinBase.output).toBe(0);
    expect(
      executedArgs(baseOptionOverridingReinBase.output),
      baseOptionOverridingReinBase.output,
    ).toEqual(['src/staged.tsx']);
    expect(baseOptionOverridingReinBase.output).toContain('比較元: HEAD（実行時の指定）');
    const rerunGuidanceCarryingUnusedReinBase = '再実行: REIN_BASE=';
    expect(baseOptionOverridingReinBase.output).not.toContain(rerunGuidanceCarryingUnusedReinBase);

    const withSpacePaddedReinBase = expectSuccess(
      changed(f, ['--ext', '.tsx'], { REIN_BASE: ' HEAD ' }),
    );
    expect(withSpacePaddedReinBase.output).toContain('比較元: HEAD（REIN_BASEの指定）');

    const inherited = run(
      f,
      [
        'scripts/rein/runtime.mjs',
        'changed',
        '--ext',
        '.tsx',
        '--',
        '/bin/sh',
        '-c',
        'echo "INHERITED=${REIN_BASE-none}"',
      ],
      { REIN_BASE: 'HEAD' },
    );
    expect(inherited.code, inherited.output).toBe(0);
    expect(
      inherited.output,
      'REIN_BASEはこの実行の比較元である。入れ子の実行が別のrepoで同じ参照を読まないよう、起動するコマンドへ引き継がない',
    ).toContain('INHERITED=none');
  });
}, 60000);

for (const { value, diagnostic } of [
  { value: '', diagnostic: 'REIN_BASEには参照を指定してください' },
  {
    value: 'no-such-ref',
    diagnostic: 'REIN_BASEに指定した参照をGitのcommitとして読めません: no-such-ref',
  },
]) {
  test(`REIN_BASEが「${value}」なら、changedはコマンドを実行せず、診断を表示して非ゼロ終了する`, async () => {
    await installedFixture(changedFiles, async (f) => {
      await write(f, 'src/input.ts', 'export const value = 2;\n');
      const result = expectFailure(changed(f, [], { REIN_BASE: value }));
      expect(executedArgs(result.output), result.output).toBeUndefined();
      expect(result.output).toContain(diagnostic);
    });
  }, 60000);
}

test('REIN_BASEを付けて起動したscriptの中のcheck:affectedとchangedは、同じ参照を比較元にする', async () => {
  await installedFixture(changedFiles, async (f) => {
    git(f.repo, 'checkout', '-b', 'work');
    await write(f, 'src/committed.ts', 'export const committed = 1;\n');
    commitFixture(f.repo, 'committed');
    await write(f, 'src/input.ts', 'export const value = 2;\n');
    const result = expectSuccess(run(f, ['run', 'feedback:both'], { REIN_BASE: 'HEAD' }));
    expect(result.output.match(/^比較元: HEAD（REIN_BASEの指定）$/gm)).toHaveLength(2);
    expect(result.output, 'commitした変更は、どちらの操作の対象にもならない').not.toContain(
      'src/committed.ts',
    );
    expect(executedArgs(result.output), result.output).toEqual([
      '--max-warnings',
      '0',
      'src/input.ts',
    ]);
  });
}, 60000);

test('--baseに指定した参照から変更がなければ、commitした変更があってもコマンドを実行せず、どの比較元で0件だったかを表示する', async () => {
  await installedFixture(changedFiles, async (f) => {
    git(f.repo, 'checkout', '-b', 'work');
    await write(f, 'src/committed.ts', 'export const committed = 1;\n');
    commitFixture(f.repo, 'committed');
    const result = expectSuccess(changed(f, ['--base', 'HEAD']));
    expect(executedArgs(result.output), result.output).toBeUndefined();
    expect(result.output).toContain('比較元: HEAD（実行時の指定）');
    expect(result.output).toContain('変更したファイルがありません。コマンドを実行しません');
  });
}, 60000);

test('--baseに指定した参照をcommitとして読めなければ、コマンドを実行せず、参照を示して非ゼロ終了する', async () => {
  await installedFixture(changedFiles, async (f) => {
    await write(f, 'src/input.ts', 'export const value = 2;\n');
    const result = expectFailure(changed(f, ['--base', 'no-such-ref']));
    expect(executedArgs(result.output), result.output).toBeUndefined();
    expect(result.output).toContain(
      '--baseに指定した参照をGitのcommitとして読めません: no-such-ref',
    );
  });
}, 60000);

test('--baseに指定した参照とHEADに分岐点がなければ、コマンドを実行せず、参照を示して非ゼロ終了する', async () => {
  await installedFixture(changedFiles, async (f) => {
    const branchSharingNoHistoryAsInShallowClone = 'unrelated';
    git(f.repo, 'checkout', '-q', '--orphan', branchSharingNoHistoryAsInShallowClone);
    commitFixture(f.repo, 'unrelated');
    git(f.repo, 'checkout', '-q', 'main');
    await write(f, 'src/input.ts', 'export const value = 2;\n');
    const result = expectFailure(changed(f, ['--base', branchSharingNoHistoryAsInShallowClone]));
    expect(executedArgs(result.output), result.output).toBeUndefined();
    expect(result.output).toContain(
      '--baseに指定した参照とHEADの分岐点を求められません: unrelated',
    );
    const specified = expectFailure(
      changed(f, [], { REIN_BASE: branchSharingNoHistoryAsInShallowClone }),
    );
    expect(executedArgs(specified.output), specified.output).toBeUndefined();
    expect(specified.output).toContain(
      'REIN_BASEに指定した参照とHEADの分岐点を求められません: unrelated',
    );
  });
}, 60000);

test('lintとformatのscriptがあっても、起動したscriptの名前を再実行として案内する', async () => {
  const scriptNamedAfterChangedOperationButUnrelatedToHelper = {
    'check:changed': 'echo unrelated',
  };
  const scripts = {
    check: 'bun test ./test',
    'lint:feedback': 'bun scripts/rein/runtime.mjs changed -- bun tools/record-args.ts lint',
    'format:feedback': 'bun scripts/rein/runtime.mjs changed -- bun tools/record-args.ts format',
    ...scriptNamedAfterChangedOperationButUnrelatedToHelper,
    'lint:quoted': 'bun "scripts/rein/runtime.mjs" changed -- bun tools/record-args.ts quoted',
  };
  const both = {
    ...changedFiles,
    'package.json': JSON.stringify({
      private: true,
      type: 'module',
      packageManager: 'bun@1.4.4',
      scripts,
      devDependencies: { '@mizchi/mutator': mutatorVersion },
    }),
  };
  await installedFixture(both, async (f) => {
    await write(f, 'src/input.ts', 'export const value = 2;\n');
    const format = expectSuccess(run(f, ['run', 'format:feedback']));
    expect(executedArgs(format.output), format.output).toEqual(['format', 'src/input.ts']);
    expect(format.output).toContain('再実行: bun run format:feedback');
    const quoted = expectSuccess(run(f, ['run', 'lint:quoted']));
    expect(quoted.output).toContain('再実行: bun run lint:quoted');

    const argWithSpaceToBeQuoted = 'two words';
    const launchedWithoutPackageScript = run(f, [
      'scripts/rein/runtime.mjs',
      'changed',
      '--',
      process.execPath,
      'tools/record-args.ts',
      argWithSpaceToBeQuoted,
    ]);
    expect(launchedWithoutPackageScript.code, launchedWithoutPackageScript.output).toBe(0);
    expect(launchedWithoutPackageScript.output).toMatch(
      /再実行: bun \S+runtime\.mjs changed -- \S+ tools\/record-args\.ts 'two words'\n/,
    );
    expect(launchedWithoutPackageScript.output).not.toContain('再実行: bun run');
  });
}, 60000);

test('コマンドが非ゼロ終了したら、その終了コードを表示して非ゼロ終了する', async () => {
  await installedFixture(changedFiles, async (f) => {
    await write(f, 'src/input.ts', 'export const value = 2;\n');
    const result = expectFailure(changed(f, [], { RECORD_EXIT: '3' }));
    expect(executedArgs(result.output), result.output).toEqual(['src/input.ts']);
    const failureReasonLines = result.output.split('\n').filter((line) => line.includes('未完了'));
    expect(failureReasonLines, result.output).toEqual(['rein未完了: 検査失敗または取消: 3']);
  });
}, 60000);

const extMatchingNoPathIsNotSuccessWithZeroTargets =
  'どのパスにも当たらない拡張子の指定を、対象0件の成功にしない';

for (const { args, diagnostic, because } of [
  {
    args: ['changed'],
    diagnostic:
      'changedは「changed [--ext <拡張子>] [--base <参照>] [--git-root] -- <コマンド>」の形で呼びます',
  },
  {
    args: ['changed', '--ext', '.ts', '--'],
    diagnostic:
      'changedは「changed [--ext <拡張子>] [--base <参照>] [--git-root] -- <コマンド>」の形で呼びます',
  },
  {
    args: ['changed', '--ext', '--', 'true'],
    diagnostic: 'changedの指定は--ext <拡張子>と--base <参照>と--git-rootだけです: --ext',
  },
  {
    args: ['changed', '--all', '--', 'true'],
    diagnostic: 'changedの指定は--ext <拡張子>と--base <参照>と--git-rootだけです: --all',
  },
  {
    args: ['changed', '--git-root=yes', '--', 'true'],
    diagnostic: 'changedの指定は--ext <拡張子>と--base <参照>と--git-rootだけです: --git-root=yes',
  },
  {
    args: ['changed', '--base', '--', 'true'],
    diagnostic: '--baseには参照を指定してください: --base',
  },
  {
    args: ['changed', '--base', '--ext', '.ts', '--', 'true'],
    diagnostic: '--baseには参照を指定してください: --base --ext .ts',
  },
  {
    args: ['changed', '--base', 'HEAD', '--ext', '--', 'true'],
    diagnostic:
      'changedの指定は--ext <拡張子>と--base <参照>と--git-rootだけです: --base HEAD --ext',
    because: '--extの値がないときは、--baseがあっても--baseの診断にしない',
  },
  {
    args: ['changed', '--base=', '--', 'true'],
    diagnostic: '--baseには参照を指定してください: --base=',
  },
  {
    args: ['changed', '--ext', ',', '--', 'true'],
    diagnostic: '--extには拡張子をカンマ区切りで指定してください: ,',
    because: extMatchingNoPathIsNotSuccessWithZeroTargets,
  },
  {
    args: ['changed', '--ext', '*.ts', '--', 'true'],
    diagnostic: '--extには拡張子をカンマ区切りで指定してください: *.ts',
    because: extMatchingNoPathIsNotSuccessWithZeroTargets,
  },
  {
    args: ['changed', '--ext', 'ts tsx', '--', 'true'],
    diagnostic: '--extには拡張子をカンマ区切りで指定してください: ts tsx',
    because: extMatchingNoPathIsNotSuccessWithZeroTargets,
  },
]) {
  const reason = because === undefined ? '' : `。${because}`;
  test(`changedの引数が「${args.slice(1).join(' ')}」なら、診断を表示して止まる${reason}`, async () => {
    await installedFixture(changedFiles, async (f) => {
      await write(f, 'src/input.ts', 'export const value = 2;\n');
      const result = expectFailure(run(f, ['scripts/rein/runtime.mjs', ...args]));
      expect(result.output).toContain(diagnostic);
    });
  }, 60000);
}
