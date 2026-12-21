import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  mkdir,
  readFile,
  unlink,
  writeFile,
  stat,
  chmod,
  symlink,
  readlink,
} from 'node:fs/promises';
import { join } from 'node:path';

import {
  addOrigin,
  authenticated,
  bodyHeadings,
  defaultBranchIsMain,
  diagnosticExamples,
  fakeAgent,
  fakeCommand,
  fakeGh,
  filledBody,
  finishing,
  passingTest,
  readyToRun,
  reportFile,
  resultFile,
} from './support/improve.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { isRecord, isStringArray } from './support/json.ts';
import {
  config,
  files,
  fixture,
  header,
  installed,
  installedFixture,
  installedFixtureWithModules,
  run,
} from './support/rein-batch.ts';
import type { Fixture } from './support/rein-batch.ts';

import { commitFixture, git, reusableFixture } from './support/runner-affected.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

const configuredFixture = reusableFixture(installedFixture, files);

test('設定済みのコピー間で作業ツリー、Gitの履歴、外部ファイルを共有しない', async () => {
  await configuredFixture(async (first) => {
    const head = git(first.repo, 'rev-parse', 'HEAD');
    await writeFile(join(first.repo, 'src/input.ts'), 'changed');
    commitFixture(first.repo, 'changed');
    await writeFile(join(first.signalsOutsideRepo, 'signal'), 'changed');
    await configuredFixture(async (second) => {
      expect(git(second.repo, 'rev-parse', 'HEAD')).toBe(head);
      expect(git(second.repo, 'status', '--porcelain')).toBe('');
      expect(await readFile(join(second.repo, 'src/input.ts'), 'utf8')).toBe(files['src/input.ts']);
      expect(existsSync(join(second.signalsOutsideRepo, 'signal'))).toBe(false);
      expect(second.runnerTmpdirOutsideRepo).not.toBe(first.runnerTmpdirOutsideRepo);
    });
  });
});

const pullRequestUrl = 'https://github.com/owner/repo/pull/7';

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

function improve(f: Fixture, args: string[], env: NodeJS.ProcessEnv) {
  return run(f, [join(import.meta.dir, '../src/runtime.ts'), 'improve', ...args], env, 60_000);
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

function branchesOf(origin: string) {
  return git(origin, 'branch', '--format=%(refname:short)').split('\n').filter(Boolean);
}

async function writeBody(f: Fixture, text: string) {
  const path = join(f.signalsOutsideRepo, 'body.md');
  await writeFile(path, text);
  return path;
}

function bodyFile(f: Fixture, kind: keyof typeof bodyHeadings) {
  return writeBody(f, filledBody(bodyHeadings[kind]));
}

for (const [kind, script] of [
  ['tests', 'mutation'],
  ['lint', 'check:feedback'],
] as const) {
  test(`improve start ${kind}は、package.jsonのscriptsに${script}が無いと、ghを呼ばずに終了1で終わる`, async () => {
    await configuredFixture(async (f) => {
      await setScript(f, script, undefined);
      const gh = await fakeGh(f, {});

      const result = expectFailure(improve(f, ['start', kind], gh.env));

      expect(result.stderr).toContain(`package.jsonのscriptsに${script}がありません`);
      expect(await gh.calls()).toEqual([]);
    });
  });
}

test('improve startは、作業ツリーに変更があると、ghを呼ばずに終了1で終わり、変更のあるパスを示す', async () => {
  await configuredFixture(async (f) => {
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
    const gh = await fakeGh(f, {});

    const result = expectFailure(improve(f, ['start', 'tests'], gh.env));

    expect(result.stderr).toContain('作業ツリーに変更があります');
    expect(result.stderr).toContain('src/input.ts');
    expect(await gh.calls()).toEqual([]);
  });
});

test('improve startは、ghが認証されていないと、開いているPRを数えずに終了1で終わる', async () => {
  await configuredFixture(async (f) => {
    const gh = await fakeGh(f, {
      'auth status': { status: 1, stderr: 'You are not logged into any GitHub hosts.' },
    });

    const result = expectFailure(improve(f, ['start', 'lint'], gh.env));

    expect(result.stderr).toContain('You are not logged into any GitHub hosts.');
    expect(await gh.calls()).toEqual(['auth status']);
  });
});

test('improve startはtestsとlintのどちらの改善PRが開いていても両方の開始を止める', async () => {
  await configuredFixture(async (f) => {
    for (const open of ['rein/improve-tests-20260101000000', 'rein/improve-lint-20260101000000']) {
      const gh = await fakeGh(f, {
        ...authenticated,
        'pr list --state open': JSON.stringify([
          { headRefName: 'feat/other' },
          { headRefName: open },
        ]),
      });
      for (const kind of ['tests', 'lint']) {
        const result = expectSuccess(improve(f, ['start', kind], gh.env));
        expect(parsed(result.stdout), kind).toEqual({ proceed: false, openPullRequests: [open] });
      }
    }
  });
});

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

test('improve start lintは別の接頭辞のPRを除き、管理ツールごとの検査コマンドを返す', async () => {
  await configuredFixture(async (f) => {
    const gh = await fakeGh(f, {
      ...authenticated,
      'pr list --state open': JSON.stringify([{ headRefName: 'feat/rein/improve-tests-1' }]),
    });
    for (const [manager, checkFeedback, astGrep] of managers) {
      await installRuntimeFor(f, manager);
      const result = expectSuccess(improve(f, ['start', 'lint'], gh.env));
      expect(parsed(result.stdout), manager).toEqual({
        proceed: true,
        steps: expect.arrayContaining(['findings', expect.stringContaining('finish lint')]),
        commands: { checkFeedback, astGrep },
      });
    }
  });
});

test('improve measureは空白でつなぐと同名になる別のdescribeを区別する', async () => {
  const file = 'test/a.test.ts';
  const nested =
    header + "import { describe } from 'bun:test'; describe('g', () => test('a', () => {}));";
  await installedFixture({ ...files, [file]: nested }, async (f) => {
    const saved = join(f.signalsOutsideRepo, 'before.ts');
    await writeFile(saved, header + "test('g a', () => {});");
    const result = improve(f, ['measure', file, '--before', saved], {});
    expect(expectFailure(result).stderr).toContain('テスト名');
  });
});

test('improve measureは作業中のテストと退避版を交互に測り、結果の違いを拒否する', async () => {
  await configuredFixture(async (f) => {
    const file = 'test/a.test.ts';
    const saved = join(f.signalsOutsideRepo, 'before.ts');
    const copies = join(f.signalsOutsideRepo, 'copies');
    const record =
      header +
      `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(copies)}, process.cwd() + '\\n');`;
    const changed = record + "test('a', () => expect(2).toBe(2));";
    await writeFile(join(f.repo, file), changed);
    await writeFile(saved, files[file]);
    const measure = () => improve(f, ['measure', file, '--before', saved], {});
    const { tests, runs, beforeMs, afterMs } = parsed(expectSuccess(measure()).stdout);
    expect(tests).toEqual(['a']);
    assert(Array.isArray(runs));
    const samples = runs.map((r: unknown) => {
      assert(isRecord(r) && typeof r.version === 'string' && typeof r.ms === 'number' && r.ms > 0);
      return { version: r.version, ms: r.ms };
    });
    expect(samples.map((r) => r.version)).toEqual([
      'before',
      'after',
      'after',
      'before',
      'before',
      'after',
    ]);
    const median = (version: string) =>
      samples
        .filter((r) => r.version === version)
        .map((r) => r.ms)
        .toSorted((a, b) => a - b)[1];
    expect(beforeMs).toBe(median('before'));
    expect(afterMs).toBe(median('after'));
    expect(await readFile(saved, 'utf8')).toBe(files[file]);
    expectFailure(improve(f, ['measure', file, '--before', file], {}));
    await writeFile(saved, header + "test('removed', () => {});");
    expect(expectFailure(measure()).stderr).toContain('テスト名');
    await writeFile(saved, header + "test('a', () => {}); test.skip('other', () => {});");
    expect(expectFailure(measure()).stderr).toContain('skip');
    await writeFile(saved, record + "test('a', () => expect(1).toBe(2));");
    expectFailure(measure());
    const roots = (await readFile(copies, 'utf8')).trim().split('\n');
    expect(roots.length).toBeGreaterThanOrEqual(4);
    expect(new Set(roots).size).toBe(roots.length);
    expect(roots.filter((root) => existsSync(root))).toEqual([]);
    expect(await readFile(join(f.repo, file), 'utf8')).toBe(changed);
  });
});

test('Bunの追加故障は例外を握りつぶすlookupと別ファイルの検出を区別し、同じ故障で改善を確認できる', async () => {
  const module = 'src/input.ts';
  const source = 'export function lookup() { return 42; }';
  const from = 'return 42;';
  const to = 'throw new Error("fetch");';
  const weak =
    header +
    `import { lookup } from '../src/input.ts';
test('lookup', () => {
  let value;
  try { value = lookup(); } catch { return; }
  expect(value).toBe(42);
});`;
  const strong =
    header +
    `import { lookup } from '../src/input.ts';
test('success', () => expect(lookup()).toBe(42));`;
  const file = 'test/a.test.ts';
  const other = 'test/b.test.ts';
  await installedFixture(
    { ...files, [module]: source, [file]: weak, [other]: strong },
    async (f) => {
      const plan = join(f.signalsOutsideRepo, 'fault.json');
      const inspect = async (path: string) => {
        await writeFile(plan, JSON.stringify({ test: path, module, faults: [{ from, to }] }));
        return improve(f, ['faults', plan, '--inspect'], {});
      };
      const results = async (path: string) =>
        parsed(expectSuccess(await inspect(path)).stdout).results;
      await writeFile(
        plan,
        JSON.stringify({ test: file, module, faults: [{ from, to, filter: 'lookup' }] }),
      );
      expect(expectFailure(improve(f, ['faults', plan, '--inspect'], {})).stderr).toContain(
        'filterなし',
      );
      expect(await results(file)).toEqual([{ tests: ['lookup'], failed: [] }]);
      expect(await results(other)).toEqual([{ tests: ['success'], failed: ['success'] }]);
      await writeFile(
        join(f.repo, file),
        weak.replace('try { value = lookup(); } catch { return; }', 'value = lookup();'),
      );
      expect(await results(file)).toEqual([{ tests: ['lookup'], failed: ['lookup'] }]);
      await writeFile(join(f.repo, file), strong.replace('toBe(42)', 'toBe(43)'));
      expect(expectFailure(await inspect(file)).stderr).toContain('通常実行で失敗');
      await writeFile(join(f.repo, file), weak + "\ntest.skip('missing', () => {});");
      expect(expectFailure(await inspect(file)).stderr).toContain('skip');
      expect(await readFile(join(f.repo, module), 'utf8')).toBe(source);
    },
  );
});

for (const scenario of ['生成物', 'only', '上書き']) {
  test('faults --inspectは' + scenario + 'で確認できない故障を見逃しにしない', async () => {
    const file = 'test/a.test.ts';
    const module = 'src/input.ts';
    const source = 'export const value = 42;';
    const prepare =
      scenario === '上書き'
        ? "await Bun.write('src/input.ts', " + JSON.stringify(source) + ');'
        : "await Bun.write('gen.ts', Bun.file('src/input.ts'));";
    const fixtureFiles = {
      ...files,
      [module]: source,
      'scripts/gen.ts': prepare,
      'gen.ts': source,
      '.rein.json': JSON.stringify({ ...config, prepare: [process.execPath, 'scripts/gen.ts'] }),
      [file]:
        header +
        (scenario === '生成物'
          ? "import { value } from '../gen.ts';\n"
          : "import { value } from '../src/input.ts';\n") +
        (scenario === 'only' ? "test.only('weak', () => {});\n" : '') +
        "test('strong', () => expect(value).toBe(42));",
    };
    await installedFixture(fixtureFiles, async (f) => {
      const plan = join(f.signalsOutsideRepo, 'fault.json');
      await writeFile(
        plan,
        JSON.stringify({ test: file, module, faults: [{ from: '42', to: '43' }] }),
      );
      const inspect = () => improve(f, ['faults', plan, '--inspect'], { CI: 'false' });
      if (scenario === '生成物') {
        expect(parsed(expectSuccess(inspect()).stdout).results).toEqual([
          { tests: ['strong'], failed: ['strong'] },
        ]);
      } else if (scenario === 'only') {
        expect(expectFailure(inspect()).stderr).toContain('.only');
        expectFailure(
          run(
            f,
            [
              '-u',
              'CI',
              process.execPath,
              join(import.meta.dir, '../src/runtime.ts'),
              'improve',
              'faults',
              plan,
              '--inspect',
            ],
            {},
            60000,
            '/usr/bin/env',
          ),
        );
      } else {
        expect(expectFailure(inspect()).stderr).toContain('prepare');
      }
      expect(await readFile(join(f.repo, module), 'utf8')).toBe(source);
    });
  });
}

test('improve faultsは子の実装だけを写しで壊し、検出するテストが減ると拒否する', async () => {
  const file = 'test/a.test.ts';
  const child = 'scripts/price.ts';
  const source = 'console.log(42);';
  const original =
    header +
    `
for (const name of ['a','b']) test(name, () => {
  const value = Number(Bun.spawnSync([process.execPath, 'scripts/price.ts']).stdout.toString());
  expect(value).toBe(42);
});
`;
  await installedFixture({ ...files, [child]: source, [file]: original }, async (f) => {
    const plan = join(f.signalsOutsideRepo, 'faults.json');
    const saved = join(f.signalsOutsideRepo, 'before.json');
    const define = (from: string, to: string) =>
      writeFile(plan, JSON.stringify({ test: file, module: child, faults: [{ from, to }] }));
    const check = (...args: string[]) => improve(f, ['faults', plan, ...args], {});
    await define('42', '43');
    const result = expectSuccess(check()).stdout;
    expect(parsed(result).results).toEqual([{ tests: ['a', 'b'], failed: ['a', 'b'] }]);
    await writeFile(saved, result);
    const compare = () => check('--compare', saved);
    await writeFile(join(f.repo, file), '\n' + original);
    expectSuccess(compare());
    await writeFile(
      join(f.repo, file),
      original.replace('expect(value)', "if(name==='a') expect(value)"),
    );
    expect(expectFailure(compare()).stderr).toContain('検出結果が変わりました');
    await writeFile(join(f.repo, file), original.replace('toBe(42)', 'toBe(43)'));
    expect(expectFailure(check()).stderr).toContain('通常実行で失敗');
    await writeFile(join(f.repo, file), original);
    await writeFile(join(f.repo, child), source + '\n');
    expect(expectFailure(compare()).stderr).toContain('実装が異なります');
    await writeFile(join(f.repo, child), source);
    await define('42', '41');
    expect(expectFailure(compare()).stderr).toContain('検査条件');
    await define('42', '40+2');
    expect(expectFailure(check()).stderr).toContain('故障を入れても');
    await define('o', 'x');
    expect(expectFailure(check()).stderr).toContain('1か所');
    expect(await readFile(join(f.repo, child), 'utf8')).toBe(source);
  });
});

for (const [extra, diagnostic] of [
  [{ fliter: 'a' }, '未知のキー'],
  [{}, '時間切れ'],
] as const) {
  test('improve faultsは' + diagnostic + 'を故障の検出に数えない', async () => {
    const file = 'test/a.test.ts';
    const child = 'scripts/delay.ts';
    const body =
      header +
      `
test('a',async()=>{
  const p=Bun.spawn([process.execPath,'scripts/delay.ts']);
  await p.exited;
},300);
`;
    await installedFixture(
      { ...files, [file]: body, [child]: 'await Bun.sleep(1);' },
      async (f) => {
        const plan = join(f.signalsOutsideRepo, 'faults.json');
        await writeFile(
          plan,
          JSON.stringify({
            test: file,
            module: child,
            faults: [{ from: 'sleep(1)', to: 'sleep(800)', ...extra }],
          }),
        );
        expect(expectFailure(improve(f, ['faults', plan], {})).stderr).toContain(diagnostic);
      },
    );
  });
}

test('improve probeは繰り返しとコピー先だけで起きる子プロセスの失敗を照合する', async () => {
  const child = 'scripts/catalog.ts';
  const file = 'test/a.test.ts';
  const original =
    header +
    `
import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
function load(directory) {
  return Bun.spawnSync([process.execPath, 'scripts/catalog.ts', directory]).exitCode;
}
for (const name of ['a', 'b']) test(name, () => {
  const directory = mkdtempSync(join(tmpdir(), 'case-'));
  cpSync('src', directory, { recursive: true });
  expect(load(directory)).toBe(0);
  expect(load(directory)).toBe(0);
});
`;
  await installedFixture({ ...files, [child]: 'process.exit(0);', [file]: original }, async (f) => {
    for (const fault of ['repeat', 'copy']) {
      const saved = join(f.signalsOutsideRepo, fault + '.json');
      const probe = (line: string, ...options: string[]) =>
        improve(f, ['probe', file, '--at', line, '--fault', fault, ...options, '--', child], {});
      const result = expectSuccess(probe('12')).stdout;
      expect(parsed(result).failed).toEqual(fault === 'repeat' ? ['b'] : ['a', 'b']);
      expect(parsed(result).isolated).toEqual(fault === 'repeat' ? [] : ['a', 'b']);
      await writeFile(saved, result);
      expectSuccess(probe('12', '--compare', saved));
      if (fault === 'repeat') {
        await writeFile(join(f.repo, file), original.replace("['a', 'b']", "['b', 'a']"));
        expect(expectFailure(probe('12', '--compare', saved)).stderr).toContain(
          '故障の検出結果が変わりました',
        );
      }
      await writeFile(
        join(f.repo, file),
        original
          .replace('for (const name', "const once = load('src'); for (const name")
          .replace('expect(load(directory))', 'expect(once)'),
      );
      expect(expectFailure(probe('9', '--compare', saved)).stderr).toContain(
        '故障を再現できません',
      );
      await writeFile(join(f.repo, file), original);
    }
    await writeFile(join(f.repo, child), 'process.exit(1);');
    expect(
      expectFailure(improve(f, ['probe', file, '--at', '12', '--fault', 'repeat', '--', child], {}))
        .stderr,
    ).toContain('通常実行');
  });
});

test('probe copyは親から引き継いだTMPDIRをコピー先とせず、入れ子のテストを単独でも照合する', async () => {
  const child = 'scripts/catalog.ts';
  const file = 'test/a.test.ts';
  const source =
    header +
    `
import {describe} from 'bun:test';
import {copyFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
describe('outer',()=>describe('inner',()=>test('one [1]',()=>{
  const target=join(tmpdir(),'input.ts');
  copyFileSync('src/input.ts',target);
  expect(Bun.spawnSync([process.execPath,'scripts/catalog.ts','src/input.ts'],{env:{...process.env}}).exitCode).toBe(0);
})));
`;
  await installedFixture({ ...files, [child]: 'process.exit(0);', [file]: source }, async (f) => {
    const probe = () =>
      improve(f, ['probe', file, '--at', '10', '--fault', 'copy', '--', child], {});
    expect(expectFailure(probe()).stderr).toContain('故障を再現できません');
    const path = join(f.repo, file);
    await writeFile(
      path,
      source.replace("join(tmpdir(),'input.ts')", "join(process.cwd(),'copied.ts')"),
    );
    expect(expectFailure(probe()).stderr).toContain('故障を再現できません');
    const once = source.replace(",'src/input.ts']", ", '--dir='+target]");
    await writeFile(path, once);
    const result = expectSuccess(probe()).stdout;
    expect(parsed(result).isolated).toEqual(['outer inner one [1]']);
    const saved = join(f.signalsOutsideRepo, 'copy.json');
    await writeFile(saved, result);
    await writeFile(
      path,
      once
        .replace('expect(Bun.spawnSync', 'expect([0,1].map(()=>Bun.spawnSync')
        .replace('.exitCode).toBe(0)', '.exitCode)).toEqual([0,0])'),
    );
    const twice = improve(
      f,
      ['probe', file, '--at', '10', '--fault', 'copy', '--compare', saved, '--', child],
      {},
    );
    expect(parsed(expectSuccess(twice).stdout).hits).toBe(2);
  });
});

test('probeは同じ子の呼び出し元を分け、外部cpと終了0の出力破損を自動で照合する', async () => {
  const file = 'test/a.test.ts';
  const child = 'scripts/catalog.ts';
  const source =
    header +
    `
import {mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
function load(dir) {
  const result=Bun.spawnSync([process.execPath, 'scripts/catalog.ts', dir]);
  expect(result.exitCode).toBe(0);
  return result.stdout.toString();
}
for(const name of ['a','b']) test(name,()=>{
  const dir=mkdtempSync(join(tmpdir(),'case-'));
  expect(Bun.spawnSync(['cp','src/input.ts',join(dir,'data')]).exitCode).toBe(0);
  expect(JSON.parse(load(dir))).toBe(1);
  expect(JSON.parse(load('src'))).toBe(1);
});
`;
  await installedFixture({ ...files, [child]: 'console.log(1);', [file]: source }, async (f) => {
    const probe = (...options: string[]) =>
      improve(f, ['probe', file, ...options, '--', child], {});
    const saved = join(f.signalsOutsideRepo, 'before.json');
    const result = expectSuccess(probe()).stdout;
    expect(parsed(result).checks).toMatchObject([
      { fault: 'repeat', failed: ['b'] },
      { fault: 'copy', isolated: ['a', 'b'] },
      { fault: 'output', failed: ['a', 'b'] },
      { fault: 'value', failed: ['a', 'b'] },
      { fault: 'repeat', failed: ['b'] },
      { fault: 'output', failed: ['a', 'b'] },
      { fault: 'value', failed: ['a', 'b'] },
    ]);
    await writeFile(saved, result);
    await writeFile(join(f.repo, file), '\n' + source);
    expectSuccess(probe('--compare', saved));
    await writeFile(join(f.repo, file), source.replace("['a','b']", "['b','a']"));
    expect(expectFailure(probe('--compare', saved)).stderr).toContain(
      '故障の検出結果が変わりました',
    );
    await writeFile(
      join(f.repo, file),
      source.replace('expect(JSON.parse(load(dir))).toBe(1);', 'load(dir);'),
    );
    expect(expectFailure(probe('--fault', 'output')).stderr).toContain('故障を再現できません');
    await writeFile(
      join(f.repo, file),
      source.replace('expect(JSON.parse(load(dir))).toBe(1);', ''),
    );
    expect(expectFailure(probe('--compare', saved)).stderr).toContain('検査対象:');
  });
});

test('probeはシェル内で成功したcpだけを拾い、子が返すJSONの構造を保って値を壊す', async () => {
  const file = 'test/value.test.ts';
  const child = 'scripts/values.ts';
  const source =
    header +
    `
import {mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
test('value',()=>{
  const dir=mkdtempSync(join(tmpdir(),'copy space-'));
  const dest=join(dir,'copy.txt');
  const cp=Bun.spawnSync(['/bin/sh','-c','cd "$1" && cp "$2" copy.txt; exit 0','sh',dir,join(process.cwd(),'src/input.ts')]);
  expect(cp.exitCode).toBe(0);
  const result=Bun.spawnSync([process.execPath,'scripts/values.ts',dest]);
  expect(result.exitCode).toBe(0);
  const data=JSON.parse(result.stdout.toString());
  expect(Object.keys(data)).toEqual(['n','true','s']);
  expect(data.true.map(v=>typeof v)).toEqual(['boolean','object']);
  expect(typeof data.s).toBe('string');
  expect(typeof data.n).toBe('number');
  expect(data.n).toBe(7);
});
`;
  const emit = "JSON.stringify({n:7,true:[false,null],s:'hello'},null,2)";
  await installedFixture(
    { ...files, [child]: 'console.log(' + emit + ');', [file]: source },
    async (f) => {
      const probe = (fault: string) =>
        improve(f, ['probe', file, '--fault', fault, '--', child], {});
      expect(parsed(expectSuccess(probe('copy')).stdout).checks).toMatchObject([
        { isolated: ['value'] },
      ]);
      expect(parsed(expectSuccess(probe('value')).stdout).checks).toMatchObject([
        { failed: ['value'] },
      ]);
      const weak = source.replace('expect(data.n).toBe(7);', '');
      await writeFile(join(f.repo, file), weak);
      expect(expectFailure(probe('value')).stderr).toContain('故障を入れてもテストが通りました');
      for (const check of ["expect(data.s).toBe('hello');", 'expect(data.true[0]).toBe(false);']) {
        await writeFile(join(f.repo, file), source.replace('expect(data.n).toBe(7);', check));
        expectSuccess(probe('value'));
      }
      await writeFile(join(f.repo, child), 'process.stdout.write(' + emit + ');');
      await writeFile(
        join(f.repo, file),
        source.replace('src/input.ts', 'absent.ts').replace('cd "$1"', 'cd "$1" && touch copy.txt'),
      );
      expect(expectFailure(probe('copy')).stderr).toContain('故障を再現できません');
      expectSuccess(probe('value'));
    },
  );
});

test('probe valueは分割されたキーと数値を保ち、対話中に1行ずつ値だけを変える', async () => {
  const file = 'test/chat.test.ts';
  const child = 'scripts/chat.ts';
  const chat = `
import {createInterface} from 'node:readline';
process.stdout.write('name? ');
for await(const line of createInterface({input:process.stdin})){
  for(const part of ['{','"n"',':','1','2','3','}', '\\n']) process.stdout.write(part);
}
`;
  const source =
    header +
    `
import {createInterface} from 'node:readline';
import {spawn} from 'node:child_process';
test('chat',async()=>{
  const p=spawn(process.execPath,['scripts/chat.ts']);
  const closed=new Promise(resolve=>p.once('close',resolve));
  try {
    const prompt=await new Promise(resolve=>{
      const timer=setTimeout(()=>resolve('timeout'),1500);
      p.stdout.once('data',data=>{clearTimeout(timer);resolve(data.toString())});
    });
    expect(prompt).toBe('name? ');
    const reader=createInterface({input:p.stdout})[Symbol.asyncIterator]();
    for(let i=0;i<2;i++){
      p.stdin.write('next\\n');
      const data=JSON.parse((await reader.next()).value);
      expect(typeof data.n).toBe('number');
      if(i===1) expect(data.n).toBe(123);
    }
  } finally {
    p.stdin.end();
    await closed;
  }
});
`;
  await installedFixture({ ...files, [child]: chat, [file]: source }, async (f) => {
    const probe = () => improve(f, ['probe', file, '--fault', 'value', '--', child], {});
    await writeFile(
      join(f.repo, file),
      source.replace('expect(data.n).toBe(123);', 'expect(data.n).toBeNumber();'),
    );
    expect(expectFailure(probe()).stderr).toContain('故障を入れてもテストが通りました');
    await writeFile(join(f.repo, file), source);
    expect(parsed(expectSuccess(probe()).stdout).checks).toMatchObject([
      { hits: 2, failed: ['chat'] },
    ]);
  });
});

test('probe copyはshの絶対パスのcpを成功時だけ記録し、外部スクリプトを変えない', async () => {
  const file = 'test/shell.test.ts';
  const child = 'scripts/child.ts';
  const script = 'scripts/copy file.sh';
  const body = '#!/bin/sh\ncd "$1" && /bin/cp "$2" copy.txt; exit 0\n';
  const source =
    header +
    `
import {mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
test('copy',()=>{
  const dir=mkdtempSync(join(tmpdir(),'case space-'));
  const result=Bun.spawnSync(['/bin/sh','scripts/copy file.sh',dir,join(process.cwd(),'src/input.ts')]);
  expect(result.exitCode).toBe(0);
  expect(Bun.spawnSync([process.execPath,'scripts/child.ts',join(dir,'copy.txt')]).exitCode).toBe(0);
});
`;
  await installedFixture(
    { ...files, [file]: source, [child]: 'process.exit(0)', [script]: body },
    async (f) => {
      const probe = () => improve(f, ['probe', file, '--fault', 'copy', '--', child], {});
      const path = join(f.repo, script);
      for (const cmd of ["'scripts/copy file.sh'", "'-c'," + JSON.stringify(body) + ",'sh'"]) {
        await writeFile(join(f.repo, file), source.replace("'scripts/copy file.sh'", cmd));
        expect(parsed(expectSuccess(probe()).stdout).checks).toMatchObject([
          { isolated: ['copy'] },
        ]);
      }
      expect(await readFile(path, 'utf8')).toBe(body);
      await writeFile(join(f.repo, file), source);
      for (const line of [
        'touch copy.txt; /bin/cp missing copy.txt; exit 0',
        'touch copy.txt; echo "/bin/cp src copy.txt"',
      ]) {
        await writeFile(path, 'cd "$1" && ' + line);
        expect(expectFailure(probe()).stderr).toContain('対象の起動条件');
      }
    },
  );
});

test('improve start speedは作業中の差分を保ち、GitHubを使わず計測の前提を確認する', async () => {
  await configuredFixture(async (f) => {
    const gh = await fakeGh(f, {});
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
    const diff = git(f.repo, 'diff');
    const { steps, proceed } = parsed(expectSuccess(improve(f, ['start', 'speed'], gh.env)).stdout);
    expect(proceed).toBe(true);
    assert(isStringArray(steps));
    expect(steps.length).toBeGreaterThan(0);
    expect(git(f.repo, 'diff')).toBe(diff);
    expect(await gh.calls()).toEqual([]);
    const startSpeed = () => expectFailure(improve(f, ['start', 'speed'], gh.env)).stderr;
    const configure = (options: Partial<typeof config> & { mutation?: boolean }) =>
      writeFile(join(f.repo, '.rein.json'), JSON.stringify({ ...config, ...options }));
    await configure({ runner: 'vitest', bunArgs: [] });
    expect(startSpeed()).toContain('Bunの--explain');
    await configure({ mutation: false });
    expect(startSpeed()).toContain('mutation');
    await configure({});
    await setScript(f, 'check:affected', undefined);
    expect(startSpeed()).toContain('check:affected');
    await setScript(f, 'mutation', undefined);
    expect(startSpeed()).toContain('mutation');
  });
});

test('improve start testsは、改善のPRが開いていなければ、scanからfinishまでの手順を返す', async () => {
  await configuredFixture(async (f) => {
    const gh = await fakeGh(f, { ...authenticated, 'pr list --state open': '[]' });

    const result = expectSuccess(improve(f, ['start', 'tests'], gh.env));

    expect(parsed(result.stdout)).toEqual({
      proceed: true,
      steps: expect.arrayContaining([
        expect.stringContaining('scan --module'),
        expect.stringContaining('faults <定義.json> --inspect'),
        expect.stringContaining('verify <モジュール>'),
        expect.stringContaining('finish tests'),
      ]),
    });
    expect(expectSuccess(improve(f, ['body', 'tests'], gh.env)).stdout).toContain(
      '改善前後の正常版と故障版',
    );
    await writeFile(
      join(f.repo, '.rein.json'),
      JSON.stringify({ ...config, runner: 'vitest', bunArgs: [] }),
    );
    commitFixture(f.repo, 'vitest');
    expect(expectSuccess(improve(f, ['start', 'tests'], gh.env)).stdout).not.toContain('--inspect');
  });
});

const sgconfig = 'ruleDirs:\n  - ast-grep/rules\ntestConfigs:\n  - testDir: ast-grep/rule-tests\n';

for (const [manager, , , install] of managers) {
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

test('improve pr testsは、テストのファイルの変更だけを、rein/improve-tests-にUTCの14桁を続けたbranchへcommitしてoriginへpushし、既定のブランチへのdraft PRを作る', async () => {
  await configuredFixture(async (f) => {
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
  await configuredFixture(async (f) => {
    const origin = addOrigin(f);
    await writeFile(join(f.repo, 'test/a.test.ts'), passingTest);
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
    const result = await refusedTestsPullRequest(f);

    expect(result.stderr).toContain(
      '改善の処理が変えてよいファイルの外の変更があります: src/input.ts',
    );
    expect(branchesOf(origin)).toEqual(['main']);
    expect(git(f.repo, 'branch', '--show-current')).toBe('main');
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
  await configuredFixture(async (f) => {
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
  await configuredFixture(async (f) => {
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
  await configuredFixture(async (f) => {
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
  await configuredFixture(async (f) => {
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
  await configuredFixture(async (f) => {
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
  await configuredFixture(async (f) => {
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
  await configuredFixture(async (f) => {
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

test('improve pr lintは--pathで許可してもast-grep導入以外の依存・script・属性の変更を公開しない', async () => {
  await configuredFixture(async (f) => {
    const { origin, gh, args, env } = await astGrepSetUp(f, (pkg) => pkg);
    const pkg = await readPackage(f);
    for (const changed of [
      { ...pkg, devDependencies: { ...pkg.devDependencies, 'left-pad': '1.3.0' } },
      { ...pkg, scripts: { ...pkg.scripts, 'check:feedback': 'ast-grep scan && true' } },
      { ...pkg, scripts: { ...pkg.scripts, check: 'true' } },
      { ...pkg, private: false },
    ]) {
      await writeFile(join(f.repo, 'package.json'), JSON.stringify(changed));
      const result = expectFailure(improve(f, [...args, '--path', 'package.json'], env));
      expect(result.stderr, JSON.stringify(changed)).toContain(
        'package.jsonに、@ast-grep/cliの追加とcheck:feedbackの先頭の「ast-grep scan &&」のほかの変更があります',
      );
      expect(branchesOf(origin)).toEqual(['main']);
      expect(await gh.calls()).toEqual([]);
    }
  });
});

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
    await configuredFixture(async (f) => {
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
  await configuredFixture(async (f) => {
    await setScript(f, 'check:feedback', 'echo ok');
    const gh = await fakeGh(f, {});

    const result = expectFailure(
      improve(f, ['pr', 'lint', '--title', 't', '--body-file', await bodyFile(f, 'lint')], gh.env),
    );

    expect(result.stderr).toContain('作業ツリーに変更がありません。PRを作りません');
    expect(git(f.repo, 'branch', '--show-current')).toBe('main');
  });
});

test('improve bodyは4種類の雛形を指定順の見出しで出し、ghに接続しない', async () => {
  await configuredFixture(async (f) => {
    const gh = await fakeGh(f, {});
    for (const [kind, headings] of Object.entries(bodyHeadings)) {
      const result = expectSuccess(improve(f, ['body', kind], gh.env));
      expect(result.stdout.startsWith('## '), kind).toBe(true);
      expect(
        result.stdout
          .split('\n')
          .filter((line) => line.startsWith('## '))
          .map((line) => line.slice(3)),
        kind,
      ).toEqual(headings);
    }
    expect(await gh.calls()).toEqual([]);
  });
});

test('improve prは不足・別種・未記入の節を示し、検査やブランチ作成の前に止まる', async () => {
  await configuredFixture(async (f) => {
    const origin = addOrigin(f);
    await setScript(f, 'check:feedback', 'touch feedback-ran');
    await writeFile(join(f.repo, 'test/b.test.ts'), passingTest);
    const gh = await fakeGh(f, { ...defaultBranchIsMain, 'pr create': `${pullRequestUrl}\n` });
    const reject = async (kind: string, body: string, ...messages: string[]) => {
      const result = expectFailure(
        improve(f, ['pr', kind, '--title', 't', '--body-file', await writeBody(f, body)], gh.env),
      );
      for (const message of messages) {
        expect(result.stderr).toContain(message);
      }
      expect(existsSync(join(f.repo, 'feedback-ran'))).toBe(false);
      expect(branchesOf(origin)).toEqual(['main']);
      expect(await gh.calls()).toEqual([]);
    };
    await reject(
      'tests',
      filledBody(bodyHeadings.tests.slice(0, 3)),
      'improve body tests: 「## 飛ばしたモジュール」の節がありません',
    );
    await reject(
      'tests',
      filledBody(bodyHeadings.lint),
      'improve body tests: 「## 埋めた壊し方」の節がありません',
    );
    await reject(
      'lint',
      filledBody([...bodyHeadings.lint.slice(1), ...bodyHeadings.review.slice(0, 3)]),
      'improve body lint: 「## 足した規則」の節がありません',
      'improve body review: 「## 利用者に尋ねたいこと」の節がありません',
    );
    const template = expectSuccess(improve(f, ['body', 'tests'], gh.env)).stdout;
    const [first, ...others] = template.split('\n\n## ');
    assert(first !== undefined && others.length === 3);
    const body = [
      first,
      ...others.map((section) => `${String(section.split('\n')[0])}\n\nなし`),
    ].join('\n\n## ');
    await reject('tests', body, 'improve body tests: 「## 埋めた壊し方」の節を埋めていません');
  });
});

test('improve pr lintは、見直しの節が揃った本文でdraft PRを作る', async () => {
  await configuredFixture(async (f) => {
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

test('improve runは改善PRが開いていれば起動もfinishも不要で成功し、lintは未集計の理由を報告する', async () => {
  await configuredFixture(async (f) => {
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

async function writeStaleResult(f: Fixture, kind: string, exit: number) {
  await mkdir(join(f.repo, '.git/rein'), { recursive: true });
  await writeFile(
    resultFile(f),
    JSON.stringify({ kind, exit, report: filledBody(bodyHeadings.report) }),
  );
}

test('improve run testsは、originの既定のブランチの最新のcommitをcheckoutし、7日より前の最後のcommitから追加・変更したモジュールだけを、手順と並べてエージェントのコマンドの最後の引数にする', async () => {
  await configuredFixture(async (f) => {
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
  await configuredFixture(async (f) => {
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
  await configuredFixture(async (f) => {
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
  await configuredFixture(async (f) => {
    addOrigin(f);
    const gh = await fakeGh(f, readyToRun);
    const agent = await fakeAgent(f);

    expectSuccess(
      improve(f, ['run', 'lint', '--', 'agent', 'exec'], {
        ...gh.env,
        AGENT_FINISH: finishing(['lint', '--exit', '0', '--body-file', await reportFile(f)]),
      }),
    );

    const args = await agent.args();
    expect(args).toEqual(['exec', expect.any(String)]);
    expect(existsSync(resultFile(f))).toBe(false);
  });
});

test('improve finish testsは結果を最後の終了コードで上書きし、何も表示しない', async () => {
  await configuredFixture(async (f) => {
    for (const exit of [0, 1]) {
      const result = expectSuccess(improve(f, ['finish', 'tests', '--exit', String(exit)], {}));
      expect(result.stdout).toBe('');
      expect(JSON.parse(await readFile(resultFile(f), 'utf8'))).toEqual({ kind: 'tests', exit });
    }
  });
});

test('末尾に空白がある作業ツリー内の報告をimprove finishが拒否する', async () => {
  await configuredFixture(async (f) => {
    const repo = f.repo + ' ';
    git(f.repo, 'worktree', 'add', '--detach', repo);
    await writeFile(join(repo, 'report.md'), filledBody(bodyHeadings.report));
    const result = expectFailure(
      improve({ ...f, repo }, ['finish', 'lint', '--exit', '0', '--body-file', 'report.md'], {}),
    );
    expect(result.stderr).toContain('--body-fileはcheckoutの外に置いてください: report.md');
  });
});

test('末尾に空白があるGit管理ディレクトリに結果を保存し未完了のPRを検出する', async () => {
  await configuredFixture(async (f) => {
    const dir = join(f.signalsOutsideRepo, 'admin ');
    git(f.repo, 'init', '--separate-git-dir', dir);
    expectSuccess(improve(f, ['finish', 'tests', '--exit', '0'], {}));
    const result = await readFile(join(dir, 'rein/improve-result.json'), 'utf8');
    expect(JSON.parse(result)).toEqual({ kind: 'tests', exit: 0 });
    const pending = join(dir, 'rein/pending-pr.json');
    await writeFile(pending, '{}');
    const gh = await fakeGh(f, {});
    expect(expectFailure(improve(f, ['start', 'tests'], gh.env)).stderr).toContain(pending);
  });
});

test('improve finish lintは、報告を結果のファイルへ書き、報告を表示して終了0で終わる', async () => {
  await configuredFixture(async (f) => {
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

test('improve finish lintは報告の場所・必須欄・未記入欄の不備を示し、前の結果を保持する', async () => {
  await configuredFixture(async (f) => {
    const template = expectSuccess(improve(f, ['body', 'report'], {})).stdout;
    const unfilled = template
      .replace(/(## 見直した規則\n\n)<[^\n]*>/, '$1なし')
      .replace(/(## 採らなかった指摘\n\n)<[^\n]*>/, '$1なし');
    await writeFile(join(f.repo, 'report.md'), filledBody(bodyHeadings.report));
    await writeStaleResult(f, 'tests', 0);
    const before = await readFile(resultFile(f), 'utf8');
    const reject = async (args: string[], message: string) => {
      const result = expectFailure(improve(f, ['finish', 'lint', '--exit', '0', ...args], {}));
      expect(result.stderr).toContain(message);
      expect(await readFile(resultFile(f), 'utf8')).toBe(before);
    };
    await reject([], 'improve finish lint --exit <0|1> --body-file <報告のファイル>');
    await reject(
      ['--body-file', 'report.md'],
      '--body-fileはcheckoutの外に置いてください: report.md',
    );
    await reject(
      ['--body-file', await reportFile(f, filledBody(bodyHeadings.report.slice(0, 2)))],
      '「## 採らなかった指摘」の節がありません',
    );
    await reject(['--body-file', await reportFile(f, unfilled)], '「## 候補」の節を埋めていません');
  });
});

test('improve runはエージェントの終了値より最後のfinishを優先し、報告を出して結果を消す', async () => {
  await configuredFixture(async (f) => {
    addOrigin(f);
    const gh = await fakeGh(f, readyToRun);
    await fakeAgent(f);
    const report = await reportFile(f);
    for (const exit of ['0', '1']) {
      const other = exit === '0' ? '1' : '0';
      const lint = improve(f, ['run', 'lint', '--', 'agent'], {
        ...gh.env,
        AGENT_OUTPUT: '作業の記録\n',
        AGENT_EXIT: exit === '0' ? '3' : '0',
        AGENT_FINISH: finishing(['lint', '--exit', exit, '--body-file', report]),
      });
      expect(lint.code, lint.output).toBe(Number(exit));
      expect(lint.stdout).toBe(`作業の記録\n${filledBody(bodyHeadings.report)}\n`);
      expect(existsSync(resultFile(f))).toBe(false);
      const tests = improve(f, ['run', 'tests', ...moduleOptions, '--', 'agent'], {
        ...gh.env,
        AGENT_FINISH: finishing(['tests', '--exit', other], ['tests', '--exit', exit]),
      });
      expect(tests.code, tests.output).toBe(Number(exit));
      expect(tests.stderr).not.toContain('improve finish');
      expect(existsSync(resultFile(f))).toBe(false);
    }
  });
});

test('improve runはfinishなし・別種のfinish・標準出力だけ・前回の結果を受け付けず結果を残さない', async () => {
  await configuredFixture(async (f) => {
    addOrigin(f);
    const gh = await fakeGh(f, readyToRun);
    await fakeAgent(f);
    const reject = (kind: 'tests' | 'lint', env: NodeJS.ProcessEnv, diagnostic: string) => {
      const result = expectFailure(
        improve(f, ['run', kind, ...(kind === 'tests' ? moduleOptions : []), '--', 'agent'], {
          ...gh.env,
          ...env,
        }),
      );
      expect(result.stderr).toContain(diagnostic);
      expect(result.stdout).toBe(env.AGENT_OUTPUT ?? '');
      expect(existsSync(resultFile(f))).toBe(false);
    };
    reject('lint', {}, 'improve finish lint');
    reject('lint', { AGENT_FINISH: finishing(['tests', '--exit', '0']) }, 'improve finish tests');
    reject(
      'tests',
      { AGENT_FINISH: finishing(['lint', '--exit', '0', '--body-file', await reportFile(f)]) },
      'improve finish lint',
    );
    reject('lint', { AGENT_OUTPUT: 'improve-lint: exit 0\n' }, 'improve finish lint');
    await writeStaleResult(f, 'lint', 0);
    reject('lint', {}, 'improve finish lint');
  });
});

test('improve runは、結果のファイルを消せないと、エージェントを起動せずに終了1で終わる', async () => {
  await configuredFixture(async (f) => {
    addOrigin(f);
    const gh = await fakeGh(f, readyToRun);
    const agent = await fakeAgent(f);
    await mkdir(join(resultFile(f), 'blocked'), { recursive: true });

    expectFailure(improve(f, ['run', 'lint', '--', 'agent'], gh.env));

    expect(existsSync(agent.log)).toBe(false);
  });
});

test('improve runは、エージェントのコマンドを起動できないと、終了1で終わる', async () => {
  await configuredFixture(async (f) => {
    addOrigin(f);
    const gh = await fakeGh(f, readyToRun);

    const result = expectFailure(improve(f, ['run', 'lint', '--', 'no-such-agent'], gh.env));

    expect(result.stderr).toContain('no-such-agent');
  });
});

test('improveは、不正な引数ではghを呼ばずに使い方を示して終了1で終わり、結果を作らない', async () => {
  await configuredFixture(async (f) => {
    const gh = await fakeGh(f, {});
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
      const input = JSON.stringify(args);
      const result = improve(f, args, gh.env);
      expect(result.code, input + result.output).toBe(1);
      const [action, kind] = args;
      if (action === undefined || action === 'close') {
        expect(result.stderr, input).toContain('improveは「improve start <tests|lint>」か');
      } else if ((action === 'run' || action === 'pr') && (kind === 'tests' || kind === 'lint')) {
        expect(result.stderr, input).toContain(`improveは「improve ${action} ${kind} `);
        expect(result.stderr, input).not.toContain('」か「');
        expect(result.stderr.includes(' --module <pathspec> [--module <pathspec>]...'), input).toBe(
          action === 'run' && kind === 'tests',
        );
        expect(result.stderr.includes('[--path '), input).toBe(action === 'pr' && kind === 'lint');
      } else {
        expect(result.stderr, input).toContain(`improveは「improve ${action}`);
      }
      expect(await gh.calls(), input).toEqual([]);
      expect(existsSync(resultFile(f)), input).toBe(false);
    }
  });
});

function mergedPullRequests(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    number: index + 1,
    mergedAt: `2020-01-01T00:${String(index % 60).padStart(2, '0')}:${String(Math.floor(index / 60)).padStart(2, '0')}Z`,
    headRefName: index === 4 ? 'rein/improve-lint-20200101000000' : `feat/${index + 1}`,
  }));
}

test('improve findingsは、mergeした日時の新しい順の100件だけのレビューとコメントと本文と変えたファイルを読み、それより古いPRは番号と日時だけを返す', async () => {
  await configuredFixture(async (f) => {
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
  await configuredFixture(async (f) => {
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
  await configuredFixture(async (f) => {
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
  await configuredFixture(async (f) => {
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

test('improve diagnoseは各PRを個別に検査し、合計2件でも片方の見逃しを保留する', async () => {
  await configuredFixture(async (f) => {
    const { input, first, second, allowed, hit, counts } = diagnosticExamples();
    const source = join(f.signalsOutsideRepo, 'counts.json');
    const items = join(f.signalsOutsideRepo, 'items.json');
    async function check(data: unknown, count: unknown = counts) {
      await writeFile(source, JSON.stringify(count));
      await writeFile(items, JSON.stringify(data));
      return improve(f, ['diagnose', source, '--items', items], {});
    }
    const outside = [
      { ...hit, rule: 'other' },
      { ...hit, path: 'b.ts' },
      { ...hit, column: 2 },
      { ...hit, column: 15 },
      { ...hit, line: 8 },
    ];
    const moved = {
      ...second.after,
      path: 'src/moved.ts',
      start: { line: 40, column: 1 },
      end: { line: 42, column: 1 },
    };
    const multiline = {
      ...second.before,
      end: { line: 10, column: 5 },
      diagnostics: [
        { ...hit, line: 8, column: 1 },
        { ...hit, line: 10, column: 5 },
      ],
    };
    for (const [existing, severity] of [
      [0, 'error'],
      [1, 'warning'],
    ] as const) {
      const result = parsed(expectSuccess(await check({ ...input, existing })).stdout);
      expect(result.severity).toBe(severity);
      expect(result.report).toContain('提案');
      for (const value of [
        '#222 修正前',
        '#226 修正後',
        '許容例1',
        first.before.source,
        first.after.revision,
        first.before.command,
        'src/a.ts',
        '期待',
        '実際',
      ]) {
        expect(result.report).toContain(value);
      }
    }
    const clean = { ...allowed, diagnostics: outside };
    const movedResult = parsed(
      expectSuccess(
        await check({
          ...input,
          prs: [first, { ...second, before: multiline, after: moved }],
          valid: [clean],
        }),
      ).stdout,
    );
    expect(movedResult.report).toContain('src/moved.ts');
    expect(movedResult.report).toContain('7:3');
    expect(movedResult.report).toContain('10:5');
    expect(movedResult.report).not.toContain('実際 2件');
    const two = {
      ...first,
      before: { ...first.before, diagnostics: [hit, { ...hit, column: 9 }] },
    };
    const missed = { ...second, before: { ...second.before, diagnostics: outside } };
    async function held(data: unknown, reason: string, count: unknown = counts) {
      const result = parsed(expectFailure(await check(data, count)).stdout);
      expect(result).not.toHaveProperty('severity');
      expect(result.report).toContain('保留');
      expect(result.report).toContain(reason);
      return result.report;
    }
    const biased = await held({ ...input, prs: [two, missed] }, '見逃し');
    expect(biased).toContain('#226 修正前');
    expect(biased).toContain('実際 2件');
    await held({ ...input, prs: [first, missed] }, '見逃し');
    await held(
      { ...input, prs: [first, { ...second, after: { ...second.after, diagnostics: [hit] } }] },
      '誤検知',
    );
    await held({ ...input, valid: [{ ...allowed, diagnostics: [hit] }] }, '誤検知');
    for (const existing of [-1, 0.5, '1', null, undefined]) {
      await held({ ...input, existing }, 'existing');
    }
    for (const [state, reason] of [
      ['unavailable', '版を取得不能'],
      ['unknown', '対応箇所を特定不能'],
      ['skipped', '未実行'],
      ['failed', '実行失敗'],
      ['undecided', '仕様判断'],
      ['undecided', '実行時確認'],
    ] as const) {
      const report = await held(
        { ...input, valid: [{ ...allowed, status: state, reason }] },
        reason,
      );
      expect(report).toContain('未確認');
    }
    for (const [change, reason] of [
      [{ diagnostics: undefined }, 'diagnostics'],
      [{ diagnostics: [{}] }, 'diagnostics'],
      [{ status: undefined }, 'status'],
      [{ status: 'failed' }, 'failed'],
      [{ command: '' }, 'command'],
      [{ rule: 'other' }, 'rule'],
      [{ source: '' }, 'source'],
      [{ revision: 'abc' }, 'revision'],
      [{ path: '../a.ts' }, 'path'],
      [{ start: { line: 0, column: 1 } }, '範囲'],
      [{ end: { line: 7, column: 0 } }, '範囲'],
      [{ end: hit }, '範囲'],
      [{ end: { line: 6, column: 20 } }, '範囲'],
    ] as const) {
      await held({ ...input, valid: [{ ...allowed, ...change }] }, reason);
    }
    await held({ ...input, valid: [] }, 'valid');
    await held({ ...input, valid: [allowed, allowed] }, '重複');
    await held({ ...input, valid: [{ ...allowed, revision: first.after.revision }] }, 'SHA-256');
    const reused = {
      ...first.after,
      path: 'src/../src/a.ts',
      start: { line: 7, column: 14 },
      end: { line: 8, column: 1 },
    };
    await held({ ...input, valid: [reused] }, '重複');
    expectSuccess(await check({ ...input, valid: [{ ...reused, start: first.after.end }] }));
    const revised = (revision: string) => ({
      ...input,
      prs: [first, { ...second, after: { ...moved, revision } }],
    });
    await held(revised(second.before.revision), '同じ版');
    await held(revised('a2c0eaa'), 'revision');
    await held(revised('z'.repeat(40)), 'revision');
    await held(
      {
        ...input,
        prs: [
          first,
          { ...second, before: { ...multiline, diagnostics: [{ ...hit, line: 10, column: 5 }] } },
        ],
      },
      '見逃し',
    );
    await held(
      { ...input, prs: [first, { ...second, before: { ...second.before, diagnostics: [] } }] },
      '見逃し',
    );
    await held(
      {
        ...input,
        prs: [
          first,
          {
            ...second,
            before: {
              ...second.before,
              diagnostics: [{ ...hit, line: 7, column: 14, rule: 'wrong' }],
            },
          },
        ],
      },
      '見逃し',
    );
    await held(
      {
        ...input,
        prs: [
          first,
          { ...second, before: { ...second.before, diagnostics: [{ ...hit, path: 'other.ts' }] } },
        ],
      },
      '見逃し',
    );
    await held({ ...input, prs: [first, first, second] }, '#222');
    await held({ ...input, prs: [first, second, { ...second, pr: 230 }] }, '#230');
    await held({ ...input, prs: [first, { pr: 226, before: second.before }] }, '#226 修正後');
    await held(input, '#230', { ...counts, rules: [{ issue: input.issue, prs: [222, 226, 230] }] });
    await held(input, '重複', { ...counts, rules: [{ issue: input.issue, prs: [222, 226, 226] }] });
    await held(input, '2件', { ...counts, rules: [{ issue: input.issue, prs: [222] }] });
    await held(input, 'rules', { rules: [], candidates: counts.rules });
    await held(input, '複数', { ...counts, rules: [...counts.rules, ...counts.rules] });
    await held({ invalid: 2, valid: 0, existing: 0 }, 'issue');
    const old = expectFailure(improve(f, ['diagnose', items], {}));
    expect(old.stderr).toContain('count');
    expect(old.stderr).toContain('合計件数');
    expect(old.stdout).not.toContain('severity');
  });
});

test('improve scanは読めた変異を残し、失敗・壊れた一覧・時間切れの後も次のモジュールを調べる', async () => {
  await configuredFixture(async (f) => {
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
  await configuredFixture(async (f) => {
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

const aTest = 'test/a.test.ts';
const bTest = 'test/b.test.ts';

async function mutationHistory(f: Fixture) {
  await writeFile(
    join(f.repo, 'judge.ts'),
    `
import { readFileSync } from 'node:fs';
const key = process.argv.at(-1);
const detected = ['test/a.test.ts','test/b.test.ts'].some(path =>
  readFileSync(path, 'utf8').includes('detects ' + key)
);
const verdict = process.env.TIMEOUT ? 'timedOut' : detected ? 'killed' : 'survived';
console.log(JSON.stringify({key, verdict}));
`,
  );
  await setScript(f, 'mutation', 'bun judge.ts');
  const gh = await fakeGh(f, readyToRun);
  expectSuccess(improve(f, ['start', 'tests'], gh.env));
  const plan = join(f.signalsOutsideRepo, 'changes.json');
  const verify = (key: string, verdict: 'survived' | 'killed' | 'timedOut', ...args: string[]) => {
    const result = improve(
      f,
      ['verify', 'src/input.ts', '--key', key, ...args],
      verdict === 'timedOut' ? { TIMEOUT: '1' } : {},
    );
    const checked = verdict === 'killed' ? expectSuccess(result) : expectFailure(result);
    expect(parsed(checked.stdout).verdict).toBe(verdict);
  };
  const edit = async (key: string, path: string, detects = [key]) => {
    const before = await readFile(join(f.repo, path), 'utf8');
    const after =
      before +
      detects.map((name) => `test('detects ${name}', () => expect(1).toBe(1));\n`).join('');
    await writeFile(plan, JSON.stringify([{ path, before, after }]));
    verify(key, 'killed', '--items', plan);
  };
  const report = () => {
    const body = expectSuccess(improve(f, ['body', 'tests'], {})).stdout;
    const [added, , missed] = body.split(/^## /m).slice(1);
    assert(added !== undefined && missed !== undefined);
    return { added, missed };
  };
  const revert = () => writeFile(join(f.repo, bTest), files[bTest]);
  return { verify, edit, report, revert };
}

test('improve bodyは同じファイルの途中を直接編集した後、再検出した変異だけを最終版に載せる', async () => {
  await configuredFixture(async (f) => {
    const { verify, edit, report } = await mutationHistory(f);
    verify('u', 'survived');
    verify('v', 'survived');
    await edit('u', aTest, ['u', 'v']);
    verify('v', 'killed');
    const path = join(f.repo, aTest);
    const initial = await readFile(path, 'utf8');
    await writeFile(
      path,
      initial.replace('toBeGreaterThan(0)', 'toBe(1)').replace('detects v', 'lost'),
    );
    expect(report().added).not.toContain('src/input.ts');
    verify('u', 'killed');
    verify('v', 'survived');
    const { added, missed } = report();
    expect(added).toContain('src/input.ts u: survived → killed → killed、test/a.test.ts');
    expect(added).not.toContain('src/input.ts v:');
    expect(missed).toContain('src/input.ts v: survived → killed → survived');
    await writeFile(path, files[aTest]);
    expect(report().added).not.toContain('src/input.ts');
  });
});

test('improve bodyは直接編集した複数ファイルから以前の検出元を推測しない', async () => {
  await configuredFixture(async (f) => {
    const { verify, edit, report } = await mutationHistory(f);
    verify('u', 'survived');
    await edit('u', aTest);
    const detected = await readFile(join(f.repo, aTest), 'utf8');
    await writeFile(join(f.repo, aTest), files[aTest] + '\n');
    await writeFile(join(f.repo, bTest), detected);
    verify('u', 'killed');
    expect(report().added).not.toContain('src/input.ts u:');
  });
});

test('improve bodyは通常の検出に成功した編集を示す', async () => {
  await configuredFixture(async (f) => {
    const { verify, edit, report } = await mutationHistory(f);
    verify('w', 'survived');
    await edit('w', aTest);
    const { added, missed } = report();
    expect(added.trim()).toBe(
      '埋めた壊し方\n\n- src/input.ts w: survived → killed、test/a.test.ts',
    );
    expect(missed).not.toContain('src/input.ts');
  });
});

for (const reverse of [false, true]) {
  const order = reverse ? 'wが先' : 'uが先';
  test(`improve bodyは時間切れの後に再検出した変異に残った編集だけを示す（${order}）`, async () => {
    await configuredFixture(async (f) => {
      const { verify, edit, report, revert } = await mutationHistory(f);
      for (const key of reverse ? ['w', 'u'] : ['u', 'w']) {
        verify(key, 'survived');
      }
      if (reverse) {
        await edit('w', aTest, ['w', 'u']);
      }
      await edit('u', bTest);
      await revert();
      const reverted = report();
      expect(reverted.added).not.toContain('src/input.ts u:');
      expect(reverted.missed).toContain('src/input.ts u: survived → killed');
      expect(reverted.missed).not.toContain(bTest);
      verify('u', 'timedOut');
      if (!reverse) {
        await edit('w', aTest, ['w', 'u']);
      }
      const timeout = report();
      expect(timeout.added.trim()).toBe(
        '埋めた壊し方\n\n- src/input.ts w: survived → killed、test/a.test.ts',
      );
      expect(timeout.missed.trim()).toBe(
        '埋めていない壊し方\n\n- src/input.ts u: survived → killed → timedOut',
      );
      verify('u', 'killed');
      const { added, missed } = report();
      expect(added.trim().split('\n').toSorted()).toEqual([
        '',
        '- src/input.ts u: survived → killed → timedOut → killed、test/a.test.ts',
        '- src/input.ts w: survived → killed、test/a.test.ts',
        '埋めた壊し方',
      ]);
      expect(missed).not.toContain('src/input.ts');
    });
  });
  test(`improve bodyは取り消し前の再検査を別の編集の根拠にしない（w用の編集が再検査の${reverse ? '前' : '後'}）`, async () => {
    await configuredFixture(async (f) => {
      const { verify, edit, report, revert } = await mutationHistory(f);
      verify('u', 'survived');
      verify('w', 'survived');
      await edit('u', bTest);
      if (reverse) {
        await edit('w', aTest);
      }
      verify('u', 'killed');
      if (!reverse) {
        await edit('w', aTest);
      }
      expect(report().added).toContain(
        'src/input.ts u: survived → killed → killed、test/b.test.ts',
      );
      await revert();
      const { added, missed } = report();
      verify('u', 'survived');
      expect(added.trim()).toBe(
        '埋めた壊し方\n\n- src/input.ts w: survived → killed、test/a.test.ts',
      );
      expect(missed).toContain('src/input.ts u: survived → killed → killed');
      expect(missed).not.toContain('.test.ts');
    });
  });
}

for (const baseline of [true, false]) {
  test(`improve bodyは同じファイルへの追記後も先の検出を示す（事前検査${baseline ? 'あり' : 'なし'}）`, async () => {
    await configuredFixture(async (f) => {
      const { verify, edit, report } = await mutationHistory(f);
      if (baseline) {
        verify('u', 'survived');
        verify('w', 'survived');
      }
      await edit('u', aTest);
      await edit('w', aTest);
      const initial = report();
      verify('u', 'killed');
      const prefix = baseline ? 'survived → ' : '';
      const { added, missed } = report();
      expect(added).toContain(`src/input.ts u: ${prefix}killed → killed、test/a.test.ts`);
      expect(added).toContain(`src/input.ts w: ${prefix}killed、test/a.test.ts`);
      expect(missed).not.toContain('src/input.ts');
      expect(initial.added).toContain(`src/input.ts u: ${prefix}killed、test/a.test.ts`);
    });
  });
}

test('improve bodyは追記だけを戻して再検出したときに以前の検証済み版を使う', async () => {
  await configuredFixture(async (f) => {
    const { verify, edit, report } = await mutationHistory(f);
    verify('u', 'survived');
    verify('w', 'survived');
    await edit('w', aTest, ['w', 'u']);
    const path = join(f.repo, aTest);
    const first = await readFile(path, 'utf8');
    await edit('u', aTest, ['u', 'x']);
    await writeFile(path, first);
    verify('u', 'timedOut');
    expect(report().added).not.toContain('src/input.ts u:');
    verify('u', 'killed');
    const { added, missed } = report();
    expect(added).toContain(
      'src/input.ts u: survived → killed → timedOut → killed、test/a.test.ts',
    );
    expect(added).toContain('src/input.ts w: survived → killed、test/a.test.ts');
    expect(missed).not.toContain('src/input.ts');
    await writeFile(path, files[aTest]);
    expect(report().added).not.toContain('src/input.ts');
  });
});

for (const keep of [true, false]) {
  test(`improve bodyは先頭に追加して再検出したときに元の編集が${keep ? '残る場合だけ根拠にする' : '消えた場合は候補を推測しない'}`, async () => {
    await configuredFixture(async (f) => {
      const { verify, edit, report } = await mutationHistory(f);
      verify('u', 'survived');
      verify('v', 'survived');
      verify('w', 'survived');
      await edit('u', aTest);
      await edit('v', bTest, keep ? ['v'] : ['v', 'u']);
      const path = join(f.repo, aTest);
      const before = await readFile(path, 'utf8');
      const after =
        "import { expect } from 'bun:test';\ntest('detects w', () => expect(1).toBe(1));\n" +
        (keep ? before : files[aTest]);
      const plan = join(f.signalsOutsideRepo, 'changes.json');
      await writeFile(plan, JSON.stringify([{ path: aTest, before, after }]));
      verify('w', 'killed', '--items', plan);
      expect(report().added).not.toContain('src/input.ts u:');
      verify('u', 'killed');
      const { added, missed } = report();
      expect(added).toContain('src/input.ts w: survived → killed、test/a.test.ts');
      expect(added).toContain('src/input.ts v: survived → killed、test/b.test.ts');
      if (keep) {
        expect(added.split('\n')).toContain(
          '- src/input.ts u: survived → killed → killed、test/a.test.ts',
        );
        expect(missed).not.toContain('src/input.ts u:');
      } else {
        expect(added).not.toContain('src/input.ts u:');
        expect(missed).toContain('src/input.ts u: survived → killed → killed');
        expect(missed).not.toContain('.test.ts');
      }
      await writeFile(path, files[aTest]);
      expect(report().added).not.toContain('src/input.ts u:');
    });
  });
}

test('improve bodyは検証時点の差分がない旧記録から別の根拠を推定しない', async () => {
  await configuredFixture(async (f) => {
    const { report } = await mutationHistory(f);
    await writeFile(join(f.repo, aTest), files[aTest] + passingTest);
    const entries = [
      { key: 'u', verdict: 'survived', detected: false, edited: false, paths: [] },
      { key: 'u', verdict: 'killed', detected: true, edited: true, paths: [bTest] },
      { key: 'w', verdict: 'killed', detected: true, edited: true, paths: [aTest] },
      { key: 'u', verdict: 'killed', detected: true, edited: false, paths: [] },
    ];
    await writeFile(
      join(f.repo, '.git/rein/improve-tests.jsonl'),
      entries.map((entry) => JSON.stringify({ module: 'src/input.ts', ...entry })).join('\n') +
        '\n',
    );
    const { added, missed } = report();
    expect(added).not.toContain('src/input.ts');
    expect(missed).toContain('src/input.ts u: survived → killed → killed');
    expect(missed).toContain('src/input.ts w: killed');
    expect(missed).not.toContain('.test.ts');
  });
});

test('improve bodyは編集なしの検出を複数の候補に一括で割り当てない', async () => {
  await configuredFixture(async (f) => {
    const { verify, edit, report } = await mutationHistory(f);
    verify('u', 'survived');
    await edit('w', aTest, ['w', 'u']);
    await edit('v', bTest);
    verify('u', 'killed');
    const { added, missed } = report();
    expect(added).not.toContain('src/input.ts u:');
    expect(missed).toContain('src/input.ts u: survived → killed');
    expect(missed).not.toContain('.test.ts');
  });
});

test('improve bodyは同じ編集で検出した別の変異を変更前の検証結果で区別する', async () => {
  await configuredFixture(async (f) => {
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
  await configuredFixture(async (f) => {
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
  await configuredFixture(async (f) => {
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
    await writeFile(join(f.repo, path), original + '\n');
    const replaced = expectSuccess(improve(f, ['body', 'tests'], {})).stdout;
    expect(replaced).toContain(
      '## 埋めていない壊し方\n\n- src/input.ts k: survived → killed → killed',
    );
    expect(replaced).not.toContain(path);
    expect(replaced).not.toContain(added);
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
  await configuredFixture(async (f) => {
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
  await configuredFixture(async (f) => {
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
  await configuredFixture(async (f) => {
    const path = join(f.repo, '..changes.json');
    await writeFile(path, JSON.stringify([{ path: '.oxlintrc.json', before: null, after: '{}' }]));
    expectFailure(
      improve(f, ['apply', 'lint', '--items', path, '--', 'bun', '-e', 'process.exit(0)'], {}),
    );
    expect(existsSync(join(f.repo, '.oxlintrc.json'))).toBe(false);
  });
});

test('improve prはpush後にPRがなければ同じcommitで作成を再試行し、再開まで定期実行を止める', async () => {
  await configuredFixture(async (f) => {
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

for (const call of [
  'fs.copyFileSync(source, target)',
  'await fs.promises.cp(source, target)',
  'await new Promise((done, fail) => fs.copyFile(source, target, err => err ? fail(err) : done()))',
]) {
  test('probe copyは成功したコピーだけを対象にする: ' + call, async () => {
    const file = 'test/a.test.ts';
    const child = 'scripts/catalog.ts';
    const source =
      header +
      `
import fs from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
test('copy', async () => {
  const target = join(tmpdir(), 'existing');
  fs.writeFileSync(target, 'old');
  const source = 'src/input.ts';
  try { ${call}; } catch (error) { expect(error.code).toBe('ENOENT'); }
  expect(Bun.spawnSync([process.execPath, 'scripts/catalog.ts', target]).exitCode).toBe(0);
});
`;
    await installedFixture({ ...files, [file]: source, [child]: 'process.exit(0);' }, async (f) => {
      const args = ['probe', file, '--fault', 'copy'];
      const saved = join(f.signalsOutsideRepo, 'copy.json');
      const baseline = expectSuccess(improve(f, [...args, '--', child], {}));
      await writeFile(saved, baseline.stdout);
      await writeFile(join(f.repo, file), source.replace('src/input.ts', 'src/absent.ts'));
      const result = improve(f, [...args, '--compare', saved, '--', child], {});
      expect(expectFailure(result).stderr).toContain('故障を再現できません');
    });
  });
}

test('localは作業中の差分を保ち、認証なしで規則診断とrunner別のテスト改善を案内する', async () => {
  await configuredFixture(async (f) => {
    const gh = await fakeGh(f, {});
    await writeFile(join(f.repo, 'notes'), '作業中');
    const plan = (kind: string) => {
      const parsedResult = parsed(expectSuccess(improve(f, ['local', kind], gh.env)).stdout);
      const { steps } = parsedResult;
      assert(isStringArray(steps));
      expect(steps.length).toBeGreaterThan(0);
      return parsedResult.session;
    };
    expect(plan('lint')).toBeUndefined();
    const session = plan('tests');
    expect(typeof session).toBe('string');
    await writeFile(
      join(f.repo, '.rein.json'),
      JSON.stringify({ ...config, runner: 'vitest', bunArgs: [] }),
    );
    expect(plan('tests')).not.toBe(session);
    expect(await gh.calls()).toEqual([]);
    expect(await readFile(join(f.repo, 'notes'), 'utf8')).toBe('作業中');
  });
});

test('localの検証は別の実行と旧経路の報告から分離し、取り消したテストを根拠にしない', async () => {
  await configuredFixture(async (f) => {
    const { verify, report, revert } = await mutationHistory(f);
    verify('old', 'survived');
    const start = () => {
      const { session } = parsed(expectSuccess(improve(f, ['local', 'tests'], {})).stdout);
      assert(typeof session === 'string');
      return ['--session', session];
    };
    const session = start();
    const check = ['verify', 'src/input.ts', ...session, '--key', 'new'];
    const items = join(f.signalsOutsideRepo, 'changes.json');
    const before = files[bTest];
    await writeFile(
      items,
      JSON.stringify([
        { path: bTest, before, after: before + "test('detects new', () => expect(1).toBe(1));\n" },
      ]),
    );
    const apply = () => improve(f, [...check, '--items', items], {});
    expectFailure(apply());
    expect(await readFile(join(f.repo, bTest), 'utf8')).toBe(before);
    verify('new', 'survived', ...session);
    verify('new', 'timedOut', ...session);
    expectFailure(apply());
    verify('new', 'survived', ...session);
    const ineffective = join(f.signalsOutsideRepo, 'ineffective.json');
    await writeFile(ineffective, JSON.stringify([{ path: bTest, before, after: before + '\n' }]));
    verify('new', 'survived', ...session, '--items', ineffective);
    expect(await readFile(join(f.repo, bTest), 'utf8')).toBe(before);
    expectFailure(apply());
    verify('new', 'survived', ...session);
    const other = join(f.repo, 'test/a.test.ts');
    await writeFile(other, files['test/a.test.ts'] + '\n');
    expectFailure(apply());
    await writeFile(other, files['test/a.test.ts']);
    expectSuccess(apply());
    const body = (args: string[]) =>
      expectSuccess(improve(f, ['body', 'tests', ...args], {})).stdout;
    expect(body(start())).not.toContain('src/input.ts new');
    expect(body(session)).toContain(
      'src/input.ts new: survived → timedOut → survived → survived → survived → killed、test/b.test.ts',
    );
    expect(body(session)).not.toContain('src/input.ts old');
    await revert();
    expect(body(session)).toContain('編集の再確認が必要');
    expect(report().missed).toContain('src/input.ts old');
    expect(report().missed).not.toContain('src/input.ts new');
  });
});
test('faults --reviewはgitlink内の未コミット変更と親でstageした変更を見逃し扱いしない', async () => {
  const file = 'test/a.test.ts';
  const module = 'src/matches.ts';
  await installedFixture(
    {
      ...files,
      [module]:
        "import {shift} from './shift';export const matches=(s:string)=>s.indexOf('aa', 1 + shift) >= 0;",
      'src/shift.ts': "export {shift} from '../vendor/dep/shift';",
      [file]:
        header +
        `import {matches} from '../${module}'; test('repeat',()=>expect(matches('aaa')).toBe(true));`,
    },
    async (f) => {
      const child = join(f.repo, 'vendor/dep');
      await mkdir(child, { recursive: true });
      git(child, 'init');
      await writeFile(join(child, 'shift.ts'), 'export const shift=0;');
      git(child, 'add', 'shift.ts');
      git(child, 'commit', '-m', 'initial');
      const plan = join(f.signalsOutsideRepo, 'plan.json');
      const saved = join(f.signalsOutsideRepo, 'before.json');
      await writeFile(
        plan,
        JSON.stringify({ test: file, module, faults: [{ from: '1 + shift', to: '2 + shift' }] }),
      );
      const review = (...args: string[]) =>
        parsed(expectSuccess(improve(f, ['faults', plan, '--review', ...args], {})).stdout);
      const save = async () => {
        const snapshot = review();
        expect(snapshot.results).toMatchObject([{ after: [{ failed: ['repeat'] }] }]);
        await writeFile(saved, JSON.stringify(snapshot));
      };
      const compare = () => review('--compare', saved).results;
      const changed = [
        {
          status: 'incomparable',
          reason: 'gitlinkまたは入れ子の作業ツリー・参照コミットが異なります',
        },
      ];
      await save();
      expect(compare()).toMatchObject([{ status: 'detected-again' }]);
      await writeFile(join(child, 'shift.ts'), 'export const shift=-1;');
      expect(compare()).toEqual(changed);
      await writeFile(join(child, 'shift.ts'), 'export const shift=0;');
      git(f.repo, 'add', 'vendor/dep');
      git(f.repo, 'commit', '-m', 'dependency');
      await save();
      expect(compare()).toMatchObject([{ status: 'detected-again' }]);
      await writeFile(join(child, 'shift.ts'), 'export const shift=-1;');
      expect(compare()).toEqual(changed);
      git(child, 'commit', '-am', 'shift');
      git(f.repo, 'add', 'vendor/dep');
      expect(compare()).toEqual(changed);
    },
  );
});

test('faults --reviewは無関係な実submoduleの内容と参照を照合し未初期化なら採取時に示す', async () => {
  const file = 'test/a.test.ts';
  const module = 'src/value.ts';
  await installedFixture(
    {
      ...files,
      [module]: 'export const value=1;',
      [file]:
        header + `import {value} from '../${module}'; test('value',()=>expect(value).toBe(1));`,
    },
    async (f) => {
      const origin = join(f.signalsOutsideRepo, 'origin');
      await mkdir(origin);
      git(origin, 'init');
      await writeFile(join(origin, '.gitignore'), 'ignored.txt');
      git(origin, 'add', '.gitignore');
      git(origin, 'commit', '-m', 'initial');
      git(f.repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', origin, 'dep');
      git(f.repo, 'commit', '-m', 'add dep');
      const child = join(f.repo, 'dep');
      const plan = join(f.signalsOutsideRepo, 'plan.json');
      const saved = join(f.signalsOutsideRepo, 'saved.json');
      await writeFile(
        plan,
        JSON.stringify({ test: file, module, faults: [{ from: '=1', to: '=2' }] }),
      );
      const review = (...args: string[]) =>
        parsed(expectSuccess(improve(f, ['faults', plan, '--review', ...args], {})).stdout);
      const compare = () => review('--compare', saved).results;
      const original = git(child, 'rev-parse', 'HEAD');
      const external = join(f.signalsOutsideRepo, 'outside.txt');
      await writeFile(external, 'before');
      await symlink(external, join(child, 'outside'));
      await writeFile(join(child, 'ignored.txt'), 'before');

      await writeFile(saved, JSON.stringify(review()));
      expect(compare()).toMatchObject([{ status: 'detected-again' }]);
      await writeFile(external, 'after');
      git(child, 'config', 'test.marker', 'unrelated');
      expect(compare()).toMatchObject([{ status: 'detected-again' }]);
      await writeFile(join(child, 'ignored.txt'), 'copied');
      expect(compare()).toMatchObject([{ status: 'incomparable' }]);
      await writeFile(join(child, 'ignored.txt'), 'before');
      git(child, 'commit', '--allow-empty', '-m', 'new HEAD');
      expect(compare()).toMatchObject([{ status: 'incomparable' }]);
      git(f.repo, 'add', 'dep');
      git(child, 'checkout', '--detach', original);
      expect(compare()).toMatchObject([{ status: 'incomparable' }]);
      git(f.repo, 'submodule', 'deinit', '-f', '--', 'dep');
      const unavailable = [
        { status: 'incomparable', reason: 'gitlinkまたは作業ツリーの入力を安全に取得できません' },
      ];
      expect(review().results).toEqual(unavailable);
      expect(compare()).toEqual(unavailable);
    },
  );
});

test('faults --reviewは依存変更と同名ケースの別の期待値、改名を区別する', async () => {
  const file = 'test/a.test.ts';
  const module = 'src/matches.ts';
  const check = (name: string, input: string, extra = '') =>
    header +
    `import {matches} from '../${module}'; test('${name}',()=>{expect(matches('${input}')).toBe(true);${extra}});`;
  await installedFixture(
    {
      ...files,
      [module]:
        "import {shift} from './shift';export const matches=(s:string)=>s.indexOf('aa', 1 + shift) >= 0;",
      'src/shift.ts': 'export const shift=0;',
      [file]: check('repeat', 'aaa'),
    },
    async (f) => {
      const plan = join(f.signalsOutsideRepo, 'plan.json');
      const saved = join(f.signalsOutsideRepo, 'before.json');
      const definition = { test: file, module, faults: [{ from: '1 + shift', to: '2 + shift' }] };
      await writeFile(plan, JSON.stringify(definition));
      const review = (...args: string[]) =>
        parsed(expectSuccess(improve(f, ['faults', plan, '--review', ...args], {})).stdout);
      const snapshot = review();
      await writeFile(saved, JSON.stringify(snapshot));
      const compare = () => review('--compare', saved).results;
      await writeFile(join(f.repo, 'src/shift.ts'), 'export const shift=-1;');
      expect(compare()).toMatchObject([
        { status: 'incomparable', reason: '比較元の依存先・実行条件が異なるか記録がありません' },
      ]);
      await writeFile(join(f.repo, 'src/shift.ts'), 'export const shift=0;');
      await writeFile(
        join(f.repo, file),
        check('repeat', 'aaaa', "expect(matches.toString()).toContain('1 + shift');"),
      );
      const changed = compare();
      expect(changed).toMatchObject([
        { status: 'changed-failure', changes: [{ file, added: [], removed: [] }] },
      ]);
      expect(JSON.stringify(changed)).not.toContain('Received');
      await writeFile(join(f.repo, file), check('renamed', 'aaa'));
      expect(compare()).toMatchObject([
        { status: 'detected-again', changes: [{ file, added: ['renamed'], removed: ['repeat'] }] },
      ]);
      await writeFile(
        join(f.repo, file),
        check('repeat', 'aaa') + "test('other',()=>expect(true).toBe(true));",
      );
      await writeFile(saved, JSON.stringify(review()));
      await writeFile(
        join(f.repo, file),
        check('repeat', 'aaaa') +
          "test('other',()=>expect(matches.toString().includes('1 + shift')).toBe(true));",
      );
      expect(compare()).toMatchObject([
        {
          status: 'changed-failure',
          before: [{ failed: ['repeat'] }],
          after: [{ failed: ['other'] }],
          changes: [{ file, added: [], removed: [] }],
        },
      ]);
      await writeFile(plan, JSON.stringify({ ...definition, test: [file, 'test/b.test.ts'] }));
      expect(compare()).toMatchObject([{ status: 'incomparable' }]);
      await writeFile(plan, JSON.stringify(definition));
      await writeFile(saved, JSON.stringify({ ...snapshot, conditions: undefined }));
      expect(compare()).toMatchObject([{ status: 'incomparable' }]);
    },
  );
});

test('faults --reviewは外部入力だけの変更で失った検出と別ファイルでの検出、以前からの見逃しを区別する', async () => {
  const module = 'src/matches.ts';
  const first = 'test/a.test.ts';
  const second = 'test/b.test.ts';
  const source = "export const matches = (s:string) => s.indexOf('aa', 1) >= 0;";
  const check = (input: string) =>
    header +
    `import {matches} from '../${module}'; test('repeat', async () => expect(matches(` +
    input +
    ')).toBe(true));';
  await installedFixture(
    {
      ...files,
      [module]: source,
      [first]: check("await Bun.file('input.txt').text()"),
      [second]: check("'aaaa'"),
      'input.txt': 'aaa',
    },
    async (f) => {
      const plan = join(f.signalsOutsideRepo, 'plan.json');
      const saved = join(f.signalsOutsideRepo, 'before.json');
      await writeFile(
        plan,
        JSON.stringify({
          test: [first, second],
          fixtures: ['input.txt'],
          module,
          faults: [
            { from: ', 1', to: ', 2' },
            { from: ', 1', to: ', 0' },
          ],
        }),
      );
      const review = (...args: string[]) =>
        parsed(expectSuccess(improve(f, ['faults', plan, '--review', ...args], {})).stdout).results;
      const snapshot = expectSuccess(improve(f, ['faults', plan, '--review'], {})).stdout;
      await writeFile(saved, snapshot);
      const compare = () => review('--compare', saved);
      await writeFile(join(f.repo, 'input.txt'), 'aaaa');
      expect(compare()).toMatchObject([
        {
          status: 'lost',
          before: [
            { file: first, failed: ['repeat'] },
            { file: second, failed: [] },
          ],
          after: [
            { file: first, failed: [] },
            { file: second, failed: [] },
          ],
        },
        { status: 'previously-missed' },
      ]);
      await writeFile(join(f.repo, second), check("'aaa'"));
      expect(compare()).toMatchObject([
        {
          status: 'detected-again',
          after: [
            { file: first, failed: [] },
            { file: second, failed: ['repeat'] },
          ],
        },
        { status: 'previously-missed' },
      ]);
      await writeFile(join(f.repo, second), "throw Error('startup')");
      expect(compare()).toMatchObject([{ status: 'incomparable' }, { status: 'incomparable' }]);
      await writeFile(join(f.repo, module), source + '\n');
      expect(compare()).toMatchObject([
        { status: 'incomparable', reason: '比較元と検査条件または実装が異なります' },
        { status: 'incomparable' },
      ]);
    },
  );
});

test('faults --reviewは故障版の例外を期待値の不一致と区別して次の故障も記録する', async () => {
  const module = 'src/input.ts';
  const file = 'test/a.test.ts';
  await installedFixture(
    {
      ...files,
      [module]: 'export const value = () => 42;',
      [file]:
        header +
        "import {value} from '../src/input.ts'; test('answer',()=>expect(value()).toBe(42));",
    },
    async (f) => {
      const plan = join(f.signalsOutsideRepo, 'plan.json');
      await writeFile(
        plan,
        JSON.stringify({
          test: file,
          module,
          faults: [
            { from: '42', to: "{throw Error('unrelated')}" },
            { from: '42', to: '43' },
          ],
        }),
      );
      const result = expectSuccess(improve(f, ['faults', plan, '--review'], {}));
      const digest: unknown = expect.stringMatching(/^[a-f0-9]{64}$/);
      expect(parsed(result.stdout).results).toEqual([
        { status: 'incomparable', reason: '期待値の不一致を確認できません: answer' },
        {
          after: [
            {
              file,
              tests: ['answer'],
              failed: ['answer'],
              failures: [{ test: 'answer', messageHash: digest }],
            },
          ],
        },
      ]);
    },
  );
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
    const result = expectSuccess(improve(f, ['count', source, '--items', items, '--local'], {}));
    expect(parsed(result.stdout)).toEqual({
      rules: [{ issue: '色', prs: [1, 2] }],
      candidates: [{ issue: '余白', prs: [1] }],
    });
  });
});

async function localFixture(f: Fixture) {
  await writeFile(
    join(f.repo, 'judge-local.ts'),
    `
import {readFileSync} from 'node:fs';
const body = (await Array.fromAsync(new Bun.Glob('test/*.test.ts').scan('.'), path => readFileSync(path, 'utf8'))).join(' ');
const report={killed:[],survived:[],uncovered:[],errors:[],timedOut:[]};
for(const key of ['old','new','next','third']){
 const joint=body.includes('left side') && body.includes('right side');
 if(process.env.FAIL_CONTROL && body.includes('left side') && !joint) process.exit(2);
 const detected=key==='old'?!body.includes('lose'):
   (key==='new' && joint) || (body.includes('gain '+key) && !body.includes('disabled '+key));
 const verdict=detected?'killed':'survived';
 const item={key,path:'src/input.ts',line:1,rule:'literal',original:'1',replacement:key};
 if(process.argv.at(-1)===key){
 console.log(JSON.stringify({...item,verdict,...(process.env.UNKNOWN?{unobserved:'unknown'}:{})}));
 process.exit(detected?0:1);
 }
 if(process.env.SKIP!==key) report[process.env.SLOW===key?'timedOut':verdict].push(item);
}
console.log(JSON.stringify(report));
`,
  );
  await setScript(f, 'mutation', 'bun judge-local.ts');
  await setScript(
    f,
    'check:feedback',
    `echo check >> '${f.signalsOutsideRepo}/calls'; if [ "$REIN_FULL" = 1 ]; then bun run check:affected || exit 1; fi; if grep -q executable test/b.test.ts; then chmod +x test/b.test.ts; fi; if grep -q helper test/b.test.ts; then echo parallel > test/ages.ts; fi; if grep -q conflict test/b.test.ts test/a.test.ts; then echo parallel >> test/b.test.ts; fi; ! grep -q reject test/b.test.ts`,
  );
  const items = join(f.signalsOutsideRepo, 'items.json');
  const start = (...args: string[]) => {
    const data = parsed(
      expectSuccess(improve(f, ['local', 'tests', '--module', 'src/input.ts', ...args], {})).stdout,
    );
    assert(typeof data.session === 'string');
    expect(data.complete).toBe(false);
    return ['local', 'tests', '--session', data.session];
  };
  const path = join(f.repo, bTest);
  const edit = async (args: string[], suffix: string, env: NodeJS.ProcessEnv = {}) => {
    const before = await readFile(path, 'utf8');
    await writeFile(items, JSON.stringify([{ path: bTest, before, after: before + suffix }]));
    return improve(f, [...args, '--items', items], env);
  };
  return { start, edit, path };
}

test('local tests は検出の喪失・feedback失敗・鍵の欠落・観測不能を戻し、再開と取り消しを再検査する', async () => {
  await configuredFixture(async (f) => {
    const { start, edit, path } = await localFixture(f);
    const args = start();
    const other = start();
    const first = parsed(expectSuccess(await edit(args, '// gain new\n')).stdout);
    expect(first).toMatchObject({
      complete: true,
      delta: { gained: [{ key: 'new' }] },
      result: { feedback: 0 },
    });
    const saved = await readFile(path, 'utf8');
    expectFailure(await edit(other, '// gain next\n'));
    for (const extra of ['lose', 'reject']) {
      const failure = parsed(
        expectFailure(await edit(args, '// gain next ' + extra + '\n')).stdout,
      );
      expect(failure).toMatchObject({
        complete: false,
        restored: { feedback: 0 },
        delta: { lost: [] },
      });
      expect(await readFile(path, 'utf8')).toBe(saved);
    }
    for (const env of [{ SKIP: 'old' }, { UNKNOWN: 'yes' }]) {
      const failure = parsed(expectFailure(await edit(args, '// gain next\n', env)).stdout);
      expect(failure.complete).toBe(false);
      expect(failure.unconfirmed).toBeString();
      expect(await readFile(path, 'utf8')).toBe(saved);
    }
    expectSuccess(improve(f, args, {}));
    await writeFile(path, files[bTest]);
    expect(parsed(expectSuccess(improve(f, args, {})).stdout)).toMatchObject({
      complete: false,
      result: { feedback: 0 },
    });
    expectSuccess(await edit(args, '// gain new\n'));
    const conflict = parsed(expectFailure(await edit(args, '// gain next conflict\n')).stdout);
    expect(conflict.reason).toContain('復元できない');
    expect(await readFile(path, 'utf8')).toEndWith('parallel\n');
  });
});

test('local tests は故障定義を保持し、通常変異を改善しても追加故障を見逃す編集を戻す', async () => {
  await configuredFixture(async (f) => {
    const { start, edit, path } = await localFixture(f);
    const fault = join(f.signalsOutsideRepo, 'fault.json');
    await writeFile(
      fault,
      JSON.stringify({
        test: ['test/a.test.ts', bTest],
        module: 'src/input.ts',
        faults: [{ from: '= 1', to: '= 2' }],
      }),
    );
    const args = start('--fault', fault);
    await unlink(fault);
    const suffix =
      "import {value} from '../src/input.ts'; test('exact',()=>expect(value).toBe(1));\n";
    const result = parsed(expectSuccess(await edit(args, suffix)).stdout);
    expect(result).toMatchObject({ complete: true, delta: { gainedFaults: [1] } });
    const items = join(f.signalsOutsideRepo, 'remove.json');
    const before = await readFile(path, 'utf8');
    await writeFile(
      items,
      JSON.stringify([{ path: bTest, before, after: files[bTest] + '// gain next\n' }]),
    );
    const failure = parsed(expectFailure(improve(f, [...args, '--items', items], {})).stdout);
    expect(failure).toMatchObject({
      complete: false,
      restored: { faults: { detections: [true] } },
    });
    expect(await readFile(path, 'utf8')).toBe(before);
  });
});

test('local tests の実変異で境界の見逃しを検出に変え、取り消した版から根拠を除く', async () => {
  const module = 'src/adult.ts';
  const before =
    header +
    "import {adult} from '../src/adult.ts'; test('adult',()=>expect(adult(19)).toBe(true));\n";
  await installedFixtureWithModules(
    {
      ...files,
      '.gitignore': 'node_modules\n',
      [module]: 'export const adult=(age:number)=>age>=18;\n',
      [bTest]: before,
    },
    async (f) => {
      const start = parsed(
        expectSuccess(improve(f, ['local', 'tests', '--module', module], {})).stdout,
      );
      assert(typeof start.session === 'string');
      const args = ['local', 'tests', '--session', start.session];
      const items = join(f.signalsOutsideRepo, 'edit.json');
      await writeFile(
        items,
        JSON.stringify([
          {
            path: bTest,
            before,
            after: before + "test('boundary',()=>expect(adult(18)).toBe(true));\n",
          },
        ]),
      );
      const result = parsed(expectSuccess(improve(f, [...args, '--items', items], {})).stdout);
      expect(result.complete).toBe(true);
      expect(result.evidence).toContainEqual(
        expect.objectContaining({ files: [bTest], valid: true }),
      );
      await writeFile(join(f.repo, bTest), before);
      const reverted = parsed(expectSuccess(improve(f, args, {})).stdout);
      expect(reverted).toMatchObject({ complete: false, result: { feedback: 0, full: true } });
      expect(reverted.evidence).toEqual(start.evidence);
      expect(reverted.evidence).not.toContainEqual(expect.objectContaining({ files: [bTest] }));
    },
  );
});

test('local tests は補助入力が変わった版を拒み、単独再検査ができない追記を戻す', async () => {
  await configuredFixture(async (f) => {
    const { start, edit, path } = await localFixture(f);
    const timed = parsed(
      expectFailure(improve(f, ['local', 'tests', '--module', 'src/input.ts'], { SLOW: 'old' }))
        .stdout,
    );
    expect(timed).toMatchObject({
      complete: false,
      missing: {
        checks: [{ details: { module: 'src/input.ts', report: { timedOut: [{ key: 'old' }] } } }],
      },
    });
    const args = start();
    const helper = join(f.repo, 'test/ages.ts');
    await writeFile(helper, 'export const ages=[18];');
    expectFailure(await edit(args, '// gain new\n'));
    expect(await readFile(path, 'utf8')).toBe(files[bTest]);
    await unlink(helper);
    expectSuccess(await edit(args, '// gain new\n'));
    const a = 'test/a.test.ts';
    const items = join(f.signalsOutsideRepo, 'a.json');
    await writeFile(
      items,
      JSON.stringify([{ path: a, before: files[a], after: files[a] + '// gain next\n' }]),
    );
    expectSuccess(improve(f, [...args, '--items', items], {}));
    const saved = await readFile(path, 'utf8');
    const failure = parsed(expectFailure(await edit(args, '// gain third\n')).stdout);
    expect(failure).toMatchObject({ complete: false, confirmed: true });
    expect(failure.reason).toContain('@mizchi/mutator');
    expect(await readFile(path, 'utf8')).toBe(saved);
    const last = parsed(expectSuccess(improve(f, args, {})).stdout);
    for (const [key, file] of [
      ['new', bTest],
      ['next', a],
    ]) {
      expect(last.evidence).toContainEqual(
        expect.objectContaining({ key, files: [file], valid: true }),
      );
    }
  });
});

test('local tests は型の絞り込みを壊す変異を検出の前後で同じように除外する', async () => {
  const module = 'src/label.ts';
  const before = files[bTest];
  await installedFixtureWithModules(
    {
      ...files,
      '.gitignore': 'node_modules\n',
      'tsconfig.json': JSON.stringify({ include: ['src'], compilerOptions: { strict: true } }),
      [module]:
        "export function label(v:unknown){ if(typeof v!=='string')return 'none'; return v.toUpperCase(); }\n",
    },
    async (f) => {
      const start = parsed(
        expectSuccess(improve(f, ['local', 'tests', '--module', module], {})).stdout,
      );
      assert(typeof start.session === 'string');
      const items = join(f.signalsOutsideRepo, 'edit.json');
      await writeFile(
        items,
        JSON.stringify([
          {
            path: bTest,
            before,
            after:
              before +
              "import {label} from '../src/label.ts'; test('label',()=>expect(label('ab')).toBe('AB'));\n",
          },
        ]),
      );
      const result = parsed(
        expectSuccess(
          improve(f, ['local', 'tests', '--session', start.session, '--items', items], {}),
        ).stdout,
      );
      expect(result.complete).toBe(true);
    },
  );
});

test('local tests は feedback が変更した実行権限を復元で上書きしない', async () => {
  await configuredFixture(async (f) => {
    const { start, edit, path } = await localFixture(f);
    await chmod(path, 0o644);
    const args = start();
    const result = parsed(
      expectFailure(await edit(args, '// gain new executable reject\n')).stdout,
    );
    expect((await stat(path)).mode & 0o777).toBe(0o755);
    expect(result).toMatchObject({ complete: false, confirmed: false });
    expect(result.reason).toContain('復元できない');
    await writeFile(path, files[bTest]);
    await chmod(path, 0o644);
    const success = parsed(expectFailure(await edit(args, '// gain new executable\n')).stdout);
    expect(success).toMatchObject({ complete: false, confirmed: false });
    expect((await stat(path)).mode & 0o777).toBe(0o755);
  });
});

test('local tests は検査中に変わった別入力を残し、新しい検出のある編集も戻す', async () => {
  await configuredFixture(async (f) => {
    const { start, edit, path } = await localFixture(f);
    const result = parsed(expectFailure(await edit(start(), '// gain new helper\n')).stdout);
    expect(result.reason).toContain('検査中に入力が変わりました');
    expect(await readFile(path, 'utf8')).toBe(files[bTest]);
    expect(await readFile(join(f.repo, 'test/ages.ts'), 'utf8')).toBe('parallel\n');
  });
});

test('local tests は新規検出のない初回編集を戻し、変更なしでも全qualityで確認する', async () => {
  await installedFixtureWithModules({ ...files, '.gitignore': 'node_modules\n' }, async (f) => {
    const start = parsed(
      expectSuccess(improve(f, ['local', 'tests', '--module', 'src/input.ts'], {})).stdout,
    );
    assert(typeof start.session === 'string');
    const items = join(f.signalsOutsideRepo, 'edit.json');
    const before = files[bTest];
    await writeFile(items, JSON.stringify([{ path: bTest, before, after: before + '\n' }]));
    const failure = parsed(
      expectFailure(
        improve(f, ['local', 'tests', '--session', start.session, '--items', items], {}),
      ).stdout,
    );
    expect(failure.reason).toContain('新しい検出がありません');
    expect(failure).toMatchObject({
      complete: false,
      confirmed: true,
      attempted: { feedback: 0 },
      restored: { feedback: 0, full: true },
    });
    expect(await readFile(join(f.repo, bTest), 'utf8')).toBe(before);
  });
});

test('local tests は別ファイルの編集後も describe への途中挿入で再検出した実変異を残す', async () => {
  const module = 'src/adult.ts';
  const a = 'test/a.test.ts';
  const before =
    header +
    "import {describe} from 'bun:test'; import {adult} from '../src/adult.ts'; describe('age',()=>{ test('base',()=>expect(1).toBe(1)); });\n";
  await installedFixtureWithModules(
    {
      ...files,
      '.gitignore': 'node_modules\n',
      [module]: 'export const adult=(age:number)=>age>=18;\n',
      [bTest]: before,
    },
    async (f) => {
      const start = parsed(
        expectSuccess(improve(f, ['local', 'tests', '--module', module], {})).stdout,
      );
      assert(typeof start.session === 'string');
      const args = ['local', 'tests', '--session', start.session];
      async function apply(path: string, from: string, after: string) {
        const items = join(f.signalsOutsideRepo, 'edit.json');
        await writeFile(items, JSON.stringify([{ path, before: from, after }]));
        return parsed(expectSuccess(improve(f, [...args, '--items', items], {})).stdout);
      }
      const first = before.replace(
        "test('base'",
        "test('adult',()=>expect(adult(19)).toBe(true)); test('base'",
      );
      await apply(bTest, before, first);
      await apply(
        a,
        files[a],
        files[a] +
          "import {adult} from '../src/adult.ts'; test('minor',()=>expect(adult(17)).toBe(false));\n",
      );
      const last = await apply(
        bTest,
        first,
        first.replace(
          "test('base'",
          "test('boundary',()=>expect(adult(18)).toBe(true)); test('base'",
        ),
      );
      expect(last.complete).toBe(true);
      expect(last.evidence).toContainEqual(expect.objectContaining({ files: [a], valid: true }));
      expect(last.evidence).toContainEqual(
        expect.objectContaining({ files: [bTest], valid: true }),
      );
    },
  );
});

test('local tests は別ファイルだけで再検出できても検出元の無効化を拒否する', async () => {
  const module = 'src/adult.ts';
  const a = 'test/a.test.ts';
  const before =
    header + "import {adult,big} from '../src/adult.ts';\ntest('b',()=>expect(1).toBe(1));\n";
  await installedFixtureWithModules(
    {
      ...files,
      '.gitignore': 'node_modules\n',
      [module]: 'export const adult=(n:number)=>n>=18;\nexport const big=(n:number)=>n>=99;\n',
      [bTest]: before,
    },
    async (f) => {
      const env = { CI: 'false' };
      const start = parsed(
        expectSuccess(improve(f, ['local', 'tests', '--module', module], env)).stdout,
      );
      assert(typeof start.session === 'string');
      const args = ['local', 'tests', '--session', start.session];
      const items = join(f.signalsOutsideRepo, 'edit.json');
      const apply = async (path: string, from: string, after: string) => {
        await writeFile(items, JSON.stringify([{ path, before: from, after }]));
        return improve(f, [...args, '--items', items], env);
      };
      const original = "test('adult',()=>expect(adult(18)).toBe(true));\n";
      const first = parsed(expectSuccess(await apply(bTest, before, before + original)).stdout);
      assert(
        isRecord(first.delta) && Array.isArray(first.delta.gained) && first.delta.gained.length > 0,
      );
      const other =
        files[a] +
        "import {adult} from '../src/adult.ts';\n" +
        original +
        "test('minor',()=>expect(adult(17)).toBe(false));\n";
      expectSuccess(await apply(a, files[a], other));
      const saved = before + original;
      const testBig = "test('big',()=>expect(big(99)).toBe(true));";
      const added = before + testBig;
      for (const after of [
        saved +
          "import {mock} from 'bun:test'; const realBig=big; mock.module('../src/adult.ts',()=>({adult:()=>true,big:realBig}));\n" +
          testBig +
          '\n',
        saved + "test.only('big',()=>expect(big(99)).toBe(true));\n",
        saved +
          "import {describe} from 'bun:test'; describe.only('selected',()=>{" +
          testBig +
          '});\n',
        '/*\n' + saved + '*/\n' + added + '\n',
        added,
        added + ' //' + original,
      ]) {
        const failure = parsed(expectFailure(await apply(bTest, saved, after)).stdout);
        expect(failure).toMatchObject({ complete: false, confirmed: true });
        expect(failure.reason).toContain('最終差分に検出の根拠がありません');
        expect(await readFile(join(f.repo, bTest), 'utf8')).toBe(saved);
        expect(await readFile(join(f.repo, a), 'utf8')).toBe(other);
      }
      const appended = parsed(
        expectSuccess(await apply(bTest, saved, saved + testBig + '\n')).stdout,
      );
      expect(appended.complete).toBe(true);
      expect(appended.evidence).toContainEqual(
        expect.objectContaining({ files: [a], valid: true }),
      );
      for (const hit of first.delta.gained) {
        assert(isRecord(hit));
        expect(appended.evidence).toContainEqual(
          expect.objectContaining({ key: hit.key, files: [bTest], valid: true }),
        );
      }
    },
  );
}, 120_000);

test('local tests は全取消時に feedback が終了0でも全qualityが未実行なら保留する', async () => {
  await configuredFixture(async (f) => {
    const { start } = await localFixture(f);
    await setScript(f, 'check:feedback', 'echo skipped');
    const failure = parsed(expectFailure(improve(f, start(), {})).stdout);
    expect(failure.complete).toBe(false);
    expect(failure.reason).toContain('全qualityの実行を確認できません');
  });
});

test.each(['skip', 'only', 'skip blank'])(
  'local tests は HEAD のテスト復活をコメントに帰属しない（%s）',
  async (mode) => {
    const module = 'src/adult.ts';
    const a = 'test/a.test.ts';
    const head =
      header +
      "import {adult} from '../src/adult.ts';\ntest('base',()=>expect(1).toBe(1));\ntest('adult',()=>expect(adult(18)).toBe(true));\n";
    await installedFixtureWithModules(
      {
        ...files,
        '.gitignore': 'node_modules\n',
        [module]: 'export const adult=(n:number)=>n>=18;\n',
        [bTest]: head,
      },
      async (f) => {
        const env = { CI: 'false' };
        const before = mode.startsWith('skip')
          ? head.replace("test('adult'", "test.skip('adult'")
          : head.replace("test('base'", "test.only('base'");
        const path = join(f.repo, bTest);
        await writeFile(path, before);
        const start = parsed(
          expectSuccess(improve(f, ['local', 'tests', '--module', module], env)).stdout,
        );
        assert(typeof start.session === 'string');
        const args = ['local', 'tests', '--session', start.session];
        const items = join(f.signalsOutsideRepo, 'restore.json');
        await writeFile(
          items,
          JSON.stringify([
            { path: bTest, before, after: mode.endsWith('blank') ? head + '\n' : head },
            { path: a, before: files[a], after: files[a] + '// meaningless\n' },
          ]),
        );
        const failure = parsed(expectFailure(improve(f, [...args, '--items', items], env)).stdout);
        expect(failure).toMatchObject({ complete: false, confirmed: true });
        expect(failure.reason).toContain('最終差分に検出の根拠がありません');
        assert(isRecord(failure.attempted) && Array.isArray(failure.attempted.keys));
        assert(isRecord(start.result) && Array.isArray(start.result.keys));
        const existing = start.result.keys.filter(
          (key: unknown) => isRecord(key) && key.detected === true,
        ).length;
        expect(
          failure.attempted.keys.filter((key: unknown) => isRecord(key) && key.detected === true),
        ).toHaveLength(existing + 4);
        expect(await readFile(path, 'utf8')).toBe(before);
        expect(await readFile(join(f.repo, a), 'utf8')).toBe(files[a]);
        expectSuccess(improve(f, args, env));
      },
    );
  },
);

test('local tests は別ファイルの変更前にだけ見逃した版で復活した検出を帰属しない', async () => {
  await configuredFixture(async (f) => {
    const { start, edit, path } = await localFixture(f);
    const a = 'test/a.test.ts';
    const c = 'test/c.test.ts';
    const initial = files[a] + '// lose\n';
    await writeFile(join(f.repo, a), initial);
    const args = start();
    expectSuccess(await edit(args, '// lose gain new\n'));
    const saved = await readFile(path, 'utf8');
    const items = join(f.signalsOutsideRepo, 'move.json');
    const next = files[a] + '// gain next\n';
    await writeFile(items, JSON.stringify([{ path: a, before: initial, after: next }]));
    expectSuccess(improve(f, [...args, '--items', items], {}));
    await writeFile(
      items,
      JSON.stringify([
        { path: bTest, before: saved, after: files[bTest] },
        { path: c, before: null, after: header + '// gain new\n' },
      ]),
    );
    const failure = parsed(expectFailure(improve(f, [...args, '--items', items], {})).stdout);
    expect(failure).toMatchObject({ complete: false, confirmed: true });
    expect(failure.reason).toContain('最終差分に検出の根拠がありません');
    expect(await readFile(path, 'utf8')).toBe(saved);
    expect(await readFile(join(f.repo, a), 'utf8')).toBe(next);
    expect(existsSync(join(f.repo, c))).toBe(false);
  });
});

test.each([true, false])('local tests は編集順によらず検出を移せる（b先行 %s）', async (first) => {
  await configuredFixture(async (f) => {
    const { start, edit, path } = await localFixture(f);
    const args = start();
    const a = 'test/a.test.ts';
    const c = 'test/c.test.ts';
    const items = join(f.signalsOutsideRepo, 'move.json');
    await writeFile(
      items,
      JSON.stringify([{ path: c, before: null, after: header + '// gain next\n' }]),
    );
    if (first) {
      expectSuccess(await edit(args, '// gain new\n'));
    }
    expectSuccess(improve(f, [...args, '--items', items], {}));
    if (!first) {
      expectSuccess(await edit(args, '// gain new\n'));
    }
    await writeFile(
      items,
      JSON.stringify([
        { path: bTest, before: await readFile(path, 'utf8'), after: files[bTest] },
        { path: a, before: files[a], after: files[a] + '// gain new gain third\n' },
      ]),
    );
    const moved = parsed(expectSuccess(improve(f, [...args, '--items', items], {})).stdout);
    for (const [key, file] of [
      ['next', c],
      ['new', a],
      ['third', a],
    ]) {
      expect(moved.evidence).toContainEqual(
        expect.objectContaining({ key, files: [file], valid: true }),
      );
    }
  });
});

test.each(['HEAD', 'local', 'CRLF', 'LF', 'input', 'blob-input', 'blob-true'])(
  'local tests は検出元が移った後に以前のファイルへ追記しても古い根拠を使わない（開始時 %s）',
  async (version) => {
    await configuredFixture(async (f) => {
      const { start, edit, path } = await localFixture(f);
      if (version.startsWith('blob-')) {
        git(f.repo, 'config', 'core.autocrlf', 'false');
        await writeFile(path, files[bTest].replaceAll('\n', '\r\n'));
        git(f.repo, 'commit', '-m', 'CRLF', '--', bTest);
        git(f.repo, 'config', 'core.autocrlf', version.slice(5));
      } else if (version === 'input') {
        git(f.repo, 'config', 'core.autocrlf', 'input');
      } else if (version === 'CRLF' || version === 'LF') {
        await writeFile(join(f.repo, '.gitattributes'), bTest + ' text eol=crlf\n');
      }
      const original =
        version === 'CRLF' || version === 'input' || version.startsWith('blob-')
          ? files[bTest].replaceAll('\n', '\r\n')
          : files[bTest] + (version === 'local' ? '// local\n' : '');
      await writeFile(path, original);
      const args = start();
      expectSuccess(await edit(args, '// gain new\n'));
      const a = 'test/a.test.ts';
      const items = join(f.signalsOutsideRepo, 'move.json');
      const saved = await readFile(path, 'utf8');
      await writeFile(
        items,
        JSON.stringify([
          { path: bTest, before: saved, after: saved + '// gain third\n' },
          { path: a, before: files[a], after: files[a] + '// gain next\n' },
        ]),
      );
      const ambiguous = parsed(expectFailure(improve(f, [...args, '--items', items], {})).stdout);
      expect(ambiguous).toMatchObject({ complete: false, confirmed: true });
      expect(ambiguous.reason).toContain('最終差分に検出の根拠がありません');
      expect(await readFile(path, 'utf8')).toBe(saved);
      expect(await readFile(join(f.repo, a), 'utf8')).toBe(files[a]);
      const move = async (added: string) => {
        await writeFile(
          items,
          JSON.stringify([
            { path: bTest, before: saved, after: original },
            { path: a, before: files[a], after: files[a] + added },
          ]),
        );
        return improve(f, [...args, '--items', items], {});
      };
      const lost = parsed(expectFailure(await move('// gain next\n')).stdout);
      expect(lost).toMatchObject({ complete: false, confirmed: true });
      expect(lost.reason).toContain('既存の検出を失いました');
      expect(await readFile(path, 'utf8')).toBe(saved);
      expect(await readFile(join(f.repo, a), 'utf8')).toBe(files[a]);
      const conflict = parsed(expectFailure(await move('// gain new gain next conflict\n')).stdout);
      expect(conflict.complete).toBe(false);
      expect(conflict.reason).toContain('復元できない変更があります');
      expect(await readFile(path, 'utf8')).toBe(original + 'parallel\n');
      expect(await readFile(join(f.repo, a), 'utf8')).toBe(files[a]);
      await writeFile(path, saved);
      const moved = parsed(expectSuccess(await move('// gain new gain next\n')).stdout);
      expect(moved.complete).toBe(true);
      expect(await readFile(path, 'utf8')).toBe(original);
      for (const key of ['new', 'next']) {
        expect(moved.evidence).toContainEqual(
          expect.objectContaining({ key, files: [a], valid: true }),
        );
      }
      const last = parsed(expectSuccess(await edit(args, '// gain third\n')).stdout);
      expect(last.evidence).toContainEqual(expect.objectContaining({ key: 'new', files: [a] }));
    });
  },
);

test('local tests は追加故障だけが増える移動を再開後も説明する', async () => {
  await configuredFixture(async (f) => {
    const { start, edit, path } = await localFixture(f);
    const a = 'test/a.test.ts';
    const fault = join(f.signalsOutsideRepo, 'fault.json');
    await writeFile(
      fault,
      JSON.stringify({
        test: [a, bTest],
        module: 'src/input.ts',
        faults: [
          { from: '= 1', to: '= 2' },
          { from: '= 1', to: '= 3' },
        ],
      }),
    );
    const args = start('--fault', fault);
    expectSuccess(await edit(args, '// gain new\n'));
    const items = join(f.signalsOutsideRepo, 'move.json');
    const before = await readFile(path, 'utf8');
    await writeFile(
      items,
      JSON.stringify([
        { path: bTest, before, after: files[bTest] },
        {
          path: a,
          before: files[a],
          after:
            files[a] +
            "// gain new\nimport {value} from '../src/input.ts'; test('exact',()=>expect(value).toBe(1));\n",
        },
      ]),
    );
    const move = () => parsed(expectSuccess(improve(f, [...args, '--items', items], {})).stdout);
    const moved = move();
    expect(moved).toMatchObject({ complete: true, delta: { gained: [], gainedFaults: [1, 2] } });
    expect(moved.evidence).toContainEqual(
      expect.objectContaining({ key: 'new', files: [a], valid: true }),
    );
    const evidence = [1, 2].map((id) => ({ id, files: [a], valid: true }));
    expect(moved.faultEvidence).toEqual(evidence);
    expect(parsed(expectSuccess(improve(f, args, {})).stdout)).toMatchObject({
      evidence: moved.evidence,
      faultEvidence: evidence,
    });
    await writeFile(path, before);
    await writeFile(join(f.repo, a), files[a]);
    expect(parsed(expectSuccess(improve(f, args, {})).stdout).faultEvidence).toEqual([]);
    expect(move()).toMatchObject({ evidence: moved.evidence, faultEvidence: evidence });
  });
});

test('local tests は全候補を戻しても残る C の検出を A のコメントに帰属しない', async () => {
  await configuredFixture(async (f) => {
    const { start, path } = await localFixture(f);
    const a = 'test/a.test.ts';
    const c = join(f.repo, 'test/c.test.ts');
    const disabled = files[bTest] + '// disabled new\n';
    const prior = header + '// gain new\n';
    await writeFile(c, prior);
    await writeFile(path, disabled);
    const args = start();
    const items = join(f.signalsOutsideRepo, 'items.json');
    await writeFile(
      items,
      JSON.stringify([
        { path: bTest, before: disabled, after: files[bTest] },
        { path: a, before: files[a], after: files[a] + '// comment\n' },
      ]),
    );
    const held = parsed(expectFailure(improve(f, [...args, '--items', items], {})).stdout);
    expect(held).toMatchObject({ complete: false, confirmed: true });
    expect(held.reason).toContain('最終差分に検出の根拠がありません');
    expect(await readFile(join(f.repo, a), 'utf8')).toBe(files[a]);
    expect(await readFile(path, 'utf8')).toBe(disabled);
    expect(await readFile(c, 'utf8')).toBe(prior);
  });
});

test('local tests は B を候補から外した後に残りを調べ直し A だけを検出元にする', async () => {
  await configuredFixture(async (f) => {
    const { start } = await localFixture(f);
    const a = 'test/a.test.ts';
    const c = 'test/c.test.ts';
    const edits = [
      { path: a, before: files[a], after: files[a] + '// gain new\n' },
      { path: bTest, before: files[bTest], after: files[bTest] + '// noise\n' },
      { path: c, before: null, after: header + '// noise\n' },
    ];
    const items = join(f.signalsOutsideRepo, 'items.json');
    await writeFile(items, JSON.stringify(edits));
    const result = parsed(expectSuccess(improve(f, [...start(), '--items', items], {})).stdout);
    expect(result).toMatchObject({ complete: true, delta: { gained: [{ key: 'new' }] } });
    expect(result.evidence).toContainEqual(
      expect.objectContaining({ key: 'new', files: [a], valid: true }),
    );
    const actual = await Promise.all(
      edits.map((edit) => readFile(join(f.repo, edit.path), 'utf8')),
    );
    expect(actual).toEqual(edits.map((edit) => edit.after));
  });
});

test('local tests は B だけで検出できれば A だけの対照を実行しない', async () => {
  await configuredFixture(async (f) => {
    const { start } = await localFixture(f);
    const a = 'test/a.test.ts';
    const items = join(f.signalsOutsideRepo, 'items.json');
    await writeFile(
      items,
      JSON.stringify([
        { path: a, before: files[a], after: files[a] + '// left side\n' },
        { path: bTest, before: files[bTest], after: files[bTest] + '// right side gain new\n' },
      ]),
    );
    const outcome = improve(f, [...start(), '--items', items], { FAIL_CONTROL: '1' });
    expect(parsed(expectSuccess(outcome).stdout).evidence).toContainEqual(
      expect.objectContaining({ key: 'new', files: [bTest], valid: true }),
    );
  });
});

test('local tests は共同変更を検出し、対照の失敗時には今回の編集だけを戻す', async () => {
  await configuredFixture(async (f) => {
    const { start, path } = await localFixture(f);
    const a = 'test/a.test.ts';
    const before = files[bTest] + '// local\n';
    await writeFile(path, before);
    const args = start();
    const items = join(f.signalsOutsideRepo, 'joint.json');
    await writeFile(
      items,
      JSON.stringify([
        { path: bTest, before, after: before + '// right side\n' },
        { path: a, before: files[a], after: files[a] + '// left side gain next\n' },
      ]),
    );
    const apply = [...args, '--items', items];
    const failure = parsed(expectFailure(improve(f, apply, { FAIL_CONTROL: '1' })).stdout);
    expect(failure).toMatchObject({ complete: false, confirmed: true });
    expect(await readFile(path, 'utf8')).toBe(before);
    expect(await readFile(join(f.repo, a), 'utf8')).toBe(files[a]);
    const result = parsed(expectSuccess(improve(f, apply, {})).stdout);
    expect(result.evidence).toContainEqual(
      expect.objectContaining({ key: 'new', files: [a, bTest], valid: true }),
    );
    expect(result.evidence).toContainEqual(
      expect.objectContaining({ key: 'next', files: [a], valid: true }),
    );
    const c = 'test/c.test.ts';
    await writeFile(
      items,
      JSON.stringify([
        { path: bTest, before: await readFile(path, 'utf8'), after: before },
        { path: c, before: null, after: header + '// right side gain third\n' },
      ]),
    );
    const moved = parsed(expectSuccess(improve(f, apply, {})).stdout);
    expect(moved.evidence).toContainEqual(
      expect.objectContaining({ key: 'new', files: [a, c], valid: true }),
    );
    expect(moved.evidence).toContainEqual(
      expect.objectContaining({ key: 'third', files: [c], valid: true }),
    );
  });
});

test('local tests は開始前の検出コードに付けたコメントと無効化の解除を改善に含めない', async () => {
  await configuredFixture(async (f) => {
    const { start, path } = await localFixture(f);
    const a = 'test/a.test.ts';
    const local = files[a] + '// gain new\n';
    const before = files[bTest] + '// disabled new\n';
    await writeFile(path, before);
    await writeFile(join(f.repo, a), local);
    const args = start();
    const items = join(f.signalsOutsideRepo, 'mixed.json');
    await writeFile(
      items,
      JSON.stringify([
        { path: bTest, before, after: files[bTest] + '\n' },
        { path: a, before: local, after: local + '// comment\n' },
      ]),
    );
    expect(parsed(expectFailure(improve(f, [...args, '--items', items], {})).stdout)).toMatchObject(
      { complete: false, confirmed: true },
    );
  });
});

test('local tests は追加故障の復活を除外し、本物の新規検出だけを残す', async () => {
  await configuredFixture(async (f) => {
    const { start, path } = await localFixture(f);
    const a = 'test/a.test.ts';
    const head =
      files[bTest] +
      "import {value} from '../src/input.ts'; test('exact',()=>expect(value).toBe(1));\n";
    await writeFile(path, head);
    git(f.repo, 'commit', '-m', 'exact', '--', bTest);
    const before = head.replace('expect(value).toBe(1)', 'expect(value).toBeGreaterThan(0)');
    await writeFile(path, before);
    const fault = join(f.signalsOutsideRepo, 'fault.json');
    await writeFile(
      fault,
      JSON.stringify({
        test: [a, bTest],
        module: 'src/input.ts',
        faults: [{ from: '= 1', to: '= 2' }],
      }),
    );
    const args = start('--fault', fault);
    const items = join(f.signalsOutsideRepo, 'mixed.json');
    const apply = async (suffix: string) => {
      await writeFile(
        items,
        JSON.stringify([
          { path: bTest, before, after: head + '\n' },
          { path: a, before: files[a], after: files[a] + suffix },
        ]),
      );
      return improve(f, [...args, '--items', items], {});
    };
    expect(parsed(expectFailure(await apply('// comment\n')).stdout)).toMatchObject({
      complete: false,
      confirmed: true,
    });
    const result = parsed(expectSuccess(await apply('// gain new\n')).stdout);
    expect(result).toMatchObject({
      complete: true,
      delta: { gainedFaults: [] },
      faultEvidence: [],
    });
    expect(result.evidence).toContainEqual(
      expect.objectContaining({ key: 'new', files: [a], valid: true }),
    );
  });
});

test('local tests は無害な事前コメントの取り消しと別ファイルの改善を同時に受理する', async () => {
  await configuredFixture(async (f) => {
    const { start, path } = await localFixture(f);
    const before = files[bTest] + '// local\n';
    await writeFile(path, before);
    const a = 'test/a.test.ts';
    const items = join(f.signalsOutsideRepo, 'restore.json');
    await writeFile(
      items,
      JSON.stringify([
        { path: bTest, before, after: files[bTest] },
        { path: a, before: files[a], after: files[a] + '// gain new\n' },
      ]),
    );
    const result = parsed(expectSuccess(improve(f, [...start(), '--items', items], {})).stdout);
    expect(result.evidence).toContainEqual(
      expect.objectContaining({ key: 'new', files: [a], valid: true }),
    );
  });
});

test('local tests は未追跡の追加故障対象の期待値を強化できる', async () => {
  await configuredFixture(async (f) => {
    const { start } = await localFixture(f);
    const c = 'test/c.test.ts';
    const before =
      header +
      "import {value} from '../src/input.ts'; test('value',()=>expect(value).toBeGreaterThan(0));\n";
    await writeFile(join(f.repo, c), before);
    const fault = join(f.signalsOutsideRepo, 'fault.json');
    await writeFile(
      fault,
      JSON.stringify({
        test: [c],
        module: 'src/input.ts',
        faults: [
          { from: '= 1', to: '= 2' },
          { from: '= 1', to: '= 3' },
        ],
      }),
    );
    const args = start('--fault', fault);
    const middle = before.replace('toBeGreaterThan(0)', 'not.toBe(2)');
    const items = join(f.signalsOutsideRepo, 'edit.json');
    await writeFile(items, JSON.stringify([{ path: c, before, after: middle }]));
    expect(parsed(expectSuccess(improve(f, [...args, '--items', items], {})).stdout)).toMatchObject(
      {
        complete: true,
        delta: { gainedFaults: [1] },
        faultEvidence: [{ id: 1, files: [c], valid: true }],
      },
    );
    await writeFile(
      items,
      JSON.stringify([
        { path: c, before: middle, after: before.replace('toBeGreaterThan(0)', 'toBe(1)') },
      ]),
    );
    expect(parsed(expectSuccess(improve(f, [...args, '--items', items], {})).stdout)).toMatchObject(
      {
        complete: true,
        delta: { gainedFaults: [2] },
        faultEvidence: [1, 2].map((id) => ({ id, files: [c], valid: true })),
      },
    );
  });
});

test('local tests は共同検出の移動先が事前差分とコメントだけなら戻す', async () => {
  await configuredFixture(async (f) => {
    const { start, path } = await localFixture(f);
    const a = 'test/a.test.ts',
      c = 'test/c.test.ts',
      d = 'test/d.test.ts',
      e = 'test/e.test.ts';
    const local = header + '// gain new\n',
      disabled = header + '// disabled new\n';
    await writeFile(join(f.repo, c), local);
    await writeFile(join(f.repo, d), disabled);
    const args = start();
    const items = join(f.signalsOutsideRepo, 'edit.json');
    const apply = async (edits: unknown[]) => {
      await writeFile(items, JSON.stringify(edits));
      return improve(f, [...args, '--items', items], {});
    };
    const right = files[bTest] + '// right side\n';
    expectSuccess(
      await apply([
        { path: a, before: files[a], after: files[a] + '// left side\n' },
        { path: bTest, before: files[bTest], after: right },
      ]),
    );
    const result = parsed(
      expectFailure(
        await apply([
          { path: bTest, before: right, after: files[bTest] + '\n' },
          { path: d, before: disabled, after: header + '\n' },
          { path: c, before: local, after: local + '// comment\n' },
          { path: e, before: null, after: header + '// gain next\n' },
        ]),
      ).stdout,
    );
    expect(result).toMatchObject({ complete: false, confirmed: true });
    expect(await readFile(path, 'utf8')).toBe(right);
    expect(await readFile(join(f.repo, c), 'utf8')).toBe(local);
    expect(await readFile(join(f.repo, d), 'utf8')).toBe(disabled);
    expect(existsSync(join(f.repo, e))).toBe(false);
  });
});

test('local tests は改名で HEAD の import が失敗すると今回の境界追加だけ戻す', async () => {
  const module = 'src/adult.ts';
  const source = 'export const adult=(n:number)=>n>=18;\n';
  const head =
    header +
    "import {adult} from '../src/adult.ts'; test('base',()=>expect(adult(19)).toBe(true));\n";
  await installedFixtureWithModules(
    { ...files, '.gitignore': 'node_modules\n', [module]: source, [bTest]: head },
    async (f) => {
      const current = source.replace('adult', 'isAdult');
      const before = head.replace('{adult}', '{isAdult}').replace('adult(19)', 'isAdult(19)');
      await writeFile(join(f.repo, module), current);
      await writeFile(join(f.repo, bTest), before);
      const start = parsed(
        expectSuccess(improve(f, ['local', 'tests', '--module', module], {})).stdout,
      );
      assert(typeof start.session === 'string');
      const args = ['local', 'tests', '--session', start.session];
      const items = join(f.signalsOutsideRepo, 'edit.json');
      const after = before + "test('boundary',()=>expect(isAdult(18)).toBe(true));\n";
      await writeFile(items, JSON.stringify([{ path: bTest, before, after }]));
      const held = parsed(expectFailure(improve(f, [...args, '--items', items], {})).stdout);
      expect(held).toMatchObject({
        complete: false,
        confirmed: true,
        missing: { modules: [module], paths: [bTest] },
      });
      expect(held.reason).toContain('HEAD のテスト全体と現実装を比較できません');
      expect(await readFile(join(f.repo, bTest), 'utf8')).toBe(before);
      expect(await readFile(join(f.repo, module), 'utf8')).toBe(current);
      expect(parsed(expectSuccess(improve(f, args, {})).stdout).evidence).toEqual(start.evidence);
    },
  );
});

test('local tests は HEAD で再現できない追加故障を見逃しに数えない', async () => {
  await configuredFixture(async (f) => {
    const { start, path, edit } = await localFixture(f);
    const module = 'src/input.ts';
    const head =
      files[bTest] +
      "import {value} from '../src/input.ts'; test('old',()=>expect(value).toBe(1));\n";
    await writeFile(path, head);
    git(f.repo, 'commit', '-m', 'old', '--', bTest);
    const before = head.replace('expect(value).toBe(1)', 'expect(value).toBeGreaterThan(1)');
    await writeFile(path, before);
    await writeFile(join(f.repo, module), 'export const value = 2;\n');
    const fault = join(f.signalsOutsideRepo, 'fault.json');
    await writeFile(
      fault,
      JSON.stringify({ module, test: [bTest], faults: [{ from: '= 2', to: '= 3' }] }),
    );
    const args = start('--fault', fault);
    const result = parsed(
      expectFailure(await edit(args, "test('new',()=>expect(value).toBe(2));\n")).stdout,
    );
    expect(result).toMatchObject({
      complete: false,
      confirmed: true,
      missing: { ids: ['fault:1'], paths: [bTest] },
    });
    expect(result.reason).toContain('HEAD のテスト全体と現実装を比較できません');
    expect(await readFile(path, 'utf8')).toBe(before);
  });
});

function expectNovel(result: Record<string, unknown>, mixed: boolean, faultGain: boolean) {
  expect(result).toMatchObject({
    complete: true,
    delta: { gainedFaults: faultGain ? [1] : [] },
  });
  assert(isRecord(result.comparison));
  if (mixed) {
    expect(result.comparison.restored).toContain('fault:1');
  } else {
    expect(result.comparison.novel).toEqual(result.comparison.net);
  }
  assert(isRecord(result.delta) && Array.isArray(result.delta.gained));
  expect(result.delta.gained.length).toBeGreaterThan(0);
  expect(
    result.delta.gained.every(
      (row: unknown) => isRecord(row) && row.original === (mixed ? 'n<5' : 'n>=18'),
    ),
  ).toBe(true);
}

function setIndexFlag(repo: string, path: string, flag: string | undefined) {
  if (flag === undefined) {
    return undefined;
  }
  git(repo, 'update-index', '--' + flag, path);
  const tag = flag === 'skip-worktree' ? 'S' : 'h';
  return () => expect(git(repo, 'ls-files', '-v', '--', path)).toBe(tag + ' ' + path);
}

const headCases = [
  { name: 'assume-unchanged', flag: 'assume-unchanged', expected: 'unknown' },
  { name: 'skip-worktree', flag: 'skip-worktree', expected: 'unknown' },
  { name: '対象外のフラグ', flag: 'skip-worktree', change: 'weak', expected: 'new' },
  { name: 'B のみ', expected: 'restored' },
  { name: 'A にも空行', change: 'blank', expected: 'restored' },
  { name: 'HEAD から弱い', change: 'weak', expected: 'new' },
  { name: 'A を削除', change: 'deleted', expected: 'restored' },
  { name: 'A を追跡対象から外す', change: 'uncached', expected: 'restored' },
  { name: '等価な実装変更', change: 'equivalent', expected: 'restored' },
  { name: '未追跡の登録先と復活', fault: true, expected: 'restored' },
  { name: '未追跡の登録先と新規', fault: true, change: 'weak', expected: 'new' },
  { name: '復活と新規の混在', fault: true, addSmall: true, expected: 'mixed' },
  {
    name: '編集対象外の旧テストが失敗',
    fault: true,
    addSmall: true,
    change: 'spec',
    expected: 'unknown',
  },
];

test.each(headCases)(
  'local tests は HEAD 全体で別ファイルの復活と新規を区別する（$name）',
  async ({ change, expected, flag, fault = false, addSmall = false }) => {
    const module = 'src/adult.ts';
    const a = 'test/a.test.ts';
    const c = 'test/c.test.ts';
    const prefix = header + "import {adult,small} from '../src/adult.ts';\n";
    const boundary =
      "test('boundary',()=>{expect(adult(18)).toBe(true);expect(adult(17)).toBe(false)});\n";
    const weak = prefix + boundary.replace('(18)', '(24)').replace('(17)', '(12)');
    const before =
      prefix + "test('base',()=>{expect(adult(30)).toBe(true);expect(small(1)).toBe(true)});\n";
    const source = 'export const adult=(n:number)=>n>=18;\nexport const small=(n:number)=>n<5;\n';
    const strong = prefix + boundary;
    const flagged = change === 'weak' ? 'src/input.ts' : a;
    const headA = change === 'weak' ? weak : strong;
    const headSource = change === 'equivalent' ? source.replace('n>=18', '!(n<18)') : source;
    const broken = change === 'spec';
    const upper = broken ? 4 : 5;
    const extra = addSmall ? `test('small',()=>expect(small(${upper})).toBe(false));\n` : '';
    const edits = [{ path: bTest, before, after: before + boundary + extra }];
    if (change === 'blank') {
      edits.push({ path: a, before: weak, after: weak + '\n' });
    }
    const registered = prefix + "test('extra',()=>expect(adult(30)).toBe(true));\n";
    await installedFixtureWithModules(
      {
        ...files,
        '.gitignore': 'node_modules\n',
        [module]: headSource,
        [a]: broken ? headA + "test('old',()=>expect(small(4)).toBe(true));\n" : headA,
        [bTest]: before,
      },
      async (f) => {
        if (change === 'deleted') {
          await unlink(join(f.repo, a));
        } else {
          await writeFile(join(f.repo, a), weak);
        }
        if (change === 'uncached') {
          git(f.repo, 'rm', '--cached', '-f', a);
        }
        await writeFile(join(f.repo, module), broken ? source.replace('n<5', 'n<4') : source);
        const verifyFlag = setIndexFlag(f.repo, flagged, flag);
        const args = ['local', 'tests', '--module', module];
        if (fault) {
          await writeFile(join(f.repo, c), registered);
          const path = join(f.signalsOutsideRepo, 'fault.json');
          await writeFile(
            path,
            JSON.stringify({ module, test: [a, bTest, c], faults: [{ from: '18', to: '19' }] }),
          );
          args.push('--fault', path);
        }
        const start = parsed(expectSuccess(improve(f, args, {})).stdout);
        assert(typeof start.session === 'string');
        const items = join(f.signalsOutsideRepo, 'edit.json');
        await writeFile(items, JSON.stringify(edits));
        const outcome = improve(
          f,
          ['local', 'tests', '--session', start.session, '--items', items],
          {},
        );
        verifyFlag?.();
        if (fault) {
          expect(await readFile(join(f.repo, c), 'utf8')).toBe(registered);
        }
        if (change === 'deleted') {
          expect(existsSync(join(f.repo, a))).toBe(false);
        } else {
          expect(await readFile(join(f.repo, a), 'utf8')).toBe(weak);
        }
        if (expected === 'new' || expected === 'mixed') {
          expectNovel(
            parsed(expectSuccess(outcome).stdout),
            expected === 'mixed',
            expected === 'new' && fault,
          );
          return;
        }
        const held = parsed(expectFailure(outcome).stdout);
        expect(held).toMatchObject({ complete: false, confirmed: true });
        expect(await readFile(join(f.repo, bTest), 'utf8')).toBe(before);
        if (expected === 'unknown') {
          expect(held.reason).toContain('HEAD のテスト全体と現実装を比較できません');
          if (flag !== undefined) {
            expect(held.reason).toContain(a);
            expect(held.reason).toContain(flag);
          }
          expect(held.missing).toMatchObject({ modules: [module], paths: [bTest] });
          return;
        }
        assert(isRecord(held.comparison));
        expect(held.comparison.restored).toEqual(held.comparison.incremental);
        expect(held.comparison.novel).toEqual([]);
        expect(held.reason).toContain('最終差分に検出の根拠がありません');
      },
    );
  },
);

test('local tests は HEAD 対照から漏れるリンクを保留し、今回の変更だけ戻す', async () => {
  await configuredFixture(async (f) => {
    const { start, edit, path } = await localFixture(f);
    const a = join(f.repo, 'test/a.test.ts');
    await writeFile(join(f.repo, 'test/weak.ts'), files['test/a.test.ts']);
    await unlink(a);
    await symlink('weak.ts', a);
    const before = files[bTest] + '// preexisting\n';
    await writeFile(path, before);
    const args = start();
    const held = parsed(expectFailure(await edit(args, '// gain new\n')).stdout);
    expect(held).toMatchObject({ complete: false, confirmed: true });
    expect(held.reason).toContain('HEAD 対照で扱えないテストの変更です');
    expect(await readlink(a)).toBe('weak.ts');
    expect(await readFile(path, 'utf8')).toBe(before);
  });
});

test('local tests は HEAD 全体を未検査の旧 session の根拠を引き継がない', async () => {
  await configuredFixture(async (f) => {
    const { start, edit, path } = await localFixture(f);
    const args = start();
    expectSuccess(await edit(args, '// gain new\n'));
    const file = join(f.repo, '.git/rein/local-' + args.at(-1) + '.jsonl.state');
    const stored = parsed(await readFile(file, 'utf8'));
    delete stored.headSuite;
    await writeFile(file, JSON.stringify(stored));
    const held = parsed(expectFailure(await edit(args, '// gain next\n')).stdout);
    expect(held.reason).toContain('旧形式のsession');
    expect(await readFile(path, 'utf8')).toBe(files[bTest] + '// gain new\n');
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
      expect(parsed(expectSuccess(apply()).stdout).applied).toBe(true);
      expect(await readFile(target, 'utf8')).toBe(after);
    },
  );
});

test('speedは選定外の期待値の見逃しを以前からの見逃しと区別し、作業中の版を戻す', async () => {
  await installedFixtureWithModules(files, async (f) => {
    const path = 'test/a.test.ts';
    const module = 'src/input.ts';
    const target = join(f.repo, path);
    const plan = join(f.signalsOutsideRepo, 'speed.json');
    await writeFile(join(f.repo, module), 'export function value(n:number){return n + 1;}\n');
    const after =
      header +
      "import { value } from '../src/input.ts'; test('a', () => expect(value(0)).toBe(1));\n";
    const before = after + 'Bun.sleepSync(200);\n';
    await writeFile(target, before);
    const execute = async (text: string) => {
      await writeFile(
        plan,
        JSON.stringify({
          path,
          before,
          after: text,
          modules: [module],
          probes: [],
          faults: [],
          heldOut: [
            { module, from: 'n + 1', to: 'n + 2' },
            { module, from: 'n + 1', to: '1' },
          ],
        }),
      );
      return improve(f, ['speed', plan], {});
    };
    const lost = expectFailure(await execute(after.replace('toBe(1)', 'toBeGreaterThan(0)')));
    expect(parsed(lost.stdout).summary, lost.stderr).toMatchObject({
      faults: [
        { group: 'heldOut', status: 'lost' },
        { group: 'heldOut', status: 'previously-missed' },
      ],
    });

    expect(await readFile(target, 'utf8')).toBe(before);
    const kept = expectSuccess(await execute(after));
    expect(kept.stdout).toContain('detected-again');
    expect(await readFile(target, 'utf8')).toBe(after);
  });
}, 120000);

test('speedは全6組で短縮できない編集を戻し、検査中の別の編集は上書きしない', async () => {
  await installedFixtureWithModules(files, async (f) => {
    const path = 'test/a.test.ts';
    const module = 'src/input.ts';
    const target = join(f.repo, path);
    const plan = join(f.signalsOutsideRepo, 'speed.json');
    await writeFile(join(f.repo, module), 'export function value(n:number){return n + 1;}\n');
    const before =
      header +
      "import { value } from '../src/input.ts'; test('a', () => expect(value(0)).toBe(1));\n";
    await writeFile(target, before);
    await writeFile(
      plan,
      JSON.stringify({
        path,
        before,
        after: before + 'Bun.sleepSync(100);',
        modules: [module],
        probes: [],
        faults: [],
        heldOut: [],
      }),
    );
    const execute = () => expectFailure(improve(f, ['speed', plan], {}));
    const slow = execute();
    expect(slow.stdout, slow.stderr).toContain('短縮が不明確');
    const { events } = parsed(slow.stdout);
    assert(Array.isArray(events));
    const record: unknown = events.find((e: unknown) => isRecord(e) && Array.isArray(e.samples));
    assert(isRecord(record));
    expect(record.samples).toHaveLength(12);
    expect(await readFile(target, 'utf8')).toBe(before);
    await setScript(f, 'check:affected', 'bun conflict.ts');
    await writeFile(
      join(f.repo, 'conflict.ts'),
      "await Bun.write('test/a.test.ts','// human');process.exit(1)",
    );
    const conflict = execute();
    expect(conflict.stdout, conflict.stderr).toContain('復元できない');
    expect(await readFile(target, 'utf8')).toBe('// human');
  });
}, 120000);

test('speedは未計測と準備失敗を採用せず、依存先が変わった故障を見逃しに数えない', async () => {
  await installedFixtureWithModules(files, async (f) => {
    const path = 'test/a.test.ts';
    const module = 'src/input.ts';
    const target = join(f.repo, path);
    const plan = join(f.signalsOutsideRepo, 'speed.json');
    const before = files[path];
    const execute = () => expectFailure(improve(f, ['speed', plan], {}));
    await writeFile(
      plan,
      JSON.stringify({
        path,
        before,
        after: before + '\n',
        modules: [module],
        probes: [],
        faults: [],
        heldOut: [{ module, from: '= 1', to: '= 0' }],
      }),
    );
    const empty = execute();
    expect(empty.stdout, empty.stderr).toContain('変異が未計測');
    expect(await readFile(target, 'utf8')).toBe(before);
    await writeFile(
      join(f.repo, module),
      'function add(n:number){return n + 1;} export const value = 1 * add(0);',
    );
    await setScript(f, 'check:affected', 'bun change.ts');
    await writeFile(join(f.repo, 'change.ts'), "await Bun.write('dependency.txt','changed')");
    const changed = execute();
    expect(parsed(changed.stdout).summary, changed.stderr).toMatchObject({
      faults: [{ group: 'heldOut', status: 'incomparable' }],
    });
    expect(await readFile(target, 'utf8')).toBe(before);
    const configFile = join(f.repo, '.rein.json');
    await writeFile(
      configFile,
      JSON.stringify({
        ...parsed(await readFile(configFile, 'utf8')),
        prepare: ['bun', '-e', 'process.exit(2)'],
      }),
    );
    const failed = execute();
    expect(parsed(failed.stdout)).toMatchObject({ complete: false, original: true, events: [] });
    expect(await readFile(target, 'utf8')).toBe(before);
  });
}, 120000);

async function speedCase(
  f: Fixture,
  before: string,
  after: string,
  options: Record<string, unknown> = {},
) {
  const path = 'test/a.test.ts';
  const target = join(f.repo, path);
  const plan = join(f.signalsOutsideRepo, 'speed.json');
  await writeFile(target, before);
  await writeFile(
    plan,
    JSON.stringify({
      path,
      before,
      after,
      modules: ['src/input.ts'],
      faults: [],
      heldOut: [],
      probes: [],
      ...options,
    }),
  );
  const result = improve(f, ['speed', plan], {});
  return { result, contents: await readFile(target, 'utf8') };
}

for (const strict of [true, false]) {
  test(
    'speedの比較元を型検査後の鍵に揃える strict=' + strict,
    async () => {
      await installedFixtureWithModules(files, async (f) => {
        await writeFile(
          join(f.repo, 'tsconfig.json'),
          JSON.stringify({ compilerOptions: { strict }, include: ['src/input.ts'] }),
        );
        await writeFile(
          join(f.repo, 'src/input.ts'),
          'export function value(n:string | null){if(n !== null) return n.length + 1; return 0;}',
        );
        const after =
          header +
          "import {value} from '../src/input.ts';test('a',()=>{expect(value('ab')).toBe(3);expect(value(null)).toBe(0);});\n";
        const { result, contents } = await speedCase(f, after + 'Bun.sleepSync(300);', after);
        const report = parsed(expectSuccess(result).stdout);
        expect(report.summary).toMatchObject({
          mutations: [{ retained: strict ? 2 : 5, lost: 0, incomparable: 0 }],
        });
        expect(contents).toBe(after);
      });
    },
    120000,
  );
}

for (const scenario of [
  '標準変異だけ見逃し',
  '故障定義なしで依存先変更',
  '未到達の本体を追加',
  '通常監査だけ失敗',
  '子プロセスの出力検査を削除',
]) {
  test(
    'speedは作業中の版を保つ（' + scenario + '）',
    async () => {
      await installedFixtureWithModules(files, async (f) => {
        const module = 'src/input.ts';
        const child = 'scripts/child.ts';
        await writeFile(
          join(f.repo, module),
          "export function value(n:number){return n + 1;} export const marker='ok';",
        );
        const original =
          header +
          "import {value,marker} from '../src/input.ts';test('a',()=>{expect(value(0)).toBe(1);expect(marker).toBe('ok');});\n";
        let normal = original;
        let after = original;
        const options: Record<string, unknown> = {};
        if (scenario === '標準変異だけ見逃し') {
          after = original.replace('expect(value(0)).toBe(1);', 'value(0);');
          options.heldOut = [{ module, from: "marker='ok'", to: "marker='bad'" }];
        }
        if (scenario === '故障定義なしで依存先変更') {
          await setScript(f, 'check:affected', 'bun change.ts');
          await writeFile(join(f.repo, 'change.ts'), "await Bun.write('dependency.txt','changed')");
        }
        if (scenario === '未到達の本体を追加') {
          await writeFile(
            join(f.repo, 'src/unused.ts'),
            'export function unused(n:number){return n - 1;}',
          );
          options.modules = [module, 'src/unused.ts'];
        }
        if (scenario === '通常監査だけ失敗') {
          await setScript(f, 'check:affected', 'bun audit.ts');
          await writeFile(join(f.repo, 'audit.ts'), 'process.exit(7)');
        }
        if (scenario === '子プロセスの出力検査を削除') {
          await writeFile(join(f.repo, child), 'console.log(JSON.stringify({x:1}))');
          normal +=
            "test('child',()=>{const r=Bun.spawnSync([process.execPath,'scripts/child.ts']);expect(JSON.parse(r.stdout.toString()).x).toBe(1);});\n";
          after = normal.replace(
            'expect(JSON.parse(r.stdout.toString()).x).toBe(1)',
            'expect(r.exitCode).toBe(0)',
          );
          options.probes = [[child]];
        }
        const before = normal + 'Bun.sleepSync(250);';
        const { result, contents } = await speedCase(f, before, after, options);
        const report = parsed(expectFailure(result).stdout);
        expect(contents).toBe(before);
        if (scenario === '標準変異だけ見逃し') {
          expect(report.summary).toMatchObject({
            mutations: [{ incomparable: 0 }],
            faults: [{ status: 'detected-again' }],
          });
          expect(report.reason).toContain('src/input.ts lost');
        } else if (scenario === '故障定義なしで依存先変更') {
          expect(report.reason).toContain('比較条件が変わりました');
        } else if (scenario === '未到達の本体を追加') {
          expect(report.reason).toContain('検出済みの故障がない本体');
        } else if (scenario === '通常監査だけ失敗') {
          expect(report.reason).toBe('通常検査が失敗しました');
        } else {
          expect(report.events).toContainEqual(
            expect.objectContaining({ label: 'after probe0', status: 'incomparable' }),
          );
        }
      });
    },
    120000,
  );
}

for (const change of ['鍵の差し替え', '判定不能']) {
  test(
    'speedは比較件数が同じでも' + change + 'なら復元する',
    async () => {
      await installedFixtureWithModules(files, async (f) => {
        await writeFile(
          join(f.repo, 'src/input.ts'),
          'export function value(n:number){return n + 1;}',
        );
        const runtime = join(import.meta.dir, '../src/runtime.ts');
        await writeFile(
          join(f.repo, 'scan.ts'),
          `
 const result=Bun.spawnSync([process.execPath,${JSON.stringify(runtime)},'mutation',...process.argv.slice(2)]);
 const report=JSON.parse(result.stdout.toString());
 if(report.comparison){
   ${change === '鍵の差し替え' ? "report.killed[0].key='different';" : "report.comparison.retained--;report.comparison.uncertain.push({...report.killed.pop(),status:'Timeout'});"}
 }
 console.log(JSON.stringify(report));
 process.exit(result.exitCode);
 `,
        );
        await setScript(f, 'mutation', 'bun scan.ts');
        const after =
          header +
          "import {value} from '../src/input.ts';test('a',()=>expect(value(0)).toBe(1));\n";
        const before = after + 'Bun.sleepSync(250);';
        const { result, contents } = await speedCase(f, before, after);
        const report = parsed(expectFailure(result).stdout);
        expect(report.reason).toContain(
          change === '鍵の差し替え'
            ? '型検査後の変異の鍵が一致しません'
            : 'src/input.ts incomparable',
        );
        expect(contents).toBe(before);
      });
    },
    120000,
  );
}
