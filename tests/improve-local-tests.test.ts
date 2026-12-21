import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { readFile, unlink, writeFile, stat, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { files, header, installedFixtureWithModules } from './support/rein-batch.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';
import {
  createConfiguredFixture,
  improve,
  parsed,
  bTest,
  localFixture,
} from './support/improve-cli.ts';

useDefaultTimeout();

const configuredFixture = createConfiguredFixture();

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
