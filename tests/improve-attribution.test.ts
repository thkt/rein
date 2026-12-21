import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { files, header } from './support/rein-batch.ts';
import { git } from './support/runner-affected.ts';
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
