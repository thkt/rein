import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fakeCommand } from './support/improve.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { isRecord } from './support/json.ts';
import { files, installedFixture } from './support/rein-batch.ts';
import type { Fixture } from './support/rein-batch.ts';
import { commitFixture, git } from './support/runner-affected.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';
import { createConfiguredFixture, improve, parsed, setScript } from './support/improve-cli.ts';

useDefaultTimeout();

const configuredFixture = createConfiguredFixture();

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
  const pkg = await readPackage(f);
  await writeFile(
    join(f.repo, 'package.json'),
    JSON.stringify({ ...pkg, packageManager: manager + '@1.0.0' }),
  );
  commitFixture(f.repo, manager);
}

async function readPackage(f: Fixture) {
  const pkg: unknown = JSON.parse(await readFile(join(f.repo, 'package.json'), 'utf8'));
  assert(isRecord(pkg) && isRecord(pkg.scripts) && isRecord(pkg.devDependencies));
  return { ...pkg, scripts: pkg.scripts, devDependencies: pkg.devDependencies };
}

test('末尾に空白がある作業ツリー内の差分をimprove apply lintが拒否する', async () => {
  await configuredFixture(async (f) => {
    const repo = f.repo + ' ';
    git(f.repo, 'worktree', 'add', '--detach', repo);
    await writeFile(join(repo, 'edits.json'), '[]');
    const result = expectFailure(
      improve({ ...f, repo }, ['apply', 'lint', '--items', 'edits.json', '--', 'true'], {}),
    );
    expect(result.stderr).toContain('--itemsはcheckoutの外に置いてください: edits.json');
  });
});

const managers = [
  ['bun', ['add', '--dev', '--exact', '--trust']],
  ['npm', ['install', '--save-dev', '--save-exact']],
  ['pnpm', ['add', '--save-dev', '--save-exact', '--allow-build=@ast-grep/cli']],
] as const;

const sgconfig = 'ruleDirs:\n  - ast-grep/rules\ntestConfigs:\n  - testDir: ast-grep/rule-tests\n';

for (const [manager, install] of managers) {
  test(`improve ast-grep-initは、${manager}のrepoにsgconfig.ymlが無ければ、@ast-grep/cliを固定の版で入れ、sgconfig.ymlと規則のディレクトリを作り、check:feedbackの先頭でast-grep scanを走らせる`, async () => {
    await configuredFixture(async (f) => {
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
  await configuredFixture(async (f) => {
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
  await configuredFixture(async (f) => {
    await setScript(f, 'check:feedback', 'echo ok');
    const { env } = await fakeManager(f, 'bun');

    const result = expectFailure(improve(f, ['ast-grep-init'], { ...env, INSTALL_FAILS: '1' }));

    expect(result.stderr).toContain('@ast-grep/cliを入れられません');
    expect(existsSync(join(f.repo, 'sgconfig.yml'))).toBe(false);
    expect((await readPackage(f)).scripts['check:feedback']).toBe('echo ok');
  });
});

test('improve ast-grep-initは、package.jsonのscriptsにcheck:feedbackが無いと、何も入れずに終了1で終わる', async () => {
  await configuredFixture(async (f) => {
    await setScript(f, 'check:feedback', undefined);
    const { env, log } = await fakeManager(f, 'bun');

    const result = expectFailure(improve(f, ['ast-grep-init'], env));

    expect(result.stderr).toContain('package.jsonのscriptsにcheck:feedbackがありません');
    expect(existsSync(log)).toBe(false);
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

test('improve apply lintはcheckout内の..で始まるファイルを差分に使わない', async () => {
  await configuredFixture(async (f) => {
    const path = join(f.repo, '..changes.json');
    await writeFile(path, JSON.stringify([{ path: '.oxlintrc.json', before: null, after: '{}' }]));
    expectFailure(
      improve(f, ['apply', 'lint', '--items', path, '--', 'bun', '-e', 'process.exit(0)'], {}),
    );
    expect(existsSync(join(f.repo, '.oxlintrc.json'))).toBe(false);
  });
});

test('local lintの集計は同一PRの重複を除き、異なる2件から規則にする', async () => {
  await configuredFixture(async (f) => {
    const source = join(f.signalsOutsideRepo, 'source.json');
    const items = join(f.signalsOutsideRepo, 'items.json');
    await writeFile(
      source,
      JSON.stringify({ pullRequests: [{ number: 1 }, { number: 2 }], reverts: [] }),
    );
    const repeated = { issue: '余白', pr: 1 };
    await writeFile(
      items,
      JSON.stringify([repeated, repeated, { issue: '色', pr: 1 }, { issue: '色', pr: 2 }]),
    );
    const result = expectSuccess(improve(f, ['count', source, '--items', items], {}));
    expect(parsed(result.stdout)).toEqual({
      rules: [{ issue: '色', prs: [1, 2] }],
      candidates: [{ issue: '余白', prs: [1] }],
    });
  });
});

const point = (column: number) => ({ line: 1, column });

test('local lintはGitの各版と許容例を実行し、検証した規則だけをfeedback後に残す', async () => {
  await installedFixture(
    {
      ...files,
      'sgconfig.yml': 'ruleDirs: [ast-grep/rules]\n',
      'a.ts': '/*😀*/ bad();',
      'b.ts': 'bad();',
    },
    async (f) => {
      const bin = join(f.repo, 'node_modules/.bin/ast-grep');
      await mkdir(join(f.repo, 'node_modules/.bin'), { recursive: true });
      await mkdir(join(f.repo, 'ast-grep/rules'), { recursive: true });
      const head = () => git(f.repo, 'rev-parse', 'HEAD').trim();
      const old = head();
      await writeFile(join(f.repo, 'a.ts'), '/*😀*/ good();');
      await writeFile(join(f.repo, 'b.ts'), 'good();');
      commitFixture(f.repo, 'fixed');
      const current = head();

      const prs = ['a.ts', 'b.ts'].map((path, i) => {
        const column = i === 0 ? 8 : 1;
        const base = { path, source: '#' + (i + 1), start: point(column), end: point(column + 5) };
        return {
          pr: i + 1,
          before: { ...base, revision: old },
          after: { ...base, revision: current },
        };
      });
      const valid = {
        source: '自作',
        path: 'ok.ts',
        code: 'good();',
        start: point(1),
        end: point(7),
      };
      const issue = 'avoid bad';
      const plan = { issue, rule: 'no-bad', prs, valid: [valid], existing: 15 };
      const count = join(f.signalsOutsideRepo, 'count');
      const items = join(f.signalsOutsideRepo, 'items');
      const edits = join(f.signalsOutsideRepo, 'edits');
      const path = 'ast-grep/rules/no-bad.yml';
      const after = 'id: no-bad\nlanguage: TypeScript\nseverity: error\nrule:\n  pattern: bad()\n';
      const change = async (text: string) =>
        writeFile(edits, JSON.stringify([{ path, before: null, after: text }]));
      await change(after);
      await writeFile(count, JSON.stringify({ rules: [{ issue, prs: [1, 2] }] }));
      await writeFile(items, JSON.stringify(plan));
      const check = (...args: string[]) =>
        improve(
          f,
          ['local', 'lint', '--count', count, '--items', items, '--edits', edits, ...args],
          {},
        );
      expectFailure(check());
      await symlink(join(import.meta.dir, '../node_modules/.bin/ast-grep'), bin);
      const result = parsed(expectSuccess(check()).stdout);
      expect(result.evidence).toMatchObject({
        existing: 0,
        prs: [
          { before: { exit: 1, diagnostics: [{ column: 8 }] }, after: { exit: 0 } },
          { before: { exit: 1 }, after: { exit: 0 } },
        ],
      });
      assert(typeof result.approval === 'string');
      const apply = () => check('--approve', String(result.approval));
      const target = join(f.repo, path);
      expect(existsSync(target)).toBe(false);
      await change(after + 'message: changed\n');
      expectFailure(apply());
      await change(after);
      await writeFile(
        items,
        JSON.stringify({
          ...plan,
          valid: [{ ...valid, code: 'bad();', diagnostics: [], status: 'ok' }],
        }),
      );
      expect(expectFailure(check()).stdout).toContain('誤検知');
      const first = prs[0];
      assert(first);
      await writeFile(
        items,
        JSON.stringify({
          ...plan,
          prs: [{ ...first, before: { ...first.before, start: point(9) } }, prs[1]],
        }),
      );
      expect(expectFailure(check()).stdout).toContain('見逃し');
      await writeFile(join(f.repo, 'extra.ts'), 'bad();');
      await writeFile(items, JSON.stringify(plan));
      expect(expectFailure(check()).stdout).toContain('既存 1件');
      const projectFile = join(f.repo, 'sgconfig.yml');
      const original = await readFile(projectFile, 'utf8');
      for (const globs of ['{Tsx: ["*.ts"]}', '{}']) {
        await writeFile(projectFile, original + 'languageGlobs: ' + globs + '\n');
        for (const invoke of [check, apply]) {
          const held = parsed(expectFailure(invoke()).stdout);
          expect(held.report).toContain('languageGlobs');
          expect(held).not.toHaveProperty('approval');
          expect(existsSync(target)).toBe(false);
        }
      }
      await writeFile(projectFile, original);
      await change(after.replace('error', 'warning'));
      expect(parsed(expectSuccess(check()).stdout).severity).toBe('warning');
      await unlink(join(f.repo, 'extra.ts'));
      await change(after);
      for (const invalid of [
        { valid: [] },
        { prs: [{ ...first, before: { ...first.before, code: 'good();' } }, prs[1]] },
        { valid: [{ ...valid, revision: 'a'.repeat(64) }] },
        { valid: [{ ...valid, end: point(20) }] },
      ]) {
        await writeFile(items, JSON.stringify({ ...plan, ...invalid }));
        expectFailure(check());
      }
      await writeFile(items, JSON.stringify(plan));
      await change(after.replace('bad()', 'missing()'));
      expect(expectFailure(check()).stdout).toContain('見逃し');
      await change(after);
      await setScript(f, 'check:feedback', 'echo retained > other.txt && exit 1');
      expectFailure(apply());
      expect(existsSync(target)).toBe(false);
      expect(await readFile(join(f.repo, 'other.txt'), 'utf8')).toContain('retained');
      await setScript(f, 'check:feedback', 'ast-grep scan');
      const ignore = join(f.repo, 'ast-grep/rules/.ignore');
      const other = join(f.repo, 'ast-grep/rules/other.yml');
      const substitute = after.replace('bad()', 'missing()');
      await writeFile(ignore, 'no-bad.yml\n');
      expectFailure(apply());
      expect(existsSync(target)).toBe(false);
      await writeFile(other, substitute);
      expect(expectFailure(apply()).stderr).toContain('規則ID no-bad');
      expect(existsSync(target)).toBe(false);
      expect(await readFile(other, 'utf8')).toBe(substitute);
      await unlink(ignore);
      await writeFile(other, substitute.replace('no-bad', 'no-bad-extra'));
      expect(parsed(expectSuccess(apply()).stdout).applied).toBe(true);
      expect(await readFile(target, 'utf8')).toBe(after);

      await mkdir(join(f.repo, 'extra/nested'), { recursive: true });
      await writeFile(projectFile, 'ruleDirs: [ast-grep/rules, extra]\n');
      const alternate = join(f.repo, 'extra/nested/rules.yaml');
      let before = after;
      for (const id of ['no-bad', 'no-bad2', '001']) {
        const updated = after.replace('no-bad', JSON.stringify(id)) + 'message: updated\n';
        await writeFile(items, JSON.stringify({ ...plan, rule: id }));
        await writeFile(edits, JSON.stringify([{ path, before, after: updated }]));
        const update = parsed(expectSuccess(check()).stdout);
        const approve = () => check('--approve', String(update.approval));
        const shadow =
          substitute.replace('no-bad', 'first') + '---\n' + substitute.replace('no-bad', id);
        await writeFile(ignore, 'no-bad.yml\n');
        await writeFile(alternate, shadow);
        expect(expectFailure(approve()).stderr).toContain('規則ID ' + id);
        expect(await readFile(target, 'utf8')).toBe(before);
        expect(await readFile(alternate, 'utf8')).toBe(shadow);
        await unlink(ignore);
        await writeFile(alternate, substitute.replace('no-bad', '123') + '---\n');
        expectSuccess(approve());
        expect(await readFile(target, 'utf8')).toBe(updated);
        before = updated;
      }

      await writeFile(target, 'id: [');
      await writeFile(items, JSON.stringify(plan));
      await writeFile(edits, JSON.stringify([{ path, before: 'id: [', after }]));
      const repair = parsed(expectSuccess(check()).stdout);
      expectSuccess(check('--approve', String(repair.approval)));
      expect(await readFile(target, 'utf8')).toBe(after);
    },
  );
});
