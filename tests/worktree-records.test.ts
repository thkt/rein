import { recordEveryQuality } from './support/quality-records.ts';
import { expectOutputToContain, expectOutputNotToContain } from './support/command-output.ts';
import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { files, fixture, header, installed, installedFixture, run } from './support/rein-batch.ts';
import type { Fixture } from './support/rein-batch.ts';
import { git, internalRecordFile } from './support/runner-affected.ts';
import { expectSuccess } from './support/command-exit.ts';
import { useGeneratedSkill } from './support/rein-skill.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();
useGeneratedSkill();

const worktreeFiles = {
  ...files,
  'src/other.ts': 'export const other = 1;\n',
  'test/a.test.ts': `${header}import { value } from '../src/input.ts';
test('a', () => { console.log('A_RAN'); expect(value).toBeGreaterThan(0); });\n`,
  'test/b.test.ts': `${header}test('b', () => console.log('B_RAN'));\n`,
  'test/c.test.ts': `${header}import { other } from '../src/other.ts';
test('c', () => { console.log('C_RAN'); expect(other).toBeGreaterThan(0); });\n`,
};

function affected(f: Fixture) {
  return run(f, ['run', 'check:affected']);
}

function addWorktree(f: Fixture): Fixture {
  const repo = join(f.repo, '..', 'second');
  git(f.repo, 'worktree', 'add', '-b', 'second', repo);
  return { ...f, repo };
}

function expectOnlyA(result: ReturnType<typeof run>) {
  expect(result.code, result.output).toBe(0);
  expectOutputNotToContain(result, '依存記録がありません', 'quality全件の理由:');
  expect(result.output).toContain('A_RAN');
  expectOutputNotToContain(result, 'B_RAN', 'C_RAN');
  expect(result.output).toContain('quality選択: 1件');
}

test('パスに改行がある別のworktreeからも依存記録を補う', async () => {
  await installedFixture(worktreeFiles, async (f) => {
    const repo = join(f.repo, '..', 'second\nline');
    const second = addWorktree(f);
    await recordEveryQuality(second, 'quality選択: 3件');
    git(f.repo, 'worktree', 'move', second.repo, repo);
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
    expectOnlyA(affected(f));
  });
}, 60000);

test('元のworktreeで記録を作った後、同じcommitから作った2つ目のworktreeの最初の実行は、変更が届くqualityだけを選び、自分の記録に保存して元の記録を消しても再利用する', async () => {
  await installedFixture(worktreeFiles, async (f) => {
    await recordEveryQuality(f, 'quality選択: 3件');
    const original = await readFile(internalRecordFile(f.repo), 'utf8');

    const second = addWorktree(f);
    await writeFile(join(second.repo, 'src/input.ts'), 'export const value = 2;\n');
    expectOnlyA(affected(second));
    expect(existsSync(internalRecordFile(second.repo))).toBe(true);
    expect(await readFile(internalRecordFile(f.repo), 'utf8')).toBe(original);

    await rm(internalRecordFile(f.repo));
    await writeFile(join(second.repo, 'src/input.ts'), 'export const value = 3;\n');
    const result = affected(second);
    expectOnlyA(result);
    expect(result.output).not.toContain('依存記録が古いため');
  });
}, 60000);

test('古い記録を別のworktreeから補うとき、直接読んだGit除外ファイルが違えば失敗を検出する', async () => {
  await installedFixture(
    {
      ...worktreeFiles,
      '.gitignore': 'local.txt\n',
      'test/c.test.ts': `${header}import { readFileSync } from 'node:fs';
test('c', () => { console.log('C_RAN'); expect(readFileSync('local.txt', 'utf8')).toBe('ok'); });\n`,
    },
    async (f) => {
      await writeFile(join(f.repo, 'local.txt'), 'ok');
      await recordEveryQuality(f, 'quality選択: 3件');
      const second = addWorktree(f);
      const local = join(second.repo, 'local.txt');
      await writeFile(local, 'ok');
      const manifest = join(second.repo, 'package.json');
      const original = await readFile(manifest, 'utf8');
      await writeFile(manifest, original + '\n');
      expectSuccess(affected(second));
      await writeFile(manifest, original);
      await writeFile(local, 'bad');
      await writeFile(join(second.repo, 'src/input.ts'), 'export const value = 2;\n');
      const result = affected(second);
      expect(result.code, result.output).toBe(1);
      expect(result.output).toContain('C_RAN');
      expectOutputNotToContain(result, 'B_RAN', 'quality全件の理由:');
    },
  );
}, 60000);

test('手元の実行環境が変わっても、今の環境で確かめた別のworktreeの記録を使い、手元で失敗したテストは再実行する', async () => {
  await installedFixture(
    {
      ...worktreeFiles,
      'test/c.test.ts': `${header}test('c', () => { console.log('C_RAN'); expect(process.env.FAIL_C).not.toBe('1'); });\n`,
    },
    async (f) => {
      await recordEveryQuality(f, 'quality選択: 3件');
      const second = addWorktree(f);
      const manifest = join(second.repo, 'package.json');
      const original = await readFile(manifest, 'utf8');
      await writeFile(manifest, original + '\n');
      const failed = run(second, ['run', 'check:affected'], { REIN_FULL: '1', FAIL_C: '1' });
      expect(failed.code, failed.output).toBe(1);
      expect(failed.output).toContain('C_RAN');
      await writeFile(manifest, original);
      await writeFile(join(second.repo, 'src/input.ts'), 'export const value = 2;\n');
      const result = expectSuccess(affected(second));
      expectOutputToContain(result, 'A_RAN', 'C_RAN', 'quality選択: 2件');
      expectOutputNotToContain(result, 'B_RAN', 'quality全件の理由:');
      expectOnlyA(affected(second));
    },
  );
}, 60000);

test('2つ目のworktreeでほかのworktreeから採った記録が、skipで消えた後は、ほかのworktreeの記録で埋めず、そのテストを選ぶ', async () => {
  await installedFixture(
    {
      ...worktreeFiles,
      'test/c.test.ts': `${header}import { other } from '../src/other.ts';
test.skipIf(process.env.SKIP_C === '1')('c', () => { console.log('C_RAN'); expect(other).toBeGreaterThan(0); });\n`,
    },
    async (f) => {
      await recordEveryQuality(f, 'quality選択: 3件');
      const second = addWorktree(f);
      await writeFile(join(second.repo, 'src/input.ts'), 'export const value = 2;\n');
      expectOnlyA(affected(second));

      await writeFile(join(second.repo, 'src/other.ts'), 'export const other = 2;\n');
      const skipped = run(second, ['run', 'check:affected'], { SKIP_C: '1' });
      expect(skipped.output).not.toContain('C_RAN');
      await writeFile(join(second.repo, 'src/other.ts'), worktreeFiles['src/other.ts']);

      const result = expectSuccess(affected(second));
      expect(result.output).not.toContain('quality全件の理由:');
      expectOutputToContain(result, 'A_RAN', 'C_RAN');
      expect(result.output).not.toContain('B_RAN');
      expect(result.output).toContain('quality選択: 2件');
    },
  );
}, 60000);

test('テストの読んだファイルの中身が2つのworktreeで違い、そのファイルが2つ目のworktreeの差分に無いとき、そのテストを選び、ほかのテストの記録は使う', async () => {
  await installedFixture(worktreeFiles, async (f) => {
    await writeFile(join(f.repo, 'src/other.ts'), 'export const other = 2;\n');
    const seeded = expectSuccess(affected(f));
    expect(seeded.output).toContain('quality選択: 3件');

    const second = addWorktree(f);
    await writeFile(join(second.repo, 'src/input.ts'), 'export const value = 2;\n');
    expect(git(second.repo, 'status', '--porcelain')).toBe('M src/input.ts');
    const result = expectSuccess(affected(second));
    expect(result.output).not.toContain('quality全件の理由:');
    expect(result.output).toContain('依存記録が古いため、1件のqualityを記録なしとして選びます');
    expect(result.output).toContain('A_RAN');
    expect(result.output).toContain('C_RAN');
    expect(result.output).not.toContain('B_RAN');
    expect(result.output).toContain('quality選択: 2件');
  });
}, 60000);

test('変更の無いcheckoutでREIN_FULL=1の実行が成功した後、足したworktreeの最初の実行は、変更が届くqualityだけを選ぶ', async () => {
  await installedFixture(worktreeFiles, async (f) => {
    expect(git(f.repo, 'status', '--porcelain')).toBe('');
    const seeded = expectSuccess(run(f, ['run', 'check:affected'], { REIN_FULL: '1' }));
    expect(seeded.output).toContain('quality選択: 3件');

    const second = addWorktree(f);
    await writeFile(join(second.repo, 'src/input.ts'), 'export const value = 2;\n');
    expectOnlyA(affected(second));
  });
}, 60000);

async function submoduleFixture(body: (sub: Fixture, second: Fixture) => Promise<void>) {
  await installedFixture(worktreeFiles, async (f) => {
    const root = dirname(f.repo);
    const parent = join(root, 'parent');
    await mkdir(parent);
    git(parent, 'init', '-b', 'main');
    git(parent, '-c', 'protocol.file.allow=always', 'submodule', 'add', f.repo, 'sub');
    const sub = { ...f, repo: join(parent, 'sub') };
    const second = { ...f, repo: join(root, 'second') };
    git(sub.repo, 'worktree', 'add', '-b', 'second', second.repo);
    await body(sub, second);
  });
}

test('submoduleのmain checkoutで記録を作った後、submoduleに足したworktreeの最初の実行は、変更が届くqualityだけを選ぶ', async () => {
  await submoduleFixture(async (sub, second) => {
    await recordEveryQuality(sub, 'quality選択: 3件');
    await writeFile(join(second.repo, 'src/input.ts'), 'export const value = 2;\n');
    expectOnlyA(affected(second));
  });
}, 60000);

test('submoduleに足したworktreeで記録を作った後、記録を持たないsubmoduleのmain checkoutの実行は、変更が届くqualityだけを選ぶ', async () => {
  await submoduleFixture(async (sub, second) => {
    await recordEveryQuality(second, 'quality選択: 3件');
    expect(existsSync(internalRecordFile(sub.repo))).toBe(false);
    await writeFile(join(sub.repo, 'src/input.ts'), 'export const value = 2;\n');
    expectOnlyA(affected(sub));
  });
}, 60000);

const nestedFiles = {
  'package.json': '{"private":true}\n',
  'shared/data.txt': 'shared\n',
  ...Object.fromEntries(
    Object.entries({
      ...worktreeFiles,
      'test/shared.test.ts': `${header}import { readFileSync } from 'node:fs';
test('shared', () => { console.log('SHARED_RAN'); expect(readFileSync('../shared/data.txt', 'utf8')).not.toBe(''); });\n`,
    }).map(([path, body]) => [`workspace/${path}`, body]),
  ),
};

for (const { label, differs } of [
  { label: '同じなら記録を使う', differs: false },
  { label: '違えばそのテストを選ぶ', differs: true },
]) {
  test(`元のworktreeの中を指す絶対パスの入力は、2つ目のworktreeの同じ位置のファイルで確かめ、中身が${label}`, async () => {
    await fixture(nestedFiles, async (top) => {
      const f = { ...top, repo: join(top.repo, 'workspace') };
      installed(f);
      await writeFile(join(top.repo, 'shared/data.txt'), differs ? 'changed\n' : 'shared\n');
      await recordEveryQuality(f, 'quality選択: 4件');
      const records = await readFile(internalRecordFile(f.repo), 'utf8');
      expect(records).toContain(JSON.stringify(join(top.repo, 'shared/data.txt')));

      const secondTop = addWorktree(top);
      const second = { ...f, repo: join(secondTop.repo, 'workspace') };
      await writeFile(join(second.repo, 'src/input.ts'), 'export const value = 2;\n');
      const result = expectSuccess(affected(second));
      expect(result.output).not.toContain('quality全件の理由:');
      expect(result.output).toContain('A_RAN');
      expectOutputNotToContain(result, 'B_RAN', 'C_RAN');
      if (differs) {
        expect(result.output).toContain('SHARED_RAN');
        expect(result.output).toContain('依存記録が古いため、1件のqualityを記録なしとして選びます');
        expect(result.output).toContain('quality選択: 2件');
      } else {
        expect(result.output).not.toContain('SHARED_RAN');
        expect(result.output).toContain('quality選択: 1件');
      }
    });
  }, 60000);
}
