import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import { readFile, unlink, writeFile, symlink, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { isRecord } from './support/json.ts';
import { config, files, header, installedFixtureWithModules } from './support/rein-batch.ts';
import { sha256 } from '../src/values.ts';
import {
  changedTests,
  testSnapshot,
  workingPaths,
  workingSnapshot,
} from '../src/local-controls.ts';
import { commitFixture, git } from './support/runner-affected.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';
import {
  createConfiguredFixture,
  improve,
  parsed,
  aTest,
  bTest,
  localFixture,
} from './support/improve-cli.ts';

useDefaultTimeout();

const configuredFixture = createConfiguredFixture();

test('改名元と種別変更は作業差分に残し、追加・変更・未追跡だけをテストの根拠にする', async () => {
  await configuredFixture(async ({ repo }) => {
    const link = 'test/link.test.ts';
    const renamed = 'test/new\nname.test.ts';
    const untracked = 'test/untracked.test.ts';
    await symlink('a.test.ts', join(repo, link));
    commitFixture(repo, 'link');
    git(repo, 'mv', 'test/a.test.ts', renamed);
    await unlink(join(repo, link));
    for (const path of [link, bTest, untracked]) {
      await writeFile(join(repo, path), 'changed');
    }
    const paths = workingPaths(repo);
    expect(paths.all).toEqual(['test/a.test.ts', bTest, link, renamed, untracked]);
    expect(workingSnapshot(repo).tests).toEqual(testSnapshot(repo));
    expect([...changedTests(repo, paths).keys()].toSorted()).toEqual([bTest, renamed, untracked]);
  });
});

test('作業差分とテストの同時収集は削除・リンク・通常ファイルを区別し、編集後に読み直す', async () => {
  await configuredFixture(async ({ repo }) => {
    const input = 'input.txt';
    const link = 'test/link.test.ts';
    const file = join(repo, input);
    await unlink(join(repo, aTest));
    await symlink('b.test.ts', join(repo, link));
    await writeFile(file, 'data');
    await writeFile(join(repo, bTest), 'first');
    await writeFile(join(repo, 'test/0.test.ts'), 'untracked');
    const working = sha256(
      JSON.stringify([
        [input, statSync(file).mode, sha256('data')],
        [aTest, null],
        [link, 'b.test.ts'],
      ]),
    );
    const first = workingSnapshot(repo);
    expect(first).toEqual({ working, tests: testSnapshot(repo) });
    expect(Object.keys(first.tests)).toEqual([bTest, 'test/0.test.ts']);
    await writeFile(join(repo, bTest), 'second');
    const next = workingSnapshot(repo);
    expect(next).toEqual({ working, tests: testSnapshot(repo) });
    expect(next.tests).not.toEqual(first.tests);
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

test.each([
  { flag: 'assume-unchanged', target: aTest, tag: 'h' },
  { flag: 'skip-worktree', target: aTest, tag: 'S' },
  { flag: 'skip-worktree', target: 'scripts/collect.ts', tag: 'S' },
])('local tests は HEAD 比較で $target の $flag を区別する', async ({ flag, target, tag }) => {
  await configuredFixture(async (f) => {
    const { start, edit, path } = await localFixture(f);
    const a = join(f.repo, aTest);
    const gain = '// gain new\n';
    if (target === aTest) {
      await writeFile(a, files[aTest] + gain);
      commitFixture(f.repo, 'detect new in HEAD');
      await writeFile(a, files[aTest]);
    }
    git(f.repo, 'update-index', '--' + flag, target);
    const outcome = await edit(start(), gain);
    expect(git(f.repo, 'ls-files', '-v', '--', target)).toBe(tag + ' ' + target);
    expect(await readFile(a, 'utf8')).toBe(files[aTest]);
    if (target !== aTest) {
      const result = parsed(expectSuccess(outcome).stdout);
      expect(result).toMatchObject({
        complete: true,
        delta: { gained: [{ key: 'new' }], gainedFaults: [] },
      });
      assert(isRecord(result.comparison));
      expect(result.comparison.novel).toEqual(result.comparison.net);
      expect(await readFile(path, 'utf8')).toBe(files[bTest] + gain);
      return;
    }
    const held = parsed(expectFailure(outcome).stdout);
    expect(held).toMatchObject({
      complete: false,
      confirmed: true,
      missing: { modules: ['src/input.ts'], paths: [bTest] },
    });
    expect(held.reason).toContain('HEAD のテスト全体と現実装を比較できません');
    expect(held.reason).toContain(aTest);
    expect(held.reason).toContain(flag);
    expect(await readFile(path, 'utf8')).toBe(files[bTest]);
  });
});

const headCases = [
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
  async ({ change, expected, fault = false, addSmall = false }) => {
    const module = 'src/adult.ts';
    const a = 'test/a.test.ts';
    const c = 'test/c.test.ts';
    const prefix = header + "import {adult,small} from '../src/adult.ts';\n";
    const boundary =
      "test('boundary',()=>{expect(adult(18)).toBe(true);expect(adult(17)).toBe(false)});\n";
    const weak = prefix + boundary.replace('(18)', '(24)').replace('(17)', '(12)');
    const before =
      prefix + "test('base',()=>{expect(adult(30)).toBe(true);expect(small(1)).toBe(true)});\n";
    const small = addSmall ? 'n<5' : 'n===1';
    const source = `export const adult=(n:number)=>n>=18;\nexport const small=(n:number)=>${small};\n`;
    const strong = prefix + boundary;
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
        '.rein/config.json': JSON.stringify({ ...config, collect: undefined }),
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
