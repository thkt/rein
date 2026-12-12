import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { packageManagerToken } from '../src/installed.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { isRecord, isStringArray } from './support/json.ts';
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
import { skillSetup, useGeneratedSkill } from './support/rein-skill.ts';
import { baseEnv, commitFixture, git } from './support/runner-affected.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();
useGeneratedSkill();

type Responses = Record<string, string | { status: number; stderr: string }>;

const authenticated = { 'auth status': '' };
const defaultBranchIsMain = { 'repo view --json defaultBranchRef': 'main\n' };
const pullRequestUrl = 'https://github.com/owner/repo/pull/7';

async function fakeGh(f: Fixture, responses: Responses) {
  const bin = join(f.signalsOutsideRepo, 'bin');
  await mkdir(bin, { recursive: true });
  const calls = join(f.signalsOutsideRepo, 'gh-calls.log');
  const answers = join(f.signalsOutsideRepo, 'gh-responses.json');
  await writeFile(calls, '');
  await writeFile(answers, JSON.stringify(responses));
  const command = join(bin, 'gh');
  await writeFile(
    command,
    `#!${process.execPath}
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2).join(' ');
appendFileSync(${JSON.stringify(calls)}, args + '\\n');
const responses = JSON.parse(readFileSync(${JSON.stringify(answers)}, 'utf8'));
const prefix = Object.keys(responses)
  .filter((candidate) => args.startsWith(candidate))
  .sort((a, b) => b.length - a.length)[0];
if (prefix === undefined) {
  console.error('fakeのghが知らない呼び出し: ' + args);
  process.exit(1);
}
const response = responses[prefix];
if (typeof response === 'string') {
  process.stdout.write(response);
} else {
  console.error(response.stderr);
  process.exit(response.status);
}
`,
  );
  await chmod(command, 0o755);
  return {
    env: {
      PATH: `${bin}:${baseEnv(f).PATH}`,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    calls: async () => (await readFile(calls, 'utf8')).split('\n').filter(Boolean),
  };
}

async function fakeCommand(f: Fixture, name: string, body: string) {
  const bin = join(f.signalsOutsideRepo, 'bin');
  await mkdir(bin, { recursive: true });
  const command = join(bin, name);
  await writeFile(command, `#!${process.execPath}\n${body}`);
  await chmod(command, 0o755);
  return `${bin}:${baseEnv(f).PATH}`;
}

async function fakeManager(f: Fixture, manager: string) {
  const log = join(f.signalsOutsideRepo, 'install-args.json');
  const PATH = await fakeCommand(
    f,
    manager,
    `import { readFileSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));
if (process.env.INSTALL_FAILS === '1') process.exit(1);
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
pkg.devDependencies = { ...pkg.devDependencies, '@ast-grep/cli': '0.40.0' };
writeFileSync('package.json', JSON.stringify(pkg));
`,
  );
  return { env: { PATH }, log };
}

async function installRuntimeFor(f: Fixture, manager: string) {
  const generated = await readFile(join(skillSetup, '../runtime.mjs'), 'utf8');
  await writeFile(
    join(f.repo, 'scripts/rein/runtime.mjs'),
    generated.replaceAll(packageManagerToken, manager),
  );
  if (manager !== 'bun') {
    commitFixture(f.repo, `${manager}のruntime`);
  }
}

async function readPackage(f: Fixture) {
  const pkg: unknown = JSON.parse(await readFile(join(f.repo, 'package.json'), 'utf8'));
  assert(isRecord(pkg) && isRecord(pkg.scripts) && isRecord(pkg.devDependencies));
  return { ...pkg, scripts: pkg.scripts, devDependencies: pkg.devDependencies };
}

function improve(f: Fixture, args: string[], env: NodeJS.ProcessEnv) {
  return run(f, ['scripts/rein/runtime.mjs', 'improve', ...args], env, 60_000);
}

function parsed(stdout: string): Record<string, unknown> {
  const value: unknown = JSON.parse(stdout);
  assert(isRecord(value));
  return value;
}

async function setScript(f: Fixture, name: string, command: string | undefined) {
  const path = join(f.repo, 'package.json');
  const pkg: unknown = JSON.parse(await readFile(path, 'utf8'));
  assert(isRecord(pkg) && isRecord(pkg.scripts));
  const { [name]: _removed, ...rest } = pkg.scripts;
  pkg.scripts = command === undefined ? rest : { ...rest, [name]: command };
  await writeFile(path, JSON.stringify(pkg));
  commitFixture(f.repo, `script ${name}`);
}

function addOrigin(f: Fixture) {
  const origin = join(f.signalsOutsideRepo, 'origin.git');
  git(f.signalsOutsideRepo, 'init', '--bare', '-b', 'main', origin);
  git(f.repo, 'remote', 'add', 'origin', origin);
  git(f.repo, 'push', 'origin', 'main');
  return origin;
}

function branchesOf(origin: string) {
  return git(origin, 'branch', '--format=%(refname:short)').split('\n').filter(Boolean);
}

const bodyHeadings = {
  tests: ['埋めた壊し方', '記録へ足した壊し方', '埋めていない壊し方', '飛ばしたモジュール'],
  lint: [
    '足した規則',
    '元になった指摘',
    '規則を確かめた結果',
    '閾値に届かない候補',
    '表せなかった指摘',
  ],
  review: ['見直した規則', '判断と理由', '変える前と後の診断の件数', '利用者に尋ねたいこと'],
  report: ['見直した規則', '候補', '採らなかった指摘'],
};

async function writeBody(f: Fixture, text: string) {
  const path = join(f.signalsOutsideRepo, 'body.md');
  await writeFile(path, text);
  return path;
}

function filledBody(headings: string[]) {
  return headings.map((heading) => `## ${heading}\n\nなし\n`).join('\n');
}

function bodyFile(f: Fixture, kind: keyof typeof bodyHeadings) {
  return writeBody(f, filledBody(bodyHeadings[kind]));
}

const passingTest = `${header}test('a', () => expect(2).toBe(2));\n`;

for (const [kind, script] of [
  ['tests', 'mutation'],
  ['lint', 'check:feedback'],
] as const) {
  test(`improve start ${kind}は、package.jsonのscriptsに${script}が無いと、ghを呼ばずに終了1で終わる`, async () => {
    await installedFixture(files, async (f) => {
      await setScript(f, script, undefined);
      const gh = await fakeGh(f, {});

      const result = expectFailure(improve(f, ['start', kind], gh.env));

      expect(result.stderr).toContain(`package.jsonのscriptsに${script}がありません`);
      expect(await gh.calls()).toEqual([]);
    });
  });
}

test('improve startは、作業ツリーに変更があると、ghを呼ばずに終了1で終わり、変更のあるパスを示す', async () => {
  await installedFixture(files, async (f) => {
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
    const gh = await fakeGh(f, {});

    const result = expectFailure(improve(f, ['start', 'tests'], gh.env));

    expect(result.stderr).toContain('作業ツリーに変更があります');
    expect(result.stderr).toContain('src/input.ts');
    expect(await gh.calls()).toEqual([]);
  });
});

test('improve startは、ghが認証されていないと、開いているPRを数えずに終了1で終わる', async () => {
  await installedFixture(files, async (f) => {
    const gh = await fakeGh(f, {
      'auth status': { status: 1, stderr: 'You are not logged into any GitHub hosts.' },
    });

    const result = expectFailure(improve(f, ['start', 'lint'], gh.env));

    expect(result.stderr).toContain('You are not logged into any GitHub hosts.');
    expect(await gh.calls()).toEqual(['auth status']);
  });
});

for (const kind of ['tests', 'lint']) {
  for (const open of ['rein/improve-tests-20260101000000', 'rein/improve-lint-20260101000000']) {
    test(`improve start ${kind}は、${open}のPRが開いていると、proceedをfalseにして終了0で終わる`, async () => {
      await installedFixture(files, async (f) => {
        const gh = await fakeGh(f, {
          ...authenticated,
          'pr list --state open': JSON.stringify([
            { headRefName: 'feat/other' },
            { headRefName: open },
          ]),
        });

        const result = expectSuccess(improve(f, ['start', kind], gh.env));

        expect(parsed(result.stdout)).toEqual({ proceed: false, openPullRequests: [open] });
      });
    });
  }
}

const managers = [
  ['bun', 'bun run check:feedback', 'bun x ast-grep', ['add', '--dev', '--exact', '--trust']],
  ['npm', 'npm run check:feedback', 'npx ast-grep', ['install', '--save-dev', '--save-exact']],
  [
    'pnpm',
    'pnpm check:feedback',
    'pnpm exec ast-grep',
    ['add', '--save-dev', '--save-exact', '--allow-build=@ast-grep/cli'],
  ],
] as const;

for (const [manager, checkFeedback, astGrep] of managers) {
  test(`improve start lintは、${manager}のrepoで改善のPRが開いていなければ、接頭辞の違うPRを数えず、proceedをtrueにして、check:feedbackとast-grepの呼び方を返す`, async () => {
    await installedFixture(files, async (f) => {
      await installRuntimeFor(f, manager);
      const gh = await fakeGh(f, {
        ...authenticated,
        'pr list --state open': JSON.stringify([{ headRefName: 'feat/rein/improve-tests-1' }]),
      });

      const result = expectSuccess(improve(f, ['start', 'lint'], gh.env));

      expect(parsed(result.stdout)).toEqual({
        proceed: true,
        steps: expect.arrayContaining(['findings', expect.stringContaining('finish lint')]),
        commands: { checkFeedback, astGrep },
      });
    });
  });
}

test('improve start testsは、改善のPRが開いていなければ、scanからfinishまでの手順を返す', async () => {
  await installedFixture(files, async (f) => {
    const gh = await fakeGh(f, { ...authenticated, 'pr list --state open': '[]' });

    const result = expectSuccess(improve(f, ['start', 'tests'], gh.env));

    expect(parsed(result.stdout)).toEqual({
      proceed: true,
      steps: expect.arrayContaining([
        expect.stringContaining('scan --module'),
        expect.stringContaining('verify <モジュール>'),
        expect.stringContaining('finish tests'),
      ]),
    });
  });
});

const sgconfig = 'ruleDirs:\n  - ast-grep/rules\ntestConfigs:\n  - testDir: ast-grep/rule-tests\n';

for (const [manager, , , install] of managers) {
  test(`improve ast-grep-initは、${manager}のrepoにsgconfig.ymlが無ければ、@ast-grep/cliを固定の版で入れ、sgconfig.ymlと規則のディレクトリを作り、check:feedbackの先頭でast-grep scanを走らせる`, async () => {
    await installedFixture(files, async (f) => {
      await setScript(f, 'check:feedback', 'echo ok');
      await installRuntimeFor(f, manager);
      const { env, log } = await fakeManager(f, manager);

      const result = expectSuccess(improve(f, ['ast-grep-init'], env));

      expect(parsed(result.stdout)).toEqual({
        created: true,
        ruleDirectory: 'ast-grep/rules',
        testDirectory: 'ast-grep/rule-tests',
      });
      expect(JSON.parse(await readFile(log, 'utf8'))).toEqual([...install, '@ast-grep/cli']);
      expect(await readFile(join(f.repo, 'sgconfig.yml'), 'utf8')).toBe(sgconfig);
      expect(existsSync(join(f.repo, 'ast-grep/rules'))).toBe(true);
      expect(existsSync(join(f.repo, 'ast-grep/rule-tests'))).toBe(true);
      const pkg = await readPackage(f);
      expect(pkg.scripts['check:feedback']).toBe('ast-grep scan && echo ok');
      expect(pkg.devDependencies).toMatchObject({ '@ast-grep/cli': '0.40.0' });
    });
  });
}

test('improve ast-grep-initは、sgconfig.ymlが既にあれば、何も入れず、package.jsonも変えずに、createdをfalseで返す', async () => {
  await installedFixture(files, async (f) => {
    await setScript(f, 'check:feedback', 'echo ok');
    await writeFile(join(f.repo, 'sgconfig.yml'), 'ruleDirs:\n  - rules\n');
    const { env, log } = await fakeManager(f, 'bun');

    const result = expectSuccess(improve(f, ['ast-grep-init'], env));

    expect(parsed(result.stdout)).toEqual({ created: false });
    expect(existsSync(log)).toBe(false);
    expect((await readPackage(f)).scripts['check:feedback']).toBe('echo ok');
  });
});

test('improve ast-grep-initは、@ast-grep/cliを入れるコマンドが落ちると、sgconfig.ymlを作らず、check:feedbackも変えずに終了1で終わる', async () => {
  await installedFixture(files, async (f) => {
    await setScript(f, 'check:feedback', 'echo ok');
    const { env } = await fakeManager(f, 'bun');

    const result = expectFailure(improve(f, ['ast-grep-init'], { ...env, INSTALL_FAILS: '1' }));

    expect(result.stderr).toContain('@ast-grep/cliを入れられません');
    expect(existsSync(join(f.repo, 'sgconfig.yml'))).toBe(false);
    expect((await readPackage(f)).scripts['check:feedback']).toBe('echo ok');
  });
});

test('improve ast-grep-initは、package.jsonのscriptsにcheck:feedbackが無いと、何も入れずに終了1で終わる', async () => {
  await installedFixture(files, async (f) => {
    await setScript(f, 'check:feedback', undefined);
    const { env, log } = await fakeManager(f, 'bun');

    const result = expectFailure(improve(f, ['ast-grep-init'], env));

    expect(result.stderr).toContain('package.jsonのscriptsにcheck:feedbackがありません');
    expect(existsSync(log)).toBe(false);
  });
});

test('improve pr testsは、テストのファイルの変更だけを、rein/improve-tests-にUTCの14桁を続けたbranchへcommitしてoriginへpushし、既定のブランチへのdraft PRを作る', async () => {
  await installedFixture(files, async (f) => {
    const origin = addOrigin(f);
    await writeFile(join(f.repo, 'test/a.test.ts'), passingTest);
    await writeFile(join(f.repo, 'test/new.test.ts'), passingTest);
    const body = await bodyFile(f, 'tests');
    const gh = await fakeGh(f, { ...defaultBranchIsMain, 'pr create': `${pullRequestUrl}\n` });

    const result = expectSuccess(
      improve(f, ['pr', 'tests', '--title', 'テストを足す', '--body-file', body], gh.env),
    );

    const { branch, url } = parsed(result.stdout);
    assert(typeof branch === 'string');
    expect(branch).toMatch(/^rein\/improve-tests-\d{14}$/);
    expect(url).toBe(pullRequestUrl);
    expect(branchesOf(origin)).toContain(branch);
    expect(git(origin, 'show', '--format=%s', '--name-only', branch).split('\n')).toEqual([
      'テストを足す',
      '',
      'test/a.test.ts',
      'test/new.test.ts',
    ]);
    expect(await gh.calls()).toContain(
      `pr create --draft --base main --head ${branch} --title テストを足す --body-file ${body}`,
    );
    expect(git(f.repo, 'status', '--porcelain')).toBe('');
  });
});

test('improve pr testsは、テストでないファイルの変更があると、branchもpushもPRも作らずに終了1で終わる', async () => {
  await installedFixture(files, async (f) => {
    const origin = addOrigin(f);
    await writeFile(join(f.repo, 'test/a.test.ts'), passingTest);
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
    const gh = await fakeGh(f, { ...defaultBranchIsMain, 'pr create': `${pullRequestUrl}\n` });

    const result = expectFailure(
      improve(
        f,
        ['pr', 'tests', '--title', 't', '--body-file', await bodyFile(f, 'tests')],
        gh.env,
      ),
    );

    expect(result.stderr).toContain(
      '改善の処理が変えてよいファイルの外の変更があります: src/input.ts',
    );
    expect(branchesOf(origin)).toEqual(['main']);
    expect(git(f.repo, 'branch', '--show-current')).toBe('main');
    expect(await gh.calls()).toEqual([]);
  });
});

const changeFiles = { ...files, 'mutator.accepted.json': '{}\n' };
const outsideMessage = '改善の処理が変えてよいファイルの外の変更があります: ';

async function refusedTestsPullRequest(f: Fixture) {
  const gh = await fakeGh(f, {});
  const result = expectFailure(
    improve(f, ['pr', 'tests', '--title', 't', '--body-file', await bodyFile(f, 'tests')], gh.env),
  );
  expect(await gh.calls()).toEqual([]);
  return result;
}

test('improve pr testsは、比較元にあるテストと記録ファイルの変更と、追跡外と追加した新しいファイルを、1つのcommitにしてPRを作る', async () => {
  await installedFixture(changeFiles, async (f) => {
    await setScript(f, 'check:feedback', 'echo ok');
    const origin = addOrigin(f);
    await writeFile(join(f.repo, 'test/a.test.ts'), passingTest);
    await writeFile(join(f.repo, 'mutator.accepted.json'), '{\n  "abc": { "reason": "理由" }\n}\n');
    await mkdir(join(f.repo, 'test/fixtures'));
    await writeFile(join(f.repo, 'test/fixtures/helper.ts'), 'export const helper = 1;\n');
    await writeFile(join(f.repo, 'test/staged.json'), '{}\n');
    git(f.repo, 'add', 'test/staged.json');
    const gh = await fakeGh(f, { ...defaultBranchIsMain, 'pr create': `${pullRequestUrl}\n` });

    const result = expectSuccess(
      improve(
        f,
        ['pr', 'tests', '--title', 't', '--body-file', await bodyFile(f, 'tests')],
        gh.env,
      ),
    );

    const { branch } = parsed(result.stdout);
    assert(typeof branch === 'string');
    expect(git(origin, 'show', '--name-only', '--format=', branch).split('\n').toSorted()).toEqual([
      'mutator.accepted.json',
      'test/a.test.ts',
      'test/fixtures/helper.ts',
      'test/staged.json',
    ]);
  });
});

test('improve pr testsは、比較元にあるテストでないファイルの変更、テストの削除、テストの改名を、パスを示して拒否する', async () => {
  const snapshot = 'test/__snapshots__/a.test.ts.snap';
  await installedFixture({ ...changeFiles, [snapshot]: 'before\n' }, async (f) => {
    await setScript(f, 'check:feedback', 'echo ok');
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 3;\n');
    await writeFile(join(f.repo, snapshot), 'after\n');
    await unlink(join(f.repo, 'test/b.test.ts'));
    git(f.repo, 'mv', 'test/a.test.ts', 'test/renamed.test.ts');
    await writeFile(join(f.repo, 'test/helper.ts'), 'export const helper = 1;\n');

    const result = await refusedTestsPullRequest(f);

    expect(result.stderr).toContain(outsideMessage);
    for (const reported of [
      'src/input.ts（テストのファイルとmutator.accepted.jsonの外の変更）',
      `${snapshot}（テストのファイルとmutator.accepted.jsonの外の変更）`,
      'test/a.test.ts（比較元にあるファイルの削除）',
      'test/b.test.ts（比較元にあるファイルの削除）',
    ]) {
      expect(result.stderr).toContain(reported);
    }
    for (const allowed of ['test/renamed.test.ts', 'test/helper.ts']) {
      expect(result.stderr).not.toContain(allowed);
    }
  });
});

test('package.jsonがGitのルートより下にあるrepoでも、improve pr testsはパスをpackage.jsonのディレクトリから読み、ディレクトリの外の変更と新しいファイルを外の変更とする', async () => {
  const nested = Object.fromEntries(
    Object.entries({
      ...changeFiles,
      '.rein.json': JSON.stringify({ ...config, testGlobs: ['**/*.test.ts'] }),
    }).map(([path, body]) => [`workspace/${path}`, body]),
  );
  const sibling = `${header}test('x', () => expect(1).toBe(1));\n`;
  await fixture(
    { ...nested, 'other/file.txt': 'outside\n', 'other/x.test.ts': sibling },
    async (root) => {
      const f = { ...root, repo: join(root.repo, 'workspace') };
      installed(f);
      await setScript(f, 'check:feedback', 'echo ok');
      await writeFile(join(f.repo, 'test/a.test.ts'), passingTest);
      await writeFile(join(root.repo, 'other/file.txt'), 'changed\n');
      await writeFile(join(root.repo, 'other/new.txt'), 'new\n');
      await writeFile(join(root.repo, 'other/x.test.ts'), `${sibling}export {};\n`);

      const result = await refusedTestsPullRequest(f);

      expect(result.stderr).toContain(outsideMessage);
      for (const reported of [
        '../other/file.txt（package.jsonのディレクトリの外の変更）',
        '../other/x.test.ts（package.jsonのディレクトリの外の変更）',
        '../other/new.txt（package.jsonのディレクトリの外の変更）',
      ]) {
        expect(result.stderr).toContain(reported);
      }
      expect(result.stderr).not.toContain('test/a.test.ts');
    },
  );
});

test('improve pr testsは、branchへcommitしたテストでないファイルの変更も、比較元との分岐点から数えて外の変更とする', async () => {
  await installedFixture(changeFiles, async (f) => {
    await setScript(f, 'check:feedback', 'echo ok');
    git(f.repo, 'checkout', '-b', 'rein/improve-tests-1');
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 3;\n');
    git(f.repo, 'commit', '-am', 'change');

    const result = await refusedTestsPullRequest(f);

    expect(result.stderr).toContain(
      `${outsideMessage}src/input.ts（テストのファイルとmutator.accepted.jsonの外の変更）`,
    );
  });
});

test('improve pr testsは、.github/の下に足した新しいファイルを外の変更とする', async () => {
  await installedFixture(changeFiles, async (f) => {
    await setScript(f, 'check:feedback', 'echo ok');
    await mkdir(join(f.repo, '.github/workflows'), { recursive: true });
    await writeFile(join(f.repo, '.github/workflows/x.yml'), 'on: push\n');

    const result = await refusedTestsPullRequest(f);

    expect(result.stderr).toContain(
      `${outsideMessage}.github/workflows/x.yml（.github/の下の変更）`,
    );
  });
});

test('improve prは、check:feedbackが落ちると、branchもpushもPRも作らずに終了1で終わる', async () => {
  await installedFixture(files, async (f) => {
    await setScript(f, 'check:feedback', 'exit 1');
    const origin = addOrigin(f);
    await writeFile(join(f.repo, 'test/a.test.ts'), passingTest);
    const gh = await fakeGh(f, { ...defaultBranchIsMain, 'pr create': `${pullRequestUrl}\n` });

    const result = expectFailure(
      improve(
        f,
        ['pr', 'tests', '--title', 't', '--body-file', await bodyFile(f, 'tests')],
        gh.env,
      ),
    );

    expect(result.stderr).toContain('check:feedbackが通りません。PRを作りません');
    expect(branchesOf(origin)).toEqual(['main']);
    expect(await gh.calls()).toEqual([]);
  });
});

test('improve prは、--body-fileがcheckoutの中にあると、check:feedbackを走らせずに終了1で終わる', async () => {
  await installedFixture(files, async (f) => {
    await setScript(f, 'check:feedback', 'echo FEEDBACK_RAN');
    await writeFile(join(f.repo, 'test/a.test.ts'), passingTest);
    await writeFile(join(f.repo, 'body.md'), 'body\n');
    const gh = await fakeGh(f, {});

    const result = expectFailure(
      improve(f, ['pr', 'tests', '--title', 't', '--body-file', 'body.md'], gh.env),
    );

    expect(result.stderr).toContain('--body-fileはcheckoutの外に置いてください: body.md');
    expect(result.output).not.toContain('FEEDBACK_RAN');
  });
});

test('improve pr lintは、--pathに無い変更があると、branchもPRも作らずに終了1で終わり、そのパスを示す', async () => {
  await installedFixture(files, async (f) => {
    await setScript(f, 'check:feedback', 'echo ok');
    const origin = addOrigin(f);
    await writeFile(join(f.repo, 'sgconfig.yml'), 'ruleDirs:\n  - rules\n');
    await writeFile(join(f.repo, 'scratch.ts'), 'export {};\n');
    const gh = await fakeGh(f, { ...defaultBranchIsMain, 'pr create': `${pullRequestUrl}\n` });

    const result = expectFailure(
      improve(
        f,
        [
          'pr',
          'lint',
          '--title',
          't',
          '--body-file',
          await bodyFile(f, 'lint'),
          '--path',
          'sgconfig.yml',
        ],
        gh.env,
      ),
    );

    expect(result.stderr).toContain('--pathに無い変更があります: scratch.ts');
    expect(branchesOf(origin)).toEqual(['main']);
    expect(await gh.calls()).toEqual([]);
  });
});

test('improve pr lintは、変更がすべて--pathにあると、rein/improve-lint-のbranchへcommitしてdraft PRを作る', async () => {
  await installedFixture(files, async (f) => {
    await setScript(f, 'check:feedback', 'echo ok');
    const origin = addOrigin(f);
    await mkdir(join(f.repo, 'rules'));
    await writeFile(join(f.repo, 'sgconfig.yml'), 'ruleDirs:\n  - rules\n');
    await writeFile(join(f.repo, 'rules/no-x.yml'), 'id: no-x\n');
    const body = await bodyFile(f, 'lint');
    const gh = await fakeGh(f, { ...defaultBranchIsMain, 'pr create': `${pullRequestUrl}\n` });

    const result = expectSuccess(
      improve(
        f,
        [
          'pr',
          'lint',
          '--title',
          '規則を足す',
          '--body-file',
          body,
          '--path',
          './sgconfig.yml',
          '--path',
          'rules/no-x.yml',
        ],
        gh.env,
      ),
    );

    const { branch } = parsed(result.stdout);
    assert(typeof branch === 'string');
    expect(branch).toMatch(/^rein\/improve-lint-\d{14}$/);
    expect(git(origin, 'show', '--format=', '--name-only', branch).split('\n').toSorted()).toEqual([
      'rules/no-x.yml',
      'sgconfig.yml',
    ]);
  });
});

test('improve pr lintは、--pathにlinterの設定でないコードのファイルがあると、branchもPRも作らずに終了1で終わり、そのパスを示す', async () => {
  await installedFixture(files, async (f) => {
    await setScript(f, 'check:feedback', 'echo ok');
    const origin = addOrigin(f);
    await writeFile(join(f.repo, '.oxlintrc.json'), '{}\n');
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
    await mkdir(join(f.repo, 'web'));
    await writeFile(join(f.repo, 'web/view.jsx'), 'export {};\n');
    const gh = await fakeGh(f, { ...defaultBranchIsMain, 'pr create': `${pullRequestUrl}\n` });

    const result = expectFailure(
      improve(
        f,
        [
          'pr',
          'lint',
          '--title',
          't',
          '--body-file',
          await bodyFile(f, 'lint'),
          '--path',
          '.oxlintrc.json',
          '--path',
          './src/input.ts',
          '--path',
          'web/view.jsx',
        ],
        gh.env,
      ),
    );

    expect(result.stderr).toContain(
      '--pathに、linterの設定でないコードのファイルがあります: src/input.ts, web/view.jsx\n',
    );
    expect(branchesOf(origin)).toEqual(['main']);
    expect(await gh.calls()).toEqual([]);
  });
});

test('improve pr lintは、--pathのコードのファイルの名前が、.で始まるか.config.を含めば、linterの設定としてdraft PRにする', async () => {
  await installedFixture(files, async (f) => {
    await setScript(f, 'check:feedback', 'echo ok');
    const origin = addOrigin(f);
    await mkdir(join(f.repo, 'packages/web'), { recursive: true });
    await writeFile(join(f.repo, 'eslint.config.mjs'), 'export default [];\n');
    await writeFile(join(f.repo, 'packages/web/.eslintrc.cjs'), 'module.exports = {};\n');
    const gh = await fakeGh(f, { ...defaultBranchIsMain, 'pr create': `${pullRequestUrl}\n` });

    const result = expectSuccess(
      improve(
        f,
        [
          'pr',
          'lint',
          '--title',
          '規則を足す',
          '--body-file',
          await bodyFile(f, 'lint'),
          '--path',
          'eslint.config.mjs',
          '--path',
          'packages/web/.eslintrc.cjs',
        ],
        gh.env,
      ),
    );

    const { branch } = parsed(result.stdout);
    assert(typeof branch === 'string');
    expect(git(origin, 'show', '--format=', '--name-only', branch).split('\n').toSorted()).toEqual([
      'eslint.config.mjs',
      'packages/web/.eslintrc.cjs',
    ]);
  });
});

async function astGrepSetUp(
  f: Fixture,
  edit: (pkg: Awaited<ReturnType<typeof readPackage>>) => Record<string, unknown>,
) {
  await setScript(f, 'check:feedback', 'echo ok');
  const origin = addOrigin(f);
  const pkg = await readPackage(f);
  await writeFile(join(f.repo, 'package.json'), JSON.stringify(edit(pkg)));
  await writeFile(join(f.repo, 'bun.lock'), '{}\n');
  await writeFile(join(f.repo, 'sgconfig.yml'), sgconfig);
  await mkdir(join(f.repo, 'ast-grep/rules'), { recursive: true });
  await writeFile(join(f.repo, 'ast-grep/rules/no-x.yml'), 'id: no-x\n');
  const gh = await fakeGh(f, { ...defaultBranchIsMain, 'pr create': `${pullRequestUrl}\n` });
  await fakeCommand(f, 'ast-grep', '');
  const args = ['pr', 'lint', '--title', '規則を足す', '--body-file', await bodyFile(f, 'lint')];
  return { origin, gh, args, env: gh.env };
}

test('improve pr lintは、ast-grep-initが変えるpackage.jsonの3か所とlockfile、sgconfig.yml、ast-grep/の下の変更を、--pathが無くてもdraft PRにする', async () => {
  await installedFixture(files, async (f) => {
    const { origin, args, env } = await astGrepSetUp(f, (pkg) => ({
      ...pkg,
      scripts: { ...pkg.scripts, 'check:feedback': 'ast-grep scan && echo ok' },
      devDependencies: { ...pkg.devDependencies, '@ast-grep/cli': '0.40.0' },
      trustedDependencies: ['@ast-grep/cli'],
    }));

    const result = expectSuccess(improve(f, args, env));

    const { branch } = parsed(result.stdout);
    assert(typeof branch === 'string');
    expect(git(origin, 'show', '--format=', '--name-only', branch).split('\n').toSorted()).toEqual([
      'ast-grep/rules/no-x.yml',
      'bun.lock',
      'package.json',
      'sgconfig.yml',
    ]);
  });
});

for (const [name, edit] of [
  [
    'ほかの依存を足す',
    (pkg) => ({ ...pkg, devDependencies: { ...pkg.devDependencies, 'left-pad': '1.3.0' } }),
  ],
  [
    'check:feedbackを別のコマンドに置き換える',
    (pkg) => ({ ...pkg, scripts: { ...pkg.scripts, 'check:feedback': 'ast-grep scan && true' } }),
  ],
  ['ほかのscriptを変える', (pkg) => ({ ...pkg, scripts: { ...pkg.scripts, check: 'true' } })],
  ['scriptsのほかの欄を変える', (pkg) => ({ ...pkg, private: false })],
] as const satisfies [string, Parameters<typeof astGrepSetUp>[1]][]) {
  test(`improve pr lintは、package.jsonで${name}変更があると、--pathにpackage.jsonを書いても、branchもPRも作らずに終了1で終わる`, async () => {
    await installedFixture(files, async (f) => {
      const { origin, gh, args, env } = await astGrepSetUp(f, edit);

      const result = expectFailure(improve(f, [...args, '--path', 'package.json'], env));

      expect(result.stderr).toContain(
        'package.jsonに、@ast-grep/cliの追加とcheck:feedbackの先頭の「ast-grep scan &&」のほかの変更があります',
      );
      expect(branchesOf(origin)).toEqual(['main']);
      expect(await gh.calls()).toEqual([]);
    });
  });
}

const scanFirst: Parameters<typeof astGrepSetUp>[1] = (pkg) => ({
  ...pkg,
  scripts: { ...pkg.scripts, 'check:feedback': 'ast-grep scan && echo ok' },
});

for (const [name, atHead, edit] of [
  ['package.jsonを変えていない', {}, (pkg) => pkg],
  ['check:feedbackの先頭にast-grep scanを足しただけで、@ast-grep/cliを入れていない', {}, scanFirst],
  ['@ast-grep/cliがHEADのpackage.jsonに既にある', { '@ast-grep/cli': '0.40.0' }, scanFirst],
] as const satisfies [string, Record<string, string>, Parameters<typeof astGrepSetUp>[1]][]) {
  test(`improve pr lintは、${name}のにlockfileが変わっていると、--pathに無い変更としてそのパスを示して終了1で終わる`, async () => {
    await installedFixture(files, async (f) => {
      const pkg = await readPackage(f);
      await writeFile(
        join(f.repo, 'package.json'),
        JSON.stringify({ ...pkg, devDependencies: { ...pkg.devDependencies, ...atHead } }),
      );
      const { origin, args, env } = await astGrepSetUp(f, edit);

      const result = expectFailure(improve(f, args, env));

      expect(result.stderr).toContain('--pathに無い変更があります: bun.lock');
      expect(branchesOf(origin)).toEqual(['main']);
    });
  });
}

test('improve prは、作業ツリーに変更が無いと、branchを作らずに終了1で終わる', async () => {
  await installedFixture(files, async (f) => {
    await setScript(f, 'check:feedback', 'echo ok');
    const gh = await fakeGh(f, {});

    const result = expectFailure(
      improve(f, ['pr', 'lint', '--title', 't', '--body-file', await bodyFile(f, 'lint')], gh.env),
    );

    expect(result.stderr).toContain('作業ツリーに変更がありません。PRを作りません');
    expect(git(f.repo, 'branch', '--show-current')).toBe('main');
  });
});

for (const kind of ['tests', 'lint', 'review', 'report'] as const) {
  test(`improve body ${kind}は、本文の節の見出しを決まった順に並べた雛形を、JSONにせずに出す`, async () => {
    await installedFixture(files, async (f) => {
      const gh = await fakeGh(f, {});

      const result = expectSuccess(improve(f, ['body', kind], gh.env));

      expect(
        result.stdout
          .split('\n')
          .filter((line) => line.startsWith('## '))
          .map((line) => line.slice(3)),
      ).toEqual(bodyHeadings[kind]);
      expect(result.stdout.startsWith('## ')).toBe(true);
      expect(await gh.calls()).toEqual([]);
    });
  });
}

async function expectRefusedBody(kind: 'tests' | 'lint', body: string, messages: string[]) {
  await installedFixture(files, async (f) => {
    const origin = addOrigin(f);
    await setScript(f, 'check:feedback', 'touch feedback-ran');
    await writeFile(join(f.repo, 'test/b.test.ts'), passingTest);
    const gh = await fakeGh(f, { ...defaultBranchIsMain, 'pr create': `${pullRequestUrl}\n` });

    const result = expectFailure(
      improve(f, ['pr', kind, '--title', 't', '--body-file', await writeBody(f, body)], gh.env),
    );

    for (const message of messages) {
      expect(result.stderr).toContain(message);
    }
    expect(existsSync(join(f.repo, 'feedback-ran'))).toBe(false);
    expect(branchesOf(origin)).toEqual(['main']);
    expect(await gh.calls()).toEqual([]);
  });
}

test('improve pr testsは、本文に雛形の節が1つ欠けていると、欠けた見出しを示し、check:feedbackを走らせずに終了1で終わる', async () => {
  await expectRefusedBody('tests', filledBody(bodyHeadings.tests.slice(0, 3)), [
    'improve body tests: 「## 飛ばしたモジュール」の節がありません',
  ]);
});

test('improve pr testsは、lintの節を持つ本文を拒否する', async () => {
  await expectRefusedBody('tests', filledBody(bodyHeadings.lint), [
    'improve body tests: 「## 埋めた壊し方」の節がありません',
  ]);
});

test('improve pr lintは、足した規則の節も見直しの節も揃わない本文に、両方の雛形で足りない見出しを示す', async () => {
  await expectRefusedBody(
    'lint',
    filledBody([...bodyHeadings.lint.slice(1), ...bodyHeadings.review.slice(0, 3)]),
    [
      'improve body lint: 「## 足した規則」の節がありません',
      'improve body review: 「## 利用者に尋ねたいこと」の節がありません',
    ],
  );
});

test('improve prは、improve bodyの雛形の節を1つ埋めないままの本文を拒否する', async () => {
  await installedFixture(files, async (f) => {
    const gh = await fakeGh(f, {});
    const template = expectSuccess(improve(f, ['body', 'tests'], gh.env)).stdout;
    const [first, ...others] = template.split('\n\n## ');
    assert(first !== undefined && others.length === 3);
    const body = [
      first,
      ...others.map((section) => `${String(section.split('\n')[0])}\n\nなし`),
    ].join('\n\n## ');

    await expectRefusedBody('tests', body, [
      'improve body tests: 「## 埋めた壊し方」の節を埋めていません',
    ]);
  });
});

test('improve pr lintは、見直しの節が揃った本文でdraft PRを作る', async () => {
  await installedFixture(files, async (f) => {
    const origin = addOrigin(f);
    await writeFile(join(f.repo, '.oxlintrc.json'), '{}\n');
    const gh = await fakeGh(f, { ...defaultBranchIsMain, 'pr create': `${pullRequestUrl}\n` });

    const result = expectSuccess(
      improve(
        f,
        [
          'pr',
          'lint',
          '--title',
          '規則を見直す',
          '--body-file',
          await bodyFile(f, 'review'),
          '--path',
          '.oxlintrc.json',
        ],
        gh.env,
      ),
    );

    expect(parsed(result.stdout).url).toBe(pullRequestUrl);
    expect(branchesOf(origin)).toHaveLength(2);
  });
});

const readyToRun = { ...defaultBranchIsMain, ...authenticated, 'pr list --state open': '[]' };

test('improve runは改善PRが開いていれば起動もfinishも不要で成功し、lintは未集計の理由を報告する', async () => {
  await installedFixture(files, async (f) => {
    addOrigin(f);
    const gh = await fakeGh(f, {
      ...readyToRun,
      'pr list --state open': JSON.stringify([{ headRefName: 'rein/improve-tests-7' }]),
    });
    const agent = await fakeAgent(f);
    for (const kind of ['tests', 'lint'] as const) {
      await writeStaleResult(f, kind, 1);
      const result = expectSuccess(
        improve(
          f,
          ['run', kind, ...(kind === 'tests' ? moduleOptions : []), '--', 'agent'],
          gh.env,
        ),
      );
      expect(result.stderr).toContain('rein/improve-tests-7');
      expect(existsSync(agent.log)).toBe(false);
      expect(existsSync(resultFile(f))).toBe(false);
      if (kind === 'lint') {
        expect(result.stdout).toContain('## 候補');
        expect(result.stdout.match(/数えていない/g)).toHaveLength(3);
      }
    }
  });
});

async function fakeAgent(f: Fixture) {
  const log = join(f.signalsOutsideRepo, 'agent-args.json');
  await fakeCommand(
    f,
    'agent',
    `import { writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));
for (const args of JSON.parse(process.env.AGENT_FINISH ?? '[]')) {
  spawnSync(process.execPath, ['scripts/rein/runtime.mjs', 'improve', 'finish', ...args], {
    encoding: 'utf8',
  });
}
process.stdout.write(process.env.AGENT_OUTPUT ?? '');
process.exit(Number(process.env.AGENT_EXIT ?? 0));
`,
  );
  return {
    args: async (): Promise<unknown[]> => {
      const args: unknown = JSON.parse(await readFile(log, 'utf8'));
      assert(isStringArray(args));
      return args;
    },
    log,
  };
}

function commitDaysAgo(f: Fixture, days: number) {
  const date = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  git(f.repo, 'add', '-A');
  const committed = spawnSync(
    'git',
    ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', `${days}日前`],
    {
      cwd: f.repo,
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    },
  );
  expect(committed.status, committed.stderr).toBe(0);
}

const moduleOptions = ['--module', 'src/*.ts', '--module', ':!*.test.ts'];

const finishing = (...calls: string[][]) => JSON.stringify(calls);

function resultFile(f: Fixture) {
  return join(f.repo, '.git/rein/improve-result.json');
}

async function writeStaleResult(f: Fixture, kind: string, exit: number) {
  await mkdir(join(f.repo, '.git/rein'), { recursive: true });
  await writeFile(
    resultFile(f),
    JSON.stringify({ kind, exit, report: filledBody(bodyHeadings.report) }),
  );
}

async function reportFile(f: Fixture, text = filledBody(bodyHeadings.report)) {
  const path = join(f.signalsOutsideRepo, 'report.md');
  await writeFile(path, text);
  return path;
}

test('定期実行の各例は、対象の手順を渡し、finishが成功を返せば通り、結果がなければ止まる', async () => {
  const guide = await readFile(join(import.meta.dir, '../README.md'), 'utf8');
  const examples = guide
    .split('\n')
    .filter((line) => line.startsWith('node scripts/rein/runtime.mjs improve run '));
  expect(examples).toHaveLength(3);
  await installedFixture({ ...files, 'src/input.test.ts': passingTest }, async (f) => {
    addOrigin(f);
    const gh = await fakeGh(f, readyToRun);
    const agent = await fakeAgent(f);
    for (const [kind, command] of [
      ['tests', 'claude -p --permission-mode bypassPermissions'],
      ['tests', 'codex exec --sandbox danger-full-access'],
      ['lint', 'claude -p --permission-mode bypassPermissions'],
    ] as const) {
      const example = examples.find(
        (line) => line.endsWith(` -- ${command}`) && line.includes(` run ${kind} `),
      );
      assert(example !== undefined);
      const [runtime] = example.split(' -- ');
      assert(
        runtime !== undefined && runtime.startsWith('node scripts/rein/runtime.mjs improve run '),
      );
      const args = [
        ...runtime.slice(5).replaceAll("'", '').split(' '),
        '--',
        'agent',
        ...command.split(' ').slice(1),
      ];
      const report = kind === 'lint' ? ['--body-file', await reportFile(f)] : [];
      expectSuccess(
        run(f, args, {
          ...gh.env,
          AGENT_FINISH: finishing([kind, '--exit', '0', ...report]),
        }),
      );
      const modules = kind === 'tests' ? 'モジュール: src/input.ts' : '';
      const prompt = (await agent.args()).at(-1);
      expect(prompt).toContain(`finish ${kind}`);
      expect(prompt).not.toContain('improve start');
      if (modules) {
        expect(prompt).toContain(modules);
      }
      expect(expectFailure(run(f, args, gh.env)).stderr).toContain('improve finish');
      expect(existsSync(resultFile(f))).toBe(false);
    }
  });
});

test('improve run testsは、originの既定のブランチの最新のcommitをcheckoutし、7日より前の最後のcommitから追加・変更したモジュールだけを、手順と並べてエージェントのコマンドの最後の引数にする', async () => {
  await installedFixture(files, async (f) => {
    await writeFile(join(f.repo, 'src/kept.ts'), 'export const kept = 1;\n');
    await writeFile(join(f.repo, 'src/removed.ts'), 'export const removed = 1;\n');
    commitDaysAgo(f, 10);
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
    await writeFile(join(f.repo, 'src/new.ts'), 'export const added = 1;\n');
    await writeFile(join(f.repo, 'src/new.test.ts'), passingTest);
    await writeFile(join(f.repo, 'notes.ts'), 'export const note = 1;\n');
    git(f.repo, 'rm', '-q', 'src/removed.ts');
    commitFixture(f.repo, '直近の変更');
    addOrigin(f);
    await writeFile(join(f.repo, 'src/unpushed.ts'), 'export const unpushed = 1;\n');
    commitFixture(f.repo, 'pushしていない変更');
    const gh = await fakeGh(f, readyToRun);
    const agent = await fakeAgent(f);

    const result = expectSuccess(
      improve(f, ['run', 'tests', ...moduleOptions, '--', 'agent', '-p', '--flag'], {
        ...gh.env,
        AGENT_OUTPUT: '作業の記録\n',
        AGENT_FINISH: finishing(['tests', '--exit', '0']),
      }),
    );

    expect(await agent.args()).toEqual([
      '-p',
      '--flag',
      expect.stringMatching(/モジュール: src\/input\.ts src\/new\.ts$/),
    ]);
    expect(result.stdout).toBe('作業の記録\n');
    expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(git(f.repo, 'rev-parse', 'origin/main'));
    expect(git(f.repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
  });
});

test('improve run testsは、7日より前のcommitが無いと、pathspecに合うすべてのモジュールを渡す', async () => {
  await installedFixture(files, async (f) => {
    await writeFile(join(f.repo, 'src/other.ts'), 'export const other = 1;\n');
    await writeFile(join(f.repo, 'src/other.test.ts'), passingTest);
    commitFixture(f.repo, 'モジュールを足す');
    addOrigin(f);
    const gh = await fakeGh(f, readyToRun);
    const agent = await fakeAgent(f);

    expectSuccess(
      improve(f, ['run', 'tests', ...moduleOptions, '--', 'agent'], {
        ...gh.env,
        AGENT_FINISH: finishing(['tests', '--exit', '0']),
      }),
    );

    expect(await agent.args()).toEqual([
      expect.stringMatching(/モジュール: src\/input\.ts src\/other\.ts$/),
    ]);
  });
});

test('improve run testsは、渡すモジュールが無いと、エージェントを起動せずに終了0で終わる', async () => {
  await installedFixture(files, async (f) => {
    await writeFile(join(f.repo, 'src/old.ts'), 'export const old = 1;\n');
    commitDaysAgo(f, 10);
    await writeFile(join(f.repo, 'notes.ts'), 'export const note = 1;\n');
    await writeFile(join(f.repo, 'src/old.test.ts'), passingTest);
    commitFixture(f.repo, 'モジュールでない変更');
    addOrigin(f);
    const gh = await fakeGh(f, readyToRun);
    const agent = await fakeAgent(f);
    await writeStaleResult(f, 'tests', 1);

    const result = expectSuccess(
      improve(f, ['run', 'tests', ...moduleOptions, '--', 'agent'], gh.env),
    );

    expect(result.stderr).toContain('エージェントを起動しません');
    expect(existsSync(agent.log)).toBe(false);
    expect(existsSync(resultFile(f))).toBe(false);
  });
});

test('improve run lintは、モジュールを付けずに手順だけを渡す', async () => {
  await installedFixture(files, async (f) => {
    addOrigin(f);
    const gh = await fakeGh(f, readyToRun);
    const agent = await fakeAgent(f);

    expectSuccess(
      improve(f, ['run', 'lint', '--', 'agent', 'exec'], {
        ...gh.env,
        AGENT_FINISH: finishing(['lint', '--exit', '0', '--body-file', await reportFile(f)]),
      }),
    );

    expect(await agent.args()).toEqual(['exec', expect.stringContaining('finish lint --exit')]);
  });
});

for (const exit of [0, 1] as const) {
  test(`improve finish tests --exit ${exit}は、結果のファイルへ種類と終了コードを書き、何も表示せずに終了0で終わる`, async () => {
    await installedFixture(files, async (f) => {
      const result = expectSuccess(improve(f, ['finish', 'tests', '--exit', String(exit)], {}));

      expect(result.stdout).toBe('');
      expect(JSON.parse(await readFile(resultFile(f), 'utf8'))).toEqual({ kind: 'tests', exit });
    });
  });
}

test('improve finish lintは、報告を結果のファイルへ書き、報告を表示して終了0で終わる', async () => {
  await installedFixture(files, async (f) => {
    const report = filledBody(bodyHeadings.report);

    const result = expectSuccess(
      improve(f, ['finish', 'lint', '--exit', '1', '--body-file', await reportFile(f)], {}),
    );

    expect(result.stdout).toBe(`${report}\n`);
    expect(JSON.parse(await readFile(resultFile(f), 'utf8'))).toEqual({
      kind: 'lint',
      exit: 1,
      report,
    });
  });
});

for (const [name, body, message] of [
  [
    '欄が欠けている',
    filledBody(bodyHeadings.report.slice(0, 2)),
    '「## 採らなかった指摘」の節がありません',
  ],
  ['雛形のままの欄がある', undefined, '「## 候補」の節を埋めていません'],
] as const) {
  test(`improve finish lintは、報告に${name}と、理由を示して終了1で終わり、結果のファイルを変えない`, async () => {
    await installedFixture(files, async (f) => {
      const template = expectSuccess(improve(f, ['body', 'report'], {})).stdout;
      const unfilled = template
        .replace(/(## 見直した規則\n\n)<[^\n]*>/, '$1なし')
        .replace(/(## 採らなかった指摘\n\n)<[^\n]*>/, '$1なし');
      await writeStaleResult(f, 'tests', 0);
      const before = await readFile(resultFile(f), 'utf8');

      const result = expectFailure(
        improve(
          f,
          ['finish', 'lint', '--exit', '0', '--body-file', await reportFile(f, body ?? unfilled)],
          {},
        ),
      );

      expect(result.stderr).toContain(message);
      expect(await readFile(resultFile(f), 'utf8')).toBe(before);
    });
  });
}

test('improve finish lintは、報告のファイルがcheckoutの中にあると、終了1で終わり、結果のファイルを変えない', async () => {
  await installedFixture(files, async (f) => {
    await writeFile(join(f.repo, 'report.md'), filledBody(bodyHeadings.report));
    await writeStaleResult(f, 'tests', 0);
    const before = await readFile(resultFile(f), 'utf8');

    const result = expectFailure(
      improve(f, ['finish', 'lint', '--exit', '0', '--body-file', 'report.md'], {}),
    );

    expect(result.stderr).toContain('--body-fileはcheckoutの外に置いてください: report.md');
    expect(await readFile(resultFile(f), 'utf8')).toBe(before);
  });
});

test('improve finish lintは、--body-fileが無いと、使い方を示して終了1で終わり、結果のファイルを変えない', async () => {
  await installedFixture(files, async (f) => {
    await writeStaleResult(f, 'tests', 0);
    const before = await readFile(resultFile(f), 'utf8');

    const result = expectFailure(improve(f, ['finish', 'lint', '--exit', '0'], {}));

    expect(result.stderr).toContain(
      'improve finish lint --exit <0|1> --body-file <報告のファイル>',
    );
    expect(await readFile(resultFile(f), 'utf8')).toBe(before);
  });
});

for (const [agentExit, finished, code] of [
  ['3', '0', 0],
  ['0', '1', 1],
] as const) {
  test(`improve run lintは、エージェントが終了${agentExit}でも、improve finishで渡した終了${code}で終わり、報告を表示して結果のファイルを消す`, async () => {
    await installedFixture(files, async (f) => {
      addOrigin(f);
      const gh = await fakeGh(f, readyToRun);
      await fakeAgent(f);

      const result = improve(f, ['run', 'lint', '--', 'agent'], {
        ...gh.env,
        AGENT_OUTPUT: '作業の記録\n',
        AGENT_EXIT: agentExit,
        AGENT_FINISH: finishing(['lint', '--exit', finished, '--body-file', await reportFile(f)]),
      });

      expect(result.code, result.output).toBe(code);
      expect(result.stdout).toBe(`作業の記録\n${filledBody(bodyHeadings.report)}\n`);
      expect(existsSync(resultFile(f))).toBe(false);
    });
  });
}

for (const [first, second] of [
  ['0', '1'],
  ['1', '0'],
] as const) {
  test(`improve runは、improve finishが--exit ${first}、--exit ${second}の順に呼ばれると、2回目の終了${second}で終わる`, async () => {
    await installedFixture(files, async (f) => {
      addOrigin(f);
      const gh = await fakeGh(f, readyToRun);
      await fakeAgent(f);

      const result = improve(f, ['run', 'tests', ...moduleOptions, '--', 'agent'], {
        ...gh.env,
        AGENT_FINISH: finishing(['tests', '--exit', first], ['tests', '--exit', second]),
      });

      expect(result.code, result.output).toBe(Number(second));
    });
  });
}

for (const [name, env] of [
  ['improve finishを呼ばない', {}],
  ['別の種類でimprove finishを呼ぶ', { AGENT_FINISH: finishing(['tests', '--exit', '0']) }],
  ['標準出力に最後の行だけを書く', { AGENT_OUTPUT: 'improve-lint: exit 0\n' }],
] as const) {
  test(`improve run lintは、エージェントが${name}と、理由を示して終了1で終わり、結果のファイルを残さない`, async () => {
    await installedFixture(files, async (f) => {
      addOrigin(f);
      const gh = await fakeGh(f, readyToRun);
      await fakeAgent(f);

      const result = expectFailure(
        improve(f, ['run', 'lint', '--', 'agent'], { ...gh.env, ...env }),
      );

      expect(result.stderr).toContain('improve finish');
      expect(existsSync(resultFile(f))).toBe(false);
    });
  });
}

test('improve run testsは、エージェントがimprove finish lintを終了0で呼ぶと、終了1で終わり、結果のファイルを残さない', async () => {
  await installedFixture(files, async (f) => {
    addOrigin(f);
    const gh = await fakeGh(f, readyToRun);
    await fakeAgent(f);

    const result = expectFailure(
      improve(f, ['run', 'tests', ...moduleOptions, '--', 'agent'], {
        ...gh.env,
        AGENT_FINISH: finishing(['lint', '--exit', '0', '--body-file', await reportFile(f)]),
      }),
    );

    expect(result.stderr).toContain('improve finish lint');
    expect(result.stdout).toBe('');
    expect(existsSync(resultFile(f))).toBe(false);
  });
});

test('improve runは、始まる前からあった結果のファイルを読まず、エージェントがimprove finishを呼ばなければ終了1で終わる', async () => {
  await installedFixture(files, async (f) => {
    addOrigin(f);
    const gh = await fakeGh(f, readyToRun);
    await fakeAgent(f);
    await writeStaleResult(f, 'lint', 0);

    const result = expectFailure(improve(f, ['run', 'lint', '--', 'agent'], gh.env));

    expect(result.stdout).toBe('');
    expect(existsSync(resultFile(f))).toBe(false);
  });
});

test('improve runは、結果のファイルを消せないと、エージェントを起動せずに終了1で終わる', async () => {
  await installedFixture(files, async (f) => {
    addOrigin(f);
    const gh = await fakeGh(f, readyToRun);
    const agent = await fakeAgent(f);
    await mkdir(join(resultFile(f), 'blocked'), { recursive: true });

    expectFailure(improve(f, ['run', 'lint', '--', 'agent'], gh.env));

    expect(existsSync(agent.log)).toBe(false);
  });
});

test('improve runは、エージェントのコマンドを起動できないと、終了1で終わる', async () => {
  await installedFixture(files, async (f) => {
    addOrigin(f);
    const gh = await fakeGh(f, readyToRun);

    const result = expectFailure(improve(f, ['run', 'lint', '--', 'no-such-agent'], gh.env));

    expect(result.stderr).toContain('no-such-agent');
  });
});

for (const args of [
  [],
  ['start'],
  ['run'],
  ['run', 'tests', '--module', 'src/*.ts'],
  ['run', 'tests', '--', 'agent'],
  ['run', 'lint', '--module', 'src/*.ts', '--', 'agent'],
  ['run', 'tests', '--module', 'src/*.ts', '--title', 't', '--', 'agent'],
  ['run', 'both', '--', 'agent'],
  ['start', 'tests', '--', 'agent'],
  ['start', 'tests', '--module', 'src/*.ts'],
  ['pr', 'lint', '--title', 't', '--body-file', 'b', '--module', 'src/*.ts'],
  ['body'],
  ['body', 'both'],
  ['body', 'tests', '--title', 't'],
  ['start', 'both'],
  ['start', 'tests', '--title', 't'],
  ['findings', 'lint'],
  ['ast-grep-init', 'lint'],
  ['ast-grep-init', '--title', 't'],
  ['pr', 'tests', '--title', 't'],
  ['pr', 'tests', '--title', 't', '--body-file', 'b', '--path', 'p'],
  ['close', 'tests'],
  ['finish'],
  ['finish', 'both', '--exit', '0'],
  ['finish', 'tests'],
  ['finish', 'tests', '--exit', '2'],
  ['finish', 'tests', '--exit', '0', '--body-file', 'b'],
  ['finish', 'lint', '--exit', '0'],
  ['finish', 'lint', '--exit', '0', '--body-file', ''],
  ['finish', 'lint', '--exit', '0', '--body-file', 'b', '--title', 't'],
]) {
  test(`improveは、「${args.join(' ')}」の形では、ghを呼ばずに使い方を示して終了1で終わる`, async () => {
    await installedFixture(files, async (f) => {
      const gh = await fakeGh(f, {});

      const result = expectFailure(improve(f, args, gh.env));

      expect(result.stderr).toContain('improveは「improve start <tests|lint>」か');
      expect(await gh.calls()).toEqual([]);
    });
  });
}

function mergedPullRequests(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    number: index + 1,
    mergedAt: `2020-01-01T00:${String(index % 60).padStart(2, '0')}:${String(Math.floor(index / 60)).padStart(2, '0')}Z`,
    headRefName: index === 4 ? 'rein/improve-lint-20200101000000' : `feat/${index + 1}`,
  }));
}

test('improve findingsは、mergeした日時の新しい順の100件だけのレビューとコメントと本文と変えたファイルを読み、それより古いPRは番号と日時だけを返す', async () => {
  await installedFixture(files, async (f) => {
    const merged = mergedPullRequests(101);
    const newest = merged.toSorted((a, b) => b.mergedAt.localeCompare(a.mergedAt))[0];
    const oldest = merged.toSorted((a, b) => a.mergedAt.localeCompare(b.mergedAt))[0];
    assert(newest && oldest);
    const gh = await fakeGh(f, {
      ...defaultBranchIsMain,
      'pr list --state merged --base main --limit 1000 --json number,mergedAt,headRefName':
        JSON.stringify(merged),
      'pr view ': JSON.stringify({ body: '', reviews: [], comments: [], files: [] }),
      [`pr view ${newest.number} --json body,reviews,comments,files`]: JSON.stringify({
        body: '## Review\n- 余白を利用側で変えない',
        reviews: [{ author: { login: 'reviewer' }, state: 'CHANGES_REQUESTED', body: '直す' }],
        comments: [{ author: { login: 'agent' }, body: '指摘の一覧', url: 'https://c/1' }],
        files: [{ path: 'src/input.ts', additions: 1 }],
      }),
      'api --paginate repos/{owner}/{repo}/pulls/': '',
      [`api --paginate repos/{owner}/{repo}/pulls/${newest.number}/comments`]:
        '{"author":"reviewer","body":"ここ","path":"src/input.ts","line":3,"url":"https://r/1"}\n',
    });

    const result = expectSuccess(improve(f, ['findings'], gh.env));

    const report = parsed(result.stdout);
    assert(Array.isArray(report.merged) && Array.isArray(report.pullRequests));
    expect(report.merged).toHaveLength(101);
    expect(report.pullRequests).toHaveLength(100);
    expect(report.pullRequests[0]).toEqual({
      ...newest,
      body: '## Review\n- 余白を利用側で変えない',
      reviews: [{ author: 'reviewer', state: 'CHANGES_REQUESTED', body: '直す' }],
      comments: [{ author: 'agent', body: '指摘の一覧', url: 'https://c/1' }],
      reviewComments: [
        { author: 'reviewer', body: 'ここ', path: 'src/input.ts', line: 3, url: 'https://r/1' },
      ],
      files: ['src/input.ts'],
    });
    const calls = await gh.calls();
    expect(calls).not.toContain(`pr view ${oldest.number} --json body,reviews,comments,files`);
    expect(calls.filter((call) => call.startsWith('pr view '))).toHaveLength(100);
    expect(report.reverts).toEqual([]);
  });
});

test('improve findingsは、読んだPRの一番古いmergeより後のrevertだけを、戻したcommit、それを持ち込んだPRの番号、revertの本文とともに返す', async () => {
  await installedFixture(files, async (f) => {
    const revertedCommit = git(f.repo, 'rev-parse', 'HEAD');
    const revert = (date: string) => {
      const dated = spawnSync(
        'git',
        [
          '-c',
          'user.name=test',
          '-c',
          'user.email=test@example.com',
          'commit',
          '--allow-empty',
          '-m',
          `Revert "base"\n\nThis reverts commit ${revertedCommit}.\n\n本番で落ちたので戻す。`,
        ],
        {
          cwd: f.repo,
          encoding: 'utf8',
          env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
        },
      );
      expect(dated.status, dated.stderr).toBe(0);
      return git(f.repo, 'rev-parse', 'HEAD');
    };
    revert('2019-06-01T00:00:00Z');
    const afterOldestMerge = revert('2021-06-01T00:00:00Z');
    const gh = await fakeGh(f, {
      ...defaultBranchIsMain,
      'pr list --state merged --base main': JSON.stringify(mergedPullRequests(2)),
      'pr view ': JSON.stringify({ body: '', reviews: [], comments: [], files: [] }),
      'api --paginate': '',
      [`pr list --state merged --search ${revertedCommit} --json number`]: JSON.stringify([
        { number: 2 },
      ]),
    });

    const result = expectSuccess(improve(f, ['findings'], gh.env));

    expect(parsed(result.stdout).reverts).toEqual([
      {
        commit: afterOldestMerge,
        subject: 'Revert "base"',
        reverted: revertedCommit,
        body: `This reverts commit ${revertedCommit}.\n\n本番で落ちたので戻す。`,
        pullRequests: [2],
      },
    ]);
  });
});

test('improve countは同じPRの指摘をまとめ、revertも含め2つ以上のPRにある指摘だけを規則にする', async () => {
  await installedFixture(files, async (f) => {
    const source = join(f.signalsOutsideRepo, 'findings.json');
    const items = join(f.signalsOutsideRepo, 'items.json');
    await writeFile(
      source,
      JSON.stringify({
        pullRequests: [{ number: 12 }, { number: 8 }],
        reverts: [{ pullRequests: [3] }],
      }),
    );
    expectSuccess(improve(f, ['start', 'lint'], (await fakeGh(f, readyToRun)).env));
    const count = () => improve(f, ['count', source, '--items', items], {});
    const repeated = { issue: '余白', pr: 12 };
    await writeFile(
      items,
      JSON.stringify([repeated, repeated, { issue: '色', pr: 8 }, { issue: '色', pr: 3 }]),
    );
    const first = expectSuccess(count());
    expect(parsed(first.stdout)).toEqual({
      rules: [{ issue: '色', prs: [3, 8] }],
      candidates: [{ issue: '余白', prs: [12] }],
    });
    const report = () => expectSuccess(improve(f, ['body', 'report'], {})).stdout;
    expect(report()).toContain('閾値未満: 余白 (#12、重複を除き1 PR)');
    expect(report()).not.toContain('色');
    expect(expectSuccess(count()).stdout).toBe(first.stdout);
    await writeFile(items, '[]');
    expect(parsed(expectSuccess(count()).stdout)).toEqual({ rules: [], candidates: [] });
    expect(report()).toContain('## 候補\n\nなし');
    for (const invalid of [
      '{',
      '{}',
      '[null]',
      '[{"issue":" ","pr":8}]',
      '[{"issue":"色","pr":99}]',
      '[{"issue":"色","pr":"8"}]',
    ]) {
      await writeFile(items, invalid);
      expect(expectFailure(count()).stdout).toBe('');
    }
    expect(git(f.repo, 'status', '--porcelain')).toBe('');
  });
});

test('improve reviewは規則ごとに最後の改善PRを起点にして以後のPRだけを返す', async () => {
  await installedFixture(files, async (f) => {
    const source = join(f.signalsOutsideRepo, 'findings.json');
    const items = join(f.signalsOutsideRepo, 'items.json');
    const merged = [5, 4, 3, 2, 1].map((number) => ({
      number,
      headRefName: number === 4 ? 'other' : 'rein/improve-lint-' + String(number),
      mergedAt: `2026-10-0${number}T10:00:00Z`,
    }));
    await writeFile(source, JSON.stringify({ merged }));
    const review = () => improve(f, ['review', source, '--items', items], {});
    await writeFile(
      items,
      JSON.stringify([
        { rule: 'A', pr: 3 },
        { rule: 'A', pr: 1 },
        { rule: 'B', pr: 5 },
      ]),
    );
    expect(JSON.parse(expectSuccess(review()).stdout)).toEqual([
      { rule: 'A', origin: 3, prs: [5, 4] },
      { rule: 'B', origin: 5, prs: [] },
    ]);
    for (const pr of [4, 6]) {
      await writeFile(items, JSON.stringify([{ rule: 'A', pr }]));
      expectFailure(review());
    }
  });
});

test('improve diagnoseは違反だけを検出した規則を既存の違反があれば警告、なければエラーにする', async () => {
  await installedFixture(files, async (f) => {
    const path = join(f.signalsOutsideRepo, 'diagnostics.json');
    const diagnose = () => improve(f, ['diagnose', path], {});
    for (const [existing, severity] of [
      [0, 'error'],
      [1, 'warning'],
    ] as const) {
      await writeFile(path, JSON.stringify({ invalid: 1, valid: 0, existing }));
      expect(parsed(expectSuccess(diagnose()).stdout)).toEqual({ severity });
    }
    for (const counts of [
      { invalid: 0, valid: 0, existing: 1 },
      { invalid: 1, valid: 1, existing: 0 },
      { invalid: 1, valid: 0, existing: -1 },
      { invalid: 1, valid: 0 },
    ]) {
      await writeFile(path, JSON.stringify(counts));
      expect(expectFailure(diagnose()).stdout).toBe('');
    }
  });
});

test('improve scanは読めた変異を残し、失敗・壊れた一覧・時間切れの後も次のモジュールを調べる', async () => {
  await installedFixture(files, async (f) => {
    const report = { survived: [], uncovered: [], timedOut: [], errors: [] };
    await writeFile(
      join(f.repo, 'list.ts'),
      `
const name = process.argv.at(-1);
if (name === 'slow.ts') await Bun.sleep(60000);
const report = ${JSON.stringify(report)};
if (name === 'missing.ts') report.survived.push({key:'k'});
console.log(name === 'bad.ts' ? '{}' : JSON.stringify(report));
if (name === 'failed.ts') process.exit(1);
`,
    );
    await setScript(f, 'mutation', 'bun list.ts');
    const scan = (...modules: string[]) =>
      improve(f, ['scan', ...modules.flatMap((module) => ['--module', module])], {});
    expect(parsed(expectSuccess(scan('ok.ts')).stdout)).toEqual({
      results: [{ module: 'ok.ts', report }],
      incomplete: [],
    });
    const partial = expectFailure(
      improve(
        f,
        [
          'scan',
          '--timeout-ms',
          '1500',
          '--module',
          'failed.ts',
          '--module',
          'bad.ts',
          '--module',
          'slow.ts',
          '--module',
          'ok.ts',
        ],
        {},
      ),
    );
    expect(parsed(partial.stdout)).toEqual({
      results: [
        { module: 'failed.ts', report },
        { module: 'ok.ts', report },
      ],
      incomplete: [
        { module: 'failed.ts', reason: '終了1' },
        { module: 'bad.ts', reason: '一覧のJSONを読めません' },
        { module: 'slow.ts', reason: '時間切れ' },
      ],
    });
    expectFailure(scan('missing.ts'));
    expectFailure(scan());
    expectFailure(scan('--help'));
    expectFailure(improve(f, ['scan', '--module', 'ok.ts', '--timeout-ms', '0'], {}));
  });
});

test('improve verifyは指定した鍵がkilledのときだけ成功し、未検出でも判定を返す', async () => {
  await installedFixture(files, async (f) => {
    await writeFile(
      join(f.repo, 'judge.ts'),
      `
const [path,flag,key] = process.argv.slice(2);
if (flag !== '--key') process.exit(1);
console.log(JSON.stringify({path,key:process.env.WRONG ?? key,verdict:process.env.VERDICT,unobserved:process.env.UNOBSERVED}));
`,
    );
    await setScript(f, 'mutation', 'bun judge.ts');
    const gh = await fakeGh(f, readyToRun);
    const start = () => expectSuccess(improve(f, ['start', 'tests'], gh.env));
    start();
    const args = ['verify', 'src/input.ts', '--key', 'a b'];
    const ok = expectSuccess(improve(f, args, { VERDICT: 'killed' }));
    expect(parsed(ok.stdout)).toEqual({ path: 'src/input.ts', key: 'a b', verdict: 'killed' });
    const body = () => expectSuccess(improve(f, ['body', 'tests'], {})).stdout;
    expect(body()).toContain(
      '## 埋めていない壊し方\n\n- src/input.ts a b: killed（既存テストで検出済み）',
    );
    expect(body().split('## 記録')[0]).not.toContain('a b');
    start();
    expect(body()).not.toContain('a b');
    expectFailure(improve(f, args, { VERDICT: 'killed', UNOBSERVED: '1' }));
    expect(body()).toContain('## 埋めていない壊し方\n\n- src/input.ts a b: killed（観測不能）');
    for (const verdict of ['survived', 'uncovered', 'timedOut', 'error']) {
      expect(parsed(expectFailure(improve(f, args, { VERDICT: verdict })).stdout).verdict).toBe(
        verdict,
      );
    }
    expectFailure(improve(f, args, { WRONG: 'other', VERDICT: 'killed' }));
    expectFailure(improve(f, ['verify', 'src/input.ts'], {}));
  });
});

test('improve bodyは同じ編集で検出した別の変異を変更前の検証結果で区別する', async () => {
  await installedFixture(files, async (f) => {
    await writeFile(
      join(f.repo, 'judge.ts'),
      'console.log(JSON.stringify({key:process.argv.at(-1),verdict:process.env.VERDICT}));',
    );
    await setScript(f, 'mutation', 'bun judge.ts');
    const gh = await fakeGh(f, readyToRun);
    expectSuccess(improve(f, ['start', 'tests'], gh.env));
    const plan = join(f.signalsOutsideRepo, 'changes.json');
    const verify = (key: string, verdict = 'killed', ...options: string[]) =>
      improve(f, ['verify', 'src/input.ts', '--key', key, ...options], { VERDICT: verdict });
    expectFailure(verify('sibling', 'uncovered'));
    expectSuccess(verify('existing'));
    await writeFile(
      plan,
      JSON.stringify([{ path: 'test/new.test.ts', before: null, after: passingTest }]),
    );
    expectSuccess(verify('existing', 'killed', '--items', plan));
    expectSuccess(verify('sibling'));
    expectSuccess(verify('unknown'));
    const body = expectSuccess(improve(f, ['body', 'tests'], {})).stdout;
    expect(body).toContain(
      '## 埋めた壊し方\n\n- src/input.ts sibling: uncovered → killed、test/new.test.ts',
    );
    expect(body).toContain(
      '## 埋めていない壊し方\n\n- src/input.ts existing: killed（既存テストで検出済み） → killed（既存テストで検出済み）',
    );
    expect(body).toContain('unknown: killed（変更前の検出状況は未確認）');
  });
});

test('improve acceptは記録を作り、同じ理由なら変更せず、衝突や壊れた記録を上書きしない', async () => {
  await installedFixture(files, async (f) => {
    const file = join(f.repo, 'mutator.accepted.json');
    const accept = (key: string, reason: string) =>
      improve(f, ['accept', '--key', key, '--reason', reason], {});
    expectFailure(accept('a', ' '));
    expectFailure(accept('', '理由'));
    expect(existsSync(file)).toBe(false);
    expectSuccess(accept('a', '同じ動作'));
    expect(parsed(await readFile(file, 'utf8'))).toEqual({ a: { reason: '同じ動作' } });
    const existing = '{"a":{"reason":"同じ動作","extra":true}}\n';
    await writeFile(file, existing);
    expectSuccess(accept('a', '同じ動作'));
    expectFailure(accept('a', '別の理由'));
    expect(await readFile(file, 'utf8')).toBe(existing);
    expectSuccess(accept('b', '不要'));
    expect(parsed(await readFile(file, 'utf8'))).toEqual({
      a: { reason: '同じ動作', extra: true },
      b: { reason: '不要' },
    });
    for (const broken of ['{', '[]', '{"x":{}}']) {
      await writeFile(file, broken);
      expectFailure(accept('c', '理由'));
      expect(await readFile(file, 'utf8')).toBe(broken);
    }
  });
});

test('improve verifyは今回のテスト差分だけを検査し、未検出なら新規ファイルと変更を戻し、検出したら残す', async () => {
  await installedFixture(files, async (f) => {
    const plan = join(f.signalsOutsideRepo, 'changes.json');
    const path = 'test/a.test.ts';
    const added = 'test/new.test.ts';
    const original = files['test/a.test.ts'] + '\n';
    const next = original + passingTest;
    await writeFile(
      join(f.repo, 'judge.ts'),
      `
import {readFileSync,existsSync} from 'node:fs';
if (!existsSync('test/new.test.ts') || readFileSync('test/a.test.ts','utf8') !== ${JSON.stringify(next)}) process.exit(1);
console.log(JSON.stringify({key:'k',verdict:process.env.VERDICT,path:'src/input.ts',line:7,rule:'boundary',original:'>=',replacement:'>'}));
`,
    );
    await setScript(f, 'mutation', 'bun judge.ts');
    await writeFile(join(f.repo, path), original);
    commitFixture(f.repo, 'judge');
    const gh = await fakeGh(f, readyToRun);
    const start = () => expectSuccess(improve(f, ['start', 'tests'], gh.env));
    start();
    const args = ['verify', 'src/input.ts', '--key', 'k', '--items', plan];
    await writeFile(
      plan,
      JSON.stringify([
        { path, before: original, after: next },
        { path: added, before: null, after: passingTest },
      ]),
    );
    const missed = expectFailure(improve(f, args, { VERDICT: 'survived' }));
    expect(parsed(missed.stdout).verdict).toBe('survived');
    expect(await readFile(join(f.repo, path), 'utf8')).toBe(original);
    expect(existsSync(join(f.repo, added))).toBe(false);
    expectSuccess(improve(f, args, { VERDICT: 'killed' }));
    const body = expectSuccess(improve(f, ['body', 'tests'], {})).stdout;
    expect(body).toContain('## 埋めた壊し方\n\n- src/input.ts k: survived → killed');
    expect(body).toContain('src/input.ts:7 boundary ">=" → ">"');
    expect(body).toContain('test/a.test.ts、test/new.test.ts');
    expectSuccess(improve(f, args.slice(0, 4), { VERDICT: 'killed' }));
    const rechecked = expectSuccess(improve(f, ['body', 'tests'], {})).stdout;
    expect(rechecked).toContain('## 埋めた壊し方\n\n- src/input.ts k: survived → killed → killed');
    expect(rechecked).not.toContain('既存テストで検出済み');
    expect(await readFile(join(f.repo, path), 'utf8')).toBe(next);
    expect(await readFile(join(f.repo, added), 'utf8')).toBe(passingTest);
    expectFailure(improve(f, args, { VERDICT: 'killed' }));
    await writeFile(
      plan,
      JSON.stringify([{ path: 'src/input.ts', before: files['src/input.ts'], after: 'x' }]),
    );
    expectFailure(improve(f, args, { VERDICT: 'killed' }));
    expect(await readFile(join(f.repo, 'src/input.ts'), 'utf8')).toBe(files['src/input.ts']);
  });
});

test('improve apply lintは例の検査が通ってもfeedbackが失敗した規則を戻す', async () => {
  await installedFixture({ ...files, '.oxlintrc.json': '{}\n' }, async (f) => {
    const path = '.oxlintrc.json';
    const plan = join(f.signalsOutsideRepo, 'plan.json');
    const after = '{"rules":{"eqeqeq":"error"}}\n';
    await writeFile(plan, JSON.stringify([{ path, before: '{}\n', after }]));
    await setScript(
      f,
      'check:feedback',
      `bun -e 'process.exit((await Bun.file(".oxlintrc.json").json()).rules ? 1 : 0)'`,
    );
    const apply = () =>
      improve(f, ['apply', 'lint', '--items', plan, '--', 'bun', '-e', 'console.log(1)'], {});
    expectFailure(apply());
    expect(await readFile(join(f.repo, path), 'utf8')).toBe('{}\n');
    await setScript(f, 'check:feedback', 'echo ok');
    expect(parsed(expectSuccess(apply()).stdout)).toEqual({ applied: true });
    expect(await readFile(join(f.repo, path), 'utf8')).toBe(after);
  });
});

test('improve apply lintは明示した規則の追加・修正・撤回を検査し、失敗時には他の編集を残して戻す', async () => {
  await installedFixture(
    { ...files, '.oxlintrc.json': '{}\n', 'ast-grep/old.yml': 'old\n' },
    async (f) => {
      const path = '.oxlintrc.json';
      const old = 'ast-grep/old.yml';
      const added = 'ast-grep/new.yml';
      const plan = join(f.signalsOutsideRepo, 'plan.json');
      const edits = [
        { path, before: '{}\n', after: '{"rules":{}}\n' },
        { path: old, before: 'old\n', after: null },
        { path: added, before: null, after: 'new\n' },
      ];
      const read = (name: string) => readFile(join(f.repo, name), 'utf8');
      const apply = (command: string) =>
        improve(f, ['apply', 'lint', '--items', plan, '--', 'bun', '-e', command], {});
      await writeFile(plan, JSON.stringify(edits));
      expectFailure(apply('process.exit(1)'));
      expect(await read(path)).toBe('{}\n');
      expect(await read(old)).toBe('old\n');
      expect(existsSync(join(f.repo, added))).toBe(false);
      expectFailure(apply("await Bun.write('.oxlintrc.json','concurrent');process.exit(1)"));
      expect(await read(path)).toBe('concurrent');
      expect(await read(old)).toBe('old\n');
      expect(existsSync(join(f.repo, added))).toBe(false);
      expectFailure(apply('process.exit(0)'));
      expect(await read(path)).toBe('concurrent');
      await writeFile(join(f.repo, path), '{}\n');
      expectSuccess(apply("if(await Bun.file('ast-grep/old.yml').exists())process.exit(1)"));
      expect(existsSync(join(f.repo, old))).toBe(false);
      expect(await read(added)).toBe('new\n');
      expect(await read(path)).toBe('{"rules":{}}\n');
      for (const name of [
        '../outside.yml',
        '.git/config',
        'src/input.ts',
        'package.json',
        '.github/workflows/ci.yml',
      ]) {
        await writeFile(plan, JSON.stringify([{ path: name, before: null, after: 'x' }]));
        expectFailure(apply('process.exit(0)'));
      }
    },
  );
});

test('improve prはcommitとpushの失敗後に同じbranchで再開し、違う本文・追加変更・別のリモートcommitなら止まる', async () => {
  await installedFixture(files, async (f) => {
    await setScript(f, 'check:feedback', 'echo ok');
    const origin = addOrigin(f);
    await writeFile(join(f.repo, 'test/a.test.ts'), passingTest);
    const body = await bodyFile(f, 'tests');
    const args = ['pr', 'tests', '--title', '提案', '--body-file', body];
    const gh = await fakeGh(f, {
      ...defaultBranchIsMain,
      'pr list': '[]',
      'pr create': pullRequestUrl,
    });
    const invoke = () => improve(f, args, gh.env);
    const commitHook = join(f.repo, '.git/hooks/pre-commit');
    const pushHook = join(f.repo, '.git/hooks/pre-push');
    for (const hook of [commitHook, pushHook]) {
      await writeFile(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    }
    expectFailure(invoke());
    const branch = git(f.repo, 'branch', '--show-current');
    expect(branch).toStartWith('rein/improve-tests-');
    await unlink(commitHook);
    const target = join(f.repo, 'test/a.test.ts');
    await writeFile(target, '別の作業');
    git(f.repo, 'add', 'test/a.test.ts');
    await writeFile(target, passingTest);
    expectFailure(invoke());
    expect(git(f.repo, 'show', ':test/a.test.ts')).toBe('別の作業');
    git(f.repo, 'add', 'test/a.test.ts');
    expectFailure(invoke());
    expect(git(f.repo, 'branch', '--show-current')).toBe(branch);
    const commit = git(f.repo, 'rev-parse', 'HEAD');
    expect(git(f.repo, 'log', '-1', '--format=%s')).toBe('提案');
    await unlink(pushHook);
    const text = await readFile(body, 'utf8');
    await writeFile(body, text + '変更');
    expectFailure(invoke());
    await writeFile(body, text);
    const extra = join(f.repo, 'test/extra.test.ts');
    await writeFile(extra, passingTest);
    expectFailure(invoke());
    await unlink(extra);
    expect(branchesOf(origin)).toEqual(['main']);
    git(origin, 'branch', branch, 'main');
    expectFailure(invoke());
    expect(git(origin, 'rev-parse', branch)).toBe(git(origin, 'rev-parse', 'main'));
    git(origin, 'branch', '-d', branch);
    expect(parsed(expectSuccess(invoke()).stdout)).toEqual({ branch, url: pullRequestUrl });
    expect(git(origin, 'rev-parse', branch)).toBe(commit);
    expect(git(f.repo, 'rev-list', '--count', 'main..HEAD')).toBe('1');
  });
});

test('improve prは作成の応答を失っても同じcommitのdraft PRがあれば再作成せず返す', async () => {
  await installedFixture(files, async (f) => {
    await setScript(f, 'check:feedback', 'echo ok');
    addOrigin(f);
    await writeFile(join(f.repo, '.oxlintrc.json'), '{}\n');
    const args = [
      'pr',
      'lint',
      '--title',
      'lint',
      '--body-file',
      await bodyFile(f, 'lint'),
      '--path',
      '.oxlintrc.json',
    ];
    const gh = await fakeGh(f, {
      ...defaultBranchIsMain,
      'pr create': { status: 1, stderr: '接続切断' },
    });
    expectFailure(improve(f, args, gh.env));
    const branch = git(f.repo, 'branch', '--show-current');
    const headRefOid = git(f.repo, 'rev-parse', 'HEAD');
    const pr = {
      headRefName: branch,
      headRefOid,
      baseRefName: 'main',
      isDraft: true,
      isCrossRepository: false,
      state: 'OPEN',
      url: pullRequestUrl,
    };
    for (const mismatch of [
      { headRefOid: 'other' },
      { state: 'CLOSED' },
      { baseRefName: 'other' },
      { isCrossRepository: true },
    ]) {
      const retry = await fakeGh(f, {
        ...defaultBranchIsMain,
        'pr list': JSON.stringify([{ ...pr, ...mismatch }]),
      });
      expectFailure(improve(f, args, retry.env));
    }
    const retry = await fakeGh(f, { ...defaultBranchIsMain, 'pr list': JSON.stringify([pr]) });
    expect(parsed(expectSuccess(improve(f, args, retry.env)).stdout)).toEqual({
      branch,
      url: pullRequestUrl,
    });
    expect((await retry.calls()).some((call) => call.startsWith('pr create'))).toBe(false);
  });
});

test('improve apply lintはcheckout内の..で始まるファイルを差分に使わない', async () => {
  await installedFixture(files, async (f) => {
    const path = join(f.repo, '..changes.json');
    await writeFile(path, JSON.stringify([{ path: '.oxlintrc.json', before: null, after: '{}' }]));
    expectFailure(
      improve(f, ['apply', 'lint', '--items', path, '--', 'bun', '-e', 'process.exit(0)'], {}),
    );
    expect(existsSync(join(f.repo, '.oxlintrc.json'))).toBe(false);
  });
});

test('improve prはpush後にPRがなければ同じcommitで作成を再試行し、再開まで定期実行を止める', async () => {
  await installedFixture(files, async (f) => {
    await setScript(f, 'check:feedback', 'echo ok');
    addOrigin(f);
    await writeFile(join(f.repo, 'test/a.test.ts'), passingTest);
    const args = ['pr', 'tests', '--title', '再開', '--body-file', await bodyFile(f, 'tests')];
    const gh = await fakeGh(f, {
      ...defaultBranchIsMain,
      'pr create': { status: 1, stderr: 'APIエラー' },
    });
    expectFailure(improve(f, args, gh.env));
    const branch = git(f.repo, 'branch', '--show-current');
    const commit = git(f.repo, 'rev-parse', 'HEAD');
    const blocked = expectFailure(
      improve(
        f,
        ['run', 'tests', '--module', 'src/*.ts', '--', process.execPath, '-e', 'process.exit(0)'],
        gh.env,
      ),
    );
    expect(blocked.stderr).toContain('未完了');
    expect(git(f.repo, 'branch', '--show-current')).toBe(branch);
    const retry = await fakeGh(f, {
      ...defaultBranchIsMain,
      'pr list': '[]',
      'pr create': pullRequestUrl,
    });
    expect(parsed(expectSuccess(improve(f, args, retry.env)).stdout)).toEqual({
      branch,
      url: pullRequestUrl,
    });
    expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(commit);
    expect(existsSync(join(f.repo, '.git/rein/pending-pr.json'))).toBe(false);
  });
});
