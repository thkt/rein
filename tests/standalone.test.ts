import * as fc from 'fast-check';
import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';

import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { errorMessage, hasErrorCode, versionAtLeast } from '../src/values.ts';
import { isRecord } from './support/json.ts';
import {
  mutatorVersion,
  pluginManifest,
  pluginSkills,
  skillDirectories,
  skillSetup as setup,
} from './support/rein-skill.ts';
import { applyFeedback, files, fixture, run, snapshot } from './support/rein-batch.ts';
import { envWithoutOuterRecorder, commitFixture, git } from './support/runner-affected.ts';
import type { Fixture } from './support/runner-affected.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

const repoRoot = resolve(import.meta.dir, '..');

function frontmatterName(body: string) {
  const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(body)?.[1] ?? '';
  return /^name:\s*(.+?)\s*$/m.exec(frontmatter)?.[1];
}

test('プラグインのスキルは、ディレクトリごとにSKILL.mdを持ち、frontmatterのnameがディレクトリの名前と一致する', async () => {
  const names = await skillDirectories();
  expect(names).toContain('improve-tests');
  expect(names).toContain('improve-lint');
  expect(names).toContain('setup-rein');
  for (const name of names) {
    const file = join(pluginSkills, name, 'SKILL.md');
    expect(existsSync(file), `${name}/SKILL.md`).toBe(true);
    expect(frontmatterName(await readFile(file, 'utf8')), `${name}/SKILL.md`).toBe(name);
  }
});

test('プラグインのhooks.jsonは、Bashの前と後と失敗の後にsrc/commit-hook.tsを起こし、600秒の時間切れと異常終了でBashを止めるhookを1つずつ持つ', async () => {
  const pluginRoot = join(repoRoot, '.');
  const hooks: unknown = JSON.parse(await readFile(join(pluginRoot, 'hooks/hooks.json'), 'utf8'));
  assert(isRecord(hooks) && isRecord(hooks.hooks));
  expect(Object.keys(hooks.hooks).toSorted()).toEqual([
    'PostToolUse',
    'PostToolUseFailure',
    'PreToolUse',
  ]);
  for (const [event, entries] of Object.entries(hooks.hooks)) {
    assert(Array.isArray(entries) && entries.length === 1 && isRecord(entries[0]), event);
    expect(entries[0].matcher, event).toBe('Bash');
    const commands = entries[0].hooks;
    assert(Array.isArray(commands) && commands.length === 1 && isRecord(commands[0]), event);
    expect(commands[0].type, event).toBe('command');
    expect(commands[0].timeout, event).toBe(600);
    expect(commands[0].onFailure, event).toBe('block');
    const command = String(commands[0].command);
    const scripts = Array.from(command.matchAll(/"\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)"/g), (match) =>
      String(match[1]),
    );
    expect(new Set(scripts), event).toEqual(new Set(['src/commit-hook.ts']));
  }
  expect(existsSync(join(pluginRoot, 'src/commit-hook.ts'))).toBe(true);
});

test('改善スキルの各入口は未導入なら何も書かずに失敗する', async () => {
  const commands: string[] = [];
  for (const skill of ['improve-tests', 'improve-lint']) {
    const body = await readFile(join(pluginSkills, skill, 'SKILL.md'), 'utf8');
    const entries = Array.from(body.matchAll(/`rein improve ([^`]+)`/g), (match) =>
      String(match[1]),
    );
    expect(new Set(entries)).toEqual(
      new Set(skill === 'improve-tests' ? ['local tests', 'start speed'] : ['local lint']),
    );
    commands.push(...entries);
  }
  for (const command of commands) {
    await fixture(files, async (f) => {
      const result = spawnSync(join(repoRoot, 'bin/rein'), ['improve', ...command.split(' ')], {
        cwd: f.repo,
        encoding: 'utf8',
      });
      expect(result.status).toBe(1);
      expect(git(f.repo, 'status', '--porcelain')).toBe('');
    });
  }
});

test('mutationは一覧・鍵指定・比較の使い方を表示する', async () => {
  const usage = spawnSync(process.execPath, [join(setup, '../runtime.ts'), 'mutation'], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: envWithoutOuterRecorder(),
  });
  expect(usage.status).toBe(1);
  const forms = Array.from(usage.stderr.matchAll(/「(mutation [^」]+)」/g), (match) =>
    String(match[1]),
  );
  expect(forms, usage.stderr).toEqual([
    'mutation <モジュール> [--with-assurance]',
    'mutation <モジュール> --key <鍵> [--with-assurance]',
    'mutation <モジュール> --compare <変更前のmutation.json> [--with-assurance]',
  ]);
});

test('このrepoのcheck:feedbackは関連テストへ接続し、全体checkには分類検査を残す', async () => {
  const root = join(import.meta.dir, '..');
  const pkg: unknown = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  assert(isRecord(pkg) && isRecord(pkg.scripts));
  expect(pkg.scripts['check:feedback']).toEndWith('&& bun run check:affected');
  expect(pkg.scripts['check:feedback']).not.toContain('check:classification');
  expect(pkg.scripts.check).toEndWith('bun run check:classification && bun run test');
  expect(pkg.scripts.check).not.toMatch(/check:(feedback|affected)/);
});

test('変更履歴の最新リリースとプラグインとCLIの版が一致する', async () => {
  const changelog = await readFile(join(repoRoot, 'CHANGELOG.md'), 'utf8');
  const latest = changelog.split('\n').find((line) => /^## \d/.test(line));
  const pkg: unknown = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
  expect(pkg).toMatchObject({ version: pluginManifest().version });
  expect(latest).toBe(`## ${pluginManifest().version}`);
});

test('版の比較は数値3組の順に従い、接尾辞を無視して不明な版を拒否する', async () => {
  const part = fc.integer({ min: 0, max: 999 });
  await fc.assert(
    fc.property(part, part, part, part, part, part, (a, b, c, x, y, z) => {
      const minimum = [x, y, z].join('.');
      expect(versionAtLeast([a, b, c].join('.'), minimum)).toBe(
        a * 1_000_000 + b * 1000 + c >= x * 1_000_000 + y * 1000 + z,
      );
      expect(versionAtLeast(minimum + '-canary.1', minimum)).toBe(true);
    }),
    {
      examples: [
        [1, 4, 4, 1, 4, 5],
        [1, 4, 5, 1, 4, 5],
        [1, 10, 0, 1, 4, 5],
        [1, 5, 0, 1, 4, 5],
        [0, 9, 9, 1, 4, 5],
        [2, 0, 0, 1, 4, 5],
      ],
    },
  );
  for (const invalid of [undefined, 'unknown', '1.4']) {
    expect(versionAtLeast(invalid, '1.5.0')).toBe(false);
  }
});

test('別の実行環境で作られたエラーからメッセージとコードを取り出す', () => {
  const error: unknown = runInNewContext("Object.assign(new Error('missing'), { code: 'ENOENT' })");
  expect(errorMessage(error)).toBe('missing');
  expect(hasErrorCode(error, 'ENOENT')).toBe(true);
  expect(
    hasErrorCode(Object.create(Error.prototype, { code: { value: 'ENOENT' } }), 'ENOENT'),
  ).toBe(false);
});

test('Node.jsで起動すると、必要なバージョンと現在のバージョンを示してrepoを変更しない', async () => {
  await fixture(files, async (f) => {
    const result = spawnSync(
      'node',
      [setup, 'apply', '--repo', f.repo, '--feedback-command', 'bun run check:affected'],
      { encoding: 'utf8' },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Bun 1.5.0以上で起動してください（現在: Node.js');
    expect(await snapshot(f.repo)).toEqual(files);
  });
});

test('applyの案内だけで導入し、check:feedbackで失敗と修正を確認できる', async () => {
  const { '.rein/config.json': _config, ...initial } = files;
  await fixture(initial, async (f) => {
    const missing = expectFailure(run(f, [setup, 'apply', '--repo', f.repo]));
    const feedback = /--feedback-command '([^']+)'/.exec(missing.stderr)?.[1];
    assert(feedback !== undefined, missing.stderr);
    const result = expectFailure(applyFeedback(f, feedback));
    expect(result.output).toContain('.rein/config.json');
    expect(result.output).not.toContain('ENOENT');
    expect(git(f.repo, 'status', '--porcelain')).toBe('');
    const example = result.output.split('\n').find((line) => line.startsWith('{'));
    assert(example !== undefined);
    expect(JSON.parse(example)).toEqual({
      runner: 'bun',
      testGlobs: ['**/*.test.ts'],
      mutation: false,
    });
    await Bun.write(join(f.repo, '.rein/config.json'), example);
    expectSuccess(applyFeedback(f, feedback));
    const classified = expectSuccess(run(f, ['run', 'check:classification', '--json']));
    expect(JSON.parse(classified.stdout)).toMatchObject({
      quality: ['test/a.test.ts', 'test/b.test.ts'],
    });
    commitFixture(f.repo, 'rein');
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 0;\n');
    const failed = expectFailure(run(f, ['run', 'check:feedback']));
    expect(failed.output).toContain('(fail) a');
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
    const fixed = expectSuccess(run(f, ['run', 'check:feedback']));
    expect(fixed.output).toContain('(pass) a');
  });
});

function setupHelp(...args: string[]) {
  const result = spawnSync(process.execPath, [setup, ...args], { encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe('');
  return result.stdout;
}

test('セットアップのヘルプは--help・-h・apply --helpのどれでもrepo不要で同じ操作と引数を示す', () => {
  const usage = setupHelp('--help');
  expect(setupHelp('-h')).toBe(usage);
  expect(setupHelp('apply', '--help')).toBe(usage);
  expect(usage).toStartWith('使い方: rein setup <操作> --repo ');
  expect(usage).toMatch(/^  inspect /m);
  expect(usage).toMatch(/^  install /m);
  expect(usage).toMatch(/^  apply /m);
  expect(usage).toMatch(/^  compare-tests /m);
  expect(usage).toMatch(/^  test-targets /m);
  expect(usage).toContain('--package <oxlint|oxfmt|fallow>@<バージョン>');
  expect(usage).toContain('--feedback-command <check:feedbackに設定する診断用コマンド>');
});

test('inspectは比較元の候補を既定ブランチから示し、決められなければnullと、決められない理由を返す', async () => {
  await fixture(files, async (f) => {
    const inspect = (): unknown => {
      const result = expectSuccess(run(f, [setup, 'inspect', '--repo', f.repo]));
      return JSON.parse(result.stdout);
    };
    git(f.repo, 'checkout', '-b', 'work');
    git(f.repo, 'branch', '-D', 'main');
    expect(inspect()).toMatchObject({
      base: null,
      diagnostics: ['比較元を決められません。origin/HEADがなく、mainもmasterもありません'],
    });
    git(f.repo, 'branch', 'master');
    expect(inspect()).toMatchObject({ base: 'master', diagnostics: [] });
    git(f.repo, 'branch', 'main');
    expect(inspect()).toMatchObject({
      base: null,
      diagnostics: ['比較元を決められません。mainとmasterの両方があります'],
    });
    git(f.repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(f.repo, 'update-ref', 'refs/remotes/origin/master', 'HEAD');
    expect(inspect()).toMatchObject({
      base: null,
      diagnostics: ['比較元を決められません。origin/mainとorigin/masterの両方があります'],
    });
    git(f.repo, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD');
    git(f.repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
    expect(inspect()).toMatchObject({ base: 'origin/trunk', diagnostics: [] });
    git(f.repo, 'branch', 'origin/trunk');
    expect(inspect()).toMatchObject({ base: 'origin/trunk', diagnostics: [] });
    git(f.repo, 'update-ref', '-d', 'refs/remotes/origin/trunk');
    expect(inspect()).toMatchObject({
      base: null,
      diagnostics: ['比較元を決められません。origin/HEADの指す先のorigin/trunkがありません'],
    });
  });
});

const passing = "import { test } from 'bun:test'; test('ok', () => {});\n";
const builtinConfig = { runner: 'bun', base: 'main', testGlobs: ['test/**/*.test.ts'] };
const builtinFiles = {
  'package.json': JSON.stringify({
    private: true,
    type: 'module',
    packageManager: 'bun@1.4.4',
    scripts: { check: 'bun test ./test' },
    devDependencies: { '@mizchi/mutator': mutatorVersion },
  }),
  '.rein/config.json': JSON.stringify(builtinConfig),
  'test/a.test.ts': passing,
  'test/nested/b.test.ts': passing,
  'test/helper.ts': 'export const helper = 1;\n',
  'test/node_modules/pkg/c.test.ts': passing,
  'test/.hidden/d.test.ts': passing,
  'src/e.test.ts': passing,
};

for (const { testGlobs, expected, candidateCount } of [
  {
    testGlobs: ['test/**/*.test.ts', 'test/nested/*_spec.ts', 'test/*.test.ts'],
    expected: ['test/a.test.ts', 'test/nested/b.test.ts', 'test/nested/f_spec.ts'],
    candidateCount: 'quality候補: 3件',
  },
  {
    testGlobs: ['**/*.test.ts', '**/*_spec.ts'],
    expected: ['src/e.test.ts', 'test/a.test.ts', 'test/nested/b.test.ts', 'test/nested/f_spec.ts'],
    candidateCount: 'quality候補: 4件',
  },
  {
    testGlobs: ['test/nested/*.test.ts', 'test/nested/*_spec.ts'],
    expected: ['test/nested/b.test.ts', 'test/nested/f_spec.ts'],
    candidateCount: 'quality候補: 2件',
  },
]) {
  test(`collectを省略すると、testGlobsの探索場所をまとめて調べ、除外ディレクトリを数えない: ${testGlobs.join(', ')}`, async () => {
    await fixture(
      {
        ...builtinFiles,
        '.rein/config.json': JSON.stringify({ ...builtinConfig, testGlobs }),
        'test/nested/f_spec.ts': passing,
      },
      async (f) => {
        expectSuccess(applyFeedback(f, 'bun run check:affected'));
        const classified = expectSuccess(run(f, ['run', 'check:classification', '--json']));
        expect(JSON.parse(classified.stdout)).toEqual({
          all: expected,
          quality: expected,
          assurance: [],
        });
        const affected = expectSuccess(run(f, ['run', 'check:affected']));
        expect(affected.output).toContain(candidateCount);
      },
    );
  });
}

test('collectを省略すると、4つの名前と8つの拡張子のテストを収集する', async () => {
  const extensions = ['cjs', 'cts', 'js', 'jsx', 'mjs', 'mts', 'ts', 'tsx'];
  const paths = ['a.spec', 'a.test', 'a_spec', 'a_test'].flatMap((name) =>
    extensions.map((extension) => `test/${name}.${extension}`),
  );
  await fixture(
    {
      'package.json': builtinFiles['package.json'],
      '.rein/config.json': JSON.stringify({
        ...builtinConfig,
        testGlobs: ['test/*.test.*', 'test/*_test.*', 'test/*.spec.*', 'test/*_spec.*'],
      }),
      ...Object.fromEntries(paths.map((path) => [path, passing])),
      'test/helper.ts': 'export const helper = 1;\n',
    },
    async (f) => {
      expectSuccess(applyFeedback(f, 'bun run check:affected'));
      const classified = expectSuccess(run(f, ['run', 'check:classification', '--json']));
      expect(JSON.parse(classified.stdout)).toEqual({ all: paths, quality: paths, assurance: [] });
      const compared = run(f, [
        setup,
        'compare-tests',
        '--repo',
        f.repo,
        '--',
        'bun',
        'test',
        './test',
      ]);
      expect(compared.code, compared.output).toBe(0);
      expect(JSON.parse(compared.stdout)).toEqual({ missing: [], extra: [] });
    },
  );
});

test('collectを省略すると、testGlobsに合わない名前のテストも拾い、分類検査を止める', async () => {
  await fixture(builtinFiles, async (f) => {
    expect(applyFeedback(f, 'bun run check:affected').code).toBe(0);
    await writeFile(join(f.repo, 'test/nested/f_spec.ts'), passing);
    const result = run(f, ['run', 'check:classification']);
    expect(result.code, result.output).toBe(1);
    expect(result.stderr).toContain(
      'rein未完了: 通常収集とtestGlobsの集合が一致しません\n収集にあってtestGlobsに当たらない: ["test/nested/f_spec.ts"]\n直し方: 上のパスがテストなら、.rein/config.jsonのtestGlobsへ、そのパスに当たるglobを足してください。globに当たるテストは、同じファイルのassuranceへ登録しなければqualityになります。テストでなければ、拡張子の前が.test・_test・.spec・_specにならない名前へ変えてください\n',
    );
  });
});

function compareTests(f: Fixture, paths: string[]) {
  return run(f, [setup, 'compare-tests', '--repo', f.repo, '--', 'bun', 'test', ...paths]);
}

test('compare-testsは一致・不足・余分なファイルを区別し、失敗したテストも実行済み、空ファイルは未実行に数える', async () => {
  await fixture(builtinFiles, async (f) => {
    const check = (paths: string[], missing: string[], extra: string[]) => {
      const result = compareTests(f, paths);
      expect(result.code, result.output).toBe(missing.length + extra.length === 0 ? 0 : 1);
      expect(JSON.parse(result.stdout)).toEqual({ missing, extra });
      return result;
    };
    check(['./test'], [], []);
    check(['./test/a.test.ts'], ['test/nested/b.test.ts'], []);
    check(['./test', './src'], [], ['src/e.test.ts']);
    await writeFile(
      join(f.repo, 'test/a.test.ts'),
      "import { test } from 'bun:test'; test('failed', () => { throw new Error('EXPECTED_FAILURE'); });\n",
    );
    expect(check(['./test'], [], []).stderr).toContain('EXPECTED_FAILURE');
    await writeFile(join(f.repo, 'test/a.test.ts'), passing);
    await writeFile(join(f.repo, 'test/empty.test.ts'), 'export const empty = 1;\n');
    check(['./test'], ['test/empty.test.ts'], []);
  });
});

test('compare-testsはJUnitが出ない実行失敗を照合成功にしない', async () => {
  await fixture(builtinFiles, async (f) => {
    const result = run(f, [
      setup,
      'compare-tests',
      '--repo',
      f.repo,
      '--',
      'bun',
      'test',
      '--timeout',
      'invalid',
    ]);
    expect(result.code, result.output).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(
      'setup-rein未完了: 比較のコマンドがJUnitを書かずに終わりました\n',
    );
  });
});

test('compare-testsは、比較のコマンドがシグナルで終わってJUnitが無いと、シグナルを示して非ゼロで終わる', async () => {
  const killing =
    "import { test } from 'bun:test'; test('killed', () => { process.kill(process.pid, 'SIGKILL'); });\n";
  await fixture({ ...builtinFiles, 'test/a.test.ts': killing }, async (f) => {
    const result = compareTests(f, ['./test/a.test.ts']);
    expect(result.code, result.output).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('コマンドがSIGKILLで終わりました\n');
    expect(result.stderr).toContain(
      'setup-rein未完了: 比較のコマンドがJUnitを書かずに終わりました\n',
    );
    expect(result.stderr).not.toContain('ENOENT');
  });
});
