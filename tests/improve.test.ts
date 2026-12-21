import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { fingerprint, preservedVersion } from '../src/verification-versions.ts';
import { existsSync } from 'node:fs';
import {
  appendFile,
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
  bodyHeadings,
  diagnosticExamples,
  fakeCommand,
  fakeGh,
  passingTest,
} from './support/improve.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { isRecord, isStringArray } from './support/json.ts';
import {
  config,
  files,
  header,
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

test('廃止した改善手順は未完了の記録を変更せず、起動・投稿せずに旧版を案内する', async () => {
  await configuredFixture(async (f) => {
    const gh = await fakeGh(f);
    const marker = join(f.signalsOutsideRepo, 'started');
    const agent = ['--', 'bun', '-e', 'Bun.write(' + JSON.stringify(marker) + ', "started")'];
    const dir = join(f.repo, '.git/rein');
    await mkdir(dir, { recursive: true });
    const names = [
      'pending-pr.json',
      'improve-result.json',
      'improve-tests.jsonl',
      'improve-lint.jsonl',
    ];
    const head = git(f.repo, 'rev-parse', 'HEAD');
    for (const pending of [false, true]) {
      if (pending) {
        for (const name of names) {
          await writeFile(join(dir, name), '{"kind":"tests","exit":0}\n');
        }
      }
      for (const args of [
        ['run', 'tests', '--module', 'src/*.ts', ...agent],
        ['run', 'lint', ...agent],
        ['--module', 'src/*.ts', 'run', 'tests', ...agent],
        ['--exit', '0', 'finish', 'tests'],
        ['--title', 'title', 'pr', 'tests', '--body-file', 'body'],
        ['--path', 'rules.yml', '--title=title', '--body-file', 'body', 'pr', 'lint'],
        ['--items', 'items', 'review', 'history'],
        ['start', 'tests'],
        ['start', 'lint'],
        ['findings'],
        ['review', 'history', '--items', 'items'],
        ['finish', 'tests', '--exit', '0'],
        ['finish', 'lint', '--exit', '0', '--body-file', 'report'],
        ...['tests', 'lint'].map((kind) => ['pr', kind, '--title', 'title', '--body-file', 'body']),
      ]) {
        const result = expectFailure(improve(f, args, gh.env));
        expect(result.stderr, args.join(' ')).toContain('旧版で完了');
        expect(result.stderr).toContain('旧版からの移行');
        expect(result.stdout).toBe('');
      }
      expectSuccess(improve(f, ['local', 'lint'], gh.env));
      expectSuccess(improve(f, ['body', 'tests'], gh.env));
      for (const name of names) {
        const path = join(dir, name);
        expect(existsSync(path)).toBe(pending);
        if (pending) {
          expect(await readFile(path, 'utf8')).toBe('{"kind":"tests","exit":0}\n');
        }
      }
    }
    expect(existsSync(marker)).toBe(false);
    expect(await gh.calls()).toEqual([]);
    expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(f.repo, 'status', '--porcelain')).toBe('');
  });
});

test('引数不足や残った公開オプションで単独検証を開始しない', async () => {
  await configuredFixture(async (f) => {
    const gh = await fakeGh(f);
    for (const args of [
      [],
      ['start'],
      ['start', 'both'],
      ['body'],
      ['body', 'both'],
      ['body', 'tests', '--title', 't'],
      ['ast-grep-init', 'lint'],
      ['ast-grep-init', '--title', 't'],
      ['local', 'tests', '--exit', '0'],
      ['local', 'lint', '--', 'agent'],
      ['close', 'tests'],
    ]) {
      const result = expectFailure(improve(f, args, gh.env));
      expect(result.stdout).toBe('');
      expect(result.stderr).not.toContain('improve run');
    }
    expect(await gh.calls()).toEqual([]);
    expect(git(f.repo, 'status', '--porcelain')).toBe('');
  });
});

function startSession(f: Fixture) {
  const { session } = parsed(expectSuccess(improve(f, ['local', 'tests'], {})).stdout);
  assert(typeof session === 'string');
  return ['--session', session];
}

test('末尾に空白があるGit管理ディレクトリにlocal testsのsessionを保存する', async () => {
  await configuredFixture(async (f) => {
    const dir = join(f.signalsOutsideRepo, 'admin ');
    git(f.repo, 'init', '--separate-git-dir', dir);
    const [, session] = startSession(f);
    const file = 'local-' + session + '.jsonl';
    expect(await readFile(join(dir, 'rein', file), 'utf8')).toBe('');
    expect(existsSync(join(f.signalsOutsideRepo, 'admin', 'rein', file))).toBe(false);
  });
});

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

test('オプション値や -- 以降の旧コマンド名を廃止した手順と誤認しない', async () => {
  await configuredFixture(async (f) => {
    await setScript(f, 'check:feedback', 'echo ok');
    await writeFile(join(f.repo, 'run'), '[]');
    await writeFile(join(f.repo, 'history'), JSON.stringify({ pullRequests: [], reverts: [] }));
    const count = expectSuccess(improve(f, ['--items', 'run', 'count', 'history', '--local'], {}));
    expect(parsed(count.stdout)).toEqual({ rules: [], candidates: [] });
    const plan = join(f.signalsOutsideRepo, 'edits.json');
    await writeFile(plan, JSON.stringify([{ path: '.oxlintrc.json', before: null, after: '{}' }]));
    const PATH = await fakeCommand(
      f,
      'review',
      "process.exit(process.argv[2] === 'finish' ? 0 : 1)",
    );
    const result = expectSuccess(
      improve(f, ['--items', plan, 'apply', 'lint', '--', 'review', 'finish'], { PATH }),
    );
    expect(parsed(result.stdout)).toEqual({ applied: true });
  });
});

const managers = [
  ['bun', ['add', '--dev', '--exact', '--trust']],
  ['npm', ['install', '--save-dev', '--save-exact']],
  ['pnpm', ['add', '--save-dev', '--save-exact', '--allow-build=@ast-grep/cli']],
] as const;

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
    const gh = await fakeGh(f);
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

test('improve bodyは4種類の雛形を指定順の見出しで出し、ghに接続しない', async () => {
  await configuredFixture(async (f) => {
    const gh = await fakeGh(f);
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
    expect(expectSuccess(count()).stdout).toBe(first.stdout);
    await writeFile(items, '[]');
    expect(parsed(expectSuccess(count()).stdout)).toEqual({ rules: [], candidates: [] });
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
    let session = startSession(f);
    const args = () => ['verify', 'src/input.ts', '--key', 'a b', ...session];
    const ok = expectSuccess(improve(f, args(), { VERDICT: 'killed' }));
    expect(parsed(ok.stdout)).toEqual({ path: 'src/input.ts', key: 'a b', verdict: 'killed' });
    const body = () => expectSuccess(improve(f, ['body', 'tests', ...session], {})).stdout;
    expect(body()).toContain(
      '## 埋めていない壊し方\n\n- src/input.ts a b: killed（既存テストで検出済み）',
    );
    expect(body().split('## 記録')[0]).not.toContain('a b');
    session = startSession(f);
    expect(body()).not.toContain('a b');
    expectFailure(improve(f, args(), { VERDICT: 'killed', UNOBSERVED: '1' }));
    expect(body()).toContain('## 埋めていない壊し方\n\n- src/input.ts a b: killed（観測不能）');
    for (const verdict of ['survived', 'uncovered', 'timedOut', 'error']) {
      expect(parsed(expectFailure(improve(f, args(), { VERDICT: verdict })).stdout).verdict).toBe(
        verdict,
      );
    }
    expectFailure(improve(f, args(), { WRONG: 'other', VERDICT: 'killed' }));
    expectFailure(improve(f, ['verify', 'src/input.ts'], {}));
  });
});

test('旧形式のダイジェストだけでは現在の編集を検出根拠にしない', async () => {
  await configuredFixture(async (f) => {
    const session = startSession(f);
    const path = 'test/a.test.ts';
    const contents = files[path] + passingTest;
    await writeFile(join(f.repo, path), contents);
    const digest = new Bun.CryptoHasher('sha256').update(contents).digest('hex');
    const entry = {
      module: 'src/input.ts',
      verdict: 'killed',
      detected: true,
      edited: true,
      paths: [path],
    };
    const entries = [
      { ...entry, key: 'legacy', digests: [digest] },
      { ...entry, key: 'digest', snapshot: { [path]: digest } },
    ];
    const log = join(f.repo, '.git/rein/local-' + session[1] + '.jsonl');
    const saved = entries.map((row) => JSON.stringify(row)).join('\n') + '\n';
    await writeFile(log, saved);
    const body = expectSuccess(improve(f, ['body', 'tests', ...session], {})).stdout;
    expect(body.split('## 記録')[0]).not.toContain('src/input.ts');
    expect(await readFile(log, 'utf8')).toBe(saved);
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
  const session = startSession(f);
  const verify = (key: string, verdict: 'survived' | 'killed' | 'timedOut', ...args: string[]) => {
    const result = improve(
      f,
      [
        'verify',
        'src/input.ts',
        '--key',
        key,
        ...(args.includes('--session') ? [] : session),
        ...args,
      ],
      verdict === 'timedOut' ? { TIMEOUT: '1' } : {},
    );
    const checked = verdict === 'killed' ? expectSuccess(result) : expectFailure(result);
    expect(parsed(checked.stdout).verdict).toBe(verdict);
  };
  const edit = async (key: string, path: string, detects = [key], prepend?: string) => {
    const before = await readFile(join(f.repo, path), 'utf8');
    const after =
      prepend ??
      before +
        detects.map((name) => `test('detects ${name}', () => expect(1).toBe(1));\n`).join('');
    await writeFile(join(f.repo, path), after);
    const snapshot: Record<string, string> = {};
    for (const file of [aTest, bTest] as const) {
      const contents = await readFile(join(f.repo, file));
      if (contents.toString() !== files[file]) {
        snapshot[file] = fingerprint(contents);
      }
    }
    const entry = {
      module: 'src/input.ts',
      key,
      verdict: 'killed',
      detected: true,
      edited: true,
      paths: [path],
      snapshot,
      preserved: { [path]: preservedVersion(before, after) },
    };
    await appendFile(
      join(f.repo, '.git/rein/local-' + session[1] + '.jsonl'),
      JSON.stringify(entry) + '\n',
    );
  };
  const report = () => {
    const body = expectSuccess(improve(f, ['body', 'tests', ...session], {})).stdout;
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
      await edit('w', aTest, [], after);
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
    const session = startSession(f);
    const plan = join(f.signalsOutsideRepo, 'changes.json');
    const verify = (key: string, verdict = 'killed', ...options: string[]) =>
      improve(f, ['verify', 'src/input.ts', '--key', key, ...session, ...options], {
        VERDICT: verdict,
      });
    expectFailure(verify('sibling', 'uncovered'));
    expectSuccess(verify('existing'));
    await writeFile(
      plan,
      JSON.stringify([{ path: 'test/new.test.ts', before: null, after: passingTest }]),
    );
    expectFailure(verify('new', 'survived'));
    expectSuccess(verify('new', 'killed', '--items', plan));
    expectSuccess(verify('existing'));
    expectSuccess(verify('sibling'));
    expectSuccess(verify('unknown'));
    const body = expectSuccess(improve(f, ['body', 'tests', ...session], {})).stdout;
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
if (!process.env.BASELINE && (!existsSync('test/new.test.ts') || readFileSync('test/a.test.ts','utf8') !== ${JSON.stringify(next)})) process.exit(1);
console.log(JSON.stringify({key:'k',verdict:process.env.VERDICT,path:'src/input.ts',line:7,rule:'boundary',original:'>=',replacement:'>'}));
`,
    );
    await setScript(f, 'mutation', 'bun judge.ts');
    await writeFile(join(f.repo, path), original);
    commitFixture(f.repo, 'judge');
    const session = startSession(f);
    const args = ['verify', 'src/input.ts', '--key', 'k', ...session, '--items', plan];
    await writeFile(
      plan,
      JSON.stringify([
        { path, before: original, after: next },
        { path: added, before: null, after: passingTest },
      ]),
    );
    const missed = expectFailure(
      improve(f, args.slice(0, 6), { BASELINE: '1', VERDICT: 'survived' }),
    );
    expectFailure(improve(f, args, { VERDICT: 'survived' }));
    expectFailure(improve(f, args.slice(0, 6), { BASELINE: '1', VERDICT: 'survived' }));
    expect(parsed(missed.stdout).verdict).toBe('survived');
    expect(await readFile(join(f.repo, path), 'utf8')).toBe(original);
    expect(existsSync(join(f.repo, added))).toBe(false);
    expectSuccess(improve(f, args, { VERDICT: 'killed' }));
    const body = expectSuccess(improve(f, ['body', 'tests', ...session], {})).stdout;
    expect(body).toContain(
      '## 埋めた壊し方\n\n- src/input.ts k: survived → survived → survived → killed',
    );
    expect(body).toContain('src/input.ts:7 boundary ">=" → ">"');
    expect(body).toContain('test/a.test.ts、test/new.test.ts');
    expectSuccess(improve(f, args.slice(0, 6), { VERDICT: 'killed' }));
    const rechecked = expectSuccess(improve(f, ['body', 'tests', ...session], {})).stdout;
    expect(rechecked).toContain(
      '## 埋めた壊し方\n\n- src/input.ts k: survived → survived → survived → killed → killed',
    );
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
    const replaced = expectSuccess(improve(f, ['body', 'tests', ...session], {})).stdout;
    expect(replaced).toContain(
      '## 埋めていない壊し方\n\n- src/input.ts k: survived → survived → survived → killed → killed',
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
    const gh = await fakeGh(f);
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

test('localの検証は他のsessionの報告から分離し、取り消したテストを根拠にしない', async () => {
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
