import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { config, files, header, installedFixture, run } from './support/rein-batch.ts';
import { git } from './support/runner-affected.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';
import { improve, parsed } from './support/improve-cli.ts';

useDefaultTimeout();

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
      '.rein/config.json': JSON.stringify({
        ...config,
        prepare: [process.execPath, 'scripts/gen.ts'],
      }),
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
