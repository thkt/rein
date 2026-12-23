import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { isRecord } from './support/json.ts';
import { files, header, installedFixtureWithModules } from './support/rein-batch.ts';
import { git } from './support/runner-affected.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';
import {
  createConfiguredFixture,
  improve,
  parsed,
  setScript,
  bTest,
  localFixture,
} from './support/improve-cli.ts';

useDefaultTimeout();

const configuredFixture = createConfiguredFixture();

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
      [module]: 'export const adult=(n:number)=>n>=18;\nexport const big=(n:number)=>n===99;\n',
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
