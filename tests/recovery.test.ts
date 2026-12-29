import { expectPartialQuality, recordEveryQuality } from './support/quality-records.ts';
import { expectOutputToContain, expectOutputNotToContain } from './support/command-output.ts';
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  config,
  files,
  fixture,
  header,
  installed,
  installedFixture,
  internalRecordFile,
  run,
  recordEveryQualityLeavingInputChanged,
  seededFixture,
} from './support/rein-batch.ts';
import type { Fixture } from './support/rein-batch.ts';
import assert from 'node:assert/strict';
import { isRecord } from './support/json.ts';
import {
  baseEnv,
  commitFixture,
  bunFailedLine,
  git,
  bunPassedLine,
  reusableFixture,
} from './support/runner-affected.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

const configuredFixture = reusableFixture(installedFixture, files);

test('成功したqualityは依存先を更新し、実行対象外のqualityの記録を残す', async () => {
  await seededFixture(
    {
      ...files,
      '.rein/config.json': JSON.stringify({
        ...config,
        dependencies: [{ inputs: ['src/first.ts'], tests: ['test/b.test.ts'] }],
      }),
      'src/first.ts': 'export const value = 1;\n',
      'src/second.ts': 'export const value = 1;\n',
      'test/a.test.ts': `${header}test('a', async () => {
      expect((await import('../src/' + (process.env.MODULE ?? 'first') + '.ts')).value).toBeGreaterThan(0);
    });\n`,
    },
    async (f) => {
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 3;\n');
      expectSuccess(run(f, ['run', 'check:affected'], { MODULE: 'second' }));
      await writeFile(join(f.repo, 'src/input.ts'), files['src/input.ts']);
      await writeFile(join(f.repo, 'src/first.ts'), 'export const value = 2;\n');
      const replaced = expectSuccess(run(f, ['run', 'check:affected'], { MODULE: 'second' }));
      expectPartialQuality(replaced, 1, [bunPassedLine('b')], [bunPassedLine('a')]);
      await writeFile(join(f.repo, 'src/first.ts'), 'export const value = 1;\n');
      await writeFile(join(f.repo, 'src/second.ts'), 'export const value = 2;\n');
      const selected = expectSuccess(run(f, ['run', 'check:affected'], { MODULE: 'second' }));
      expectPartialQuality(selected, 1, [bunPassedLine('a')], [bunPassedLine('b')]);
    },
  );
});

test('quality削除を比較元へ取り込んだ後も、現行全件の成功記録から関連選択へ戻る', async () => {
  await seededFixture(
    {
      ...files,
      'test/c.test.ts':
        header + "test('c', () => { console.log('UNRELATED_C'); expect(1).toBe(1); });\n",
    },
    async (f) => {
      await writeFile(join(f.repo, 'src/input.ts'), files['src/input.ts']);
      await unlink(join(f.repo, 'test/b.test.ts'));
      commitFixture(f.repo, 'remove quality b');
      expect(git(f.repo, 'diff', '--name-only', 'main')).toBe('');

      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
      const refreshed = expectSuccess(run(f, ['run', 'check:affected']));
      expect(refreshed.output).toContain('quality選択: 1');
      expectOutputNotToContain(refreshed, 'UNRELATED_C', 'quality全件の理由:');

      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 3;\n');
      expect(git(f.repo, 'diff', '--name-only', 'main')).toBe('src/input.ts');
      const affected = expectSuccess(run(f, ['run', 'check:affected']));
      expectOutputToContain(affected, 'quality候補: 2', 'quality選択: 1');
      expectOutputNotToContain(affected, 'UNRELATED_C', 'quality全件の理由:');
    },
  );
});

const filesWhereOnlyDeclaredDependencySelectsB = {
  ...files,
  'data/input.json': '{}\n',
  '.rein/config.json': JSON.stringify({
    ...config,
    dependencies: [{ inputs: ['data/input.json'], tests: ['test/b.test.ts'] }],
  }),
  'test/b.test.ts': header + "test('b', () => expect(process.env.FAIL_FALLBACK).not.toBe('1'));\n",
  'src/other.ts': 'export const other = 1;\n',
  'test/c.test.ts':
    header +
    "import { other } from '../src/other.ts'; test('c', () => expect(other).toBeGreaterThan(0));\n",
};

const declaredDependencyFixture = reusableFixture(
  installedFixture,
  filesWhereOnlyDeclaredDependencySelectsB,
);

test('明示依存だけで選んだqualityが成功したら、そのqualityと実行しなかったqualityの記録を保つ', async () => {
  await declaredDependencyFixture(async (f) => {
    await recordEveryQualityLeavingInputChanged(f);
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 3;\n');
    await writeFile(join(f.repo, 'data/input.json'), '{"changed":true}\n');
    const result = expectSuccess(run(f, ['run', 'check:affected']));
    expect(result.output).toContain(bunPassedLine('a'));
    expect(result.output).toContain(bunPassedLine('b'));
    expect(result.output).not.toContain('quality全件の理由:');
    await writeFile(join(f.repo, 'data/input.json'), '{}\n');
    const selectingNeitherBNorCAsUnrecorded = expectSuccess(run(f, ['run', 'check:affected']));
    expectPartialQuality(
      selectingNeitherBNorCAsUnrecorded,
      1,
      [bunPassedLine('a')],
      [bunPassedLine('b'), bunPassedLine('c')],
    );
  });
});

test('明示依存だけで選んだqualityが失敗したら、そのqualityは前の記録に読んだモジュールを足して残し、先に成功したqualityと実行しなかったqualityの記録を保つ', async () => {
  await declaredDependencyFixture(async (f) => {
    await recordEveryQualityLeavingInputChanged(f);
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 3;\n');
    await writeFile(join(f.repo, 'data/input.json'), '{"changed":true}\n');
    const result = run(f, ['run', 'check:affected'], { FAIL_FALLBACK: '1' });
    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain(bunPassedLine('a'));
    expect(result.output).toContain(bunFailedLine('b'));
    expect(result.output).not.toContain('quality全件の理由:');
    expect(await recordedTests(f)).toEqual(['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts']);
    await writeFile(join(f.repo, 'data/input.json'), '{}\n');
    const retried = expectSuccess(run(f, ['run', 'check:affected']));
    expectPartialQuality(
      retried,
      2,
      [bunPassedLine('a'), bunPassedLine('b')],
      [bunPassedLine('c')],
    );
  });
});

test('補完するqualityが読み込み中に失敗したら、実行対象外の記録だけを残す', async () => {
  await seededFixture(
    {
      ...filesWhereOnlyDeclaredDependencySelectsB,
      'test/b.test.ts':
        "if (process.env.FAIL_FALLBACK === 'load') throw new Error('LOAD_FAILURE');\n" +
        filesWhereOnlyDeclaredDependencySelectsB['test/b.test.ts'],
    },
    async (f) => {
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 3;\n');
      await writeFile(join(f.repo, 'data/input.json'), '{"changed":true}\n');
      const result = run(f, ['run', 'check:affected'], { FAIL_FALLBACK: 'load' });
      expect(result.code, result.output).toBe(1);
      expectOutputToContain(result, bunPassedLine('a'), 'LOAD_FAILURE');
      expect(result.output.match(/^実行: /gm)).toHaveLength(2);
      expect(await recordedTests(f)).toEqual(['test/c.test.ts']);
    },
  );
});

async function recordedTests(f: Fixture) {
  const records: unknown = JSON.parse(await readFile(internalRecordFile(f.repo), 'utf8'));
  assert(isRecord(records));
  assert(isRecord(records.tests));
  return Object.keys(records.tests).toSorted();
}

test('記録の無い状態で全件の実行が失敗したら、失敗を示して終え、次の実行は通ったqualityの記録から選ぶ', async () => {
  await declaredDependencyFixture(async (f) => {
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 3;\n');
    const failed = run(f, ['run', 'check:affected'], { FAIL_FALLBACK: '1' });
    expect(failed.code, failed.output).toBe(1);
    expect(failed.output).toContain('rein未完了: 検査失敗または取消: 1');
    expect(failed.output).not.toContain('quality選択:');
    const retried = expectSuccess(run(f, ['run', 'check:affected']));
    expectPartialQuality(
      retried,
      2,
      [bunPassedLine('a'), bunPassedLine('b')],
      [bunPassedLine('c')],
    );
  });
});

test('選んだqualityが失敗したら、Bunの--changedが外したqualityの記録を保ち、直した再実行は落ちたqualityだけを選ぶ', async () => {
  await seededFixture(
    {
      ...filesWhereOnlyDeclaredDependencySelectsB,
      'test/a.test.ts':
        header +
        "import { value } from '../src/input.ts'; test('a', () => { expect(process.env.FAIL_A).not.toBe('1'); expect(value).toBeGreaterThan(0); });\n",
    },
    async (f) => {
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 3;\n');
      const failed = run(f, ['run', 'check:affected'], { FAIL_A: '1' });
      expect(failed.code, failed.output).toBe(1);
      expect(failed.output).toContain(bunFailedLine('a'));
      expect(await recordedTests(f)).toEqual([
        'test/a.test.ts',
        'test/b.test.ts',
        'test/c.test.ts',
      ]);
      const retried = expectSuccess(run(f, ['run', 'check:affected', '--explain']));
      expectOutputToContain(retried, '選択理由: test/a.test.ts ← Bun --changed; 前回失敗');
      expectPartialQuality(
        retried,
        1,
        [bunPassedLine('a')],
        [bunPassedLine('b'), bunPassedLine('c')],
      );
    },
  );
});

for (const warm of [false, true]) {
  test(`バグを完全に戻したcheck:feedbackは失敗したqualityだけを一度再実行する（事前の成功記録: ${warm}）`, async () => {
    await configuredFixture(async (f) => {
      if (warm) {
        await recordEveryQualityLeavingInputChanged(f);
      }
      const feedback = ['run', 'check:feedback'];
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 0;\n');
      expect(expectFailure(run(f, feedback)).output).toContain(bunFailedLine('a'));

      await writeFile(join(f.repo, 'src/input.ts'), files['src/input.ts']);
      expect(git(f.repo, 'status', '--porcelain')).toBe('');
      const retried = expectSuccess(run(f, feedback));
      expectPartialQuality(retried, 1, [bunPassedLine('a')], [bunPassedLine('b')]);
      const cleared = expectFailure(run(f, feedback));
      expect(cleared.output).toContain('変更なし: テストを実行しません');
      expect(cleared.output).not.toContain(bunPassedLine('a'));
    });
  });
}

test('変更を戻した後の再実行が全件skipで終わっても、次の実行で失敗したqualityを再検査する', async () => {
  await installedFixture(
    {
      ...files,
      'test/a.test.ts':
        header +
        "import { value } from '../src/input.ts'; test.skipIf(process.env.SKIP_RETRY === '1')('a', () => expect(value).toBeGreaterThan(0));\n",
    },
    async (f) => {
      const args = ['run', 'check:affected'];
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 0;\n');
      expect(expectFailure(run(f, args)).output).toContain(bunFailedLine('a'));
      await writeFile(join(f.repo, 'src/input.ts'), files['src/input.ts']);
      const before = await readFile(internalRecordFile(f.repo), 'utf8');
      const skipped = expectFailure(run(f, args, { SKIP_RETRY: '1' }));
      expect(skipped.output).toContain('skip');
      expect(await readFile(internalRecordFile(f.repo), 'utf8')).toBe(before);
      expectPartialQuality(
        expectSuccess(run(f, args)),
        1,
        [bunPassedLine('a')],
        [bunPassedLine('b')],
      );
      expect(expectFailure(run(f, args)).output).toContain('変更なし: テストを実行しません');
    },
  );
});

test('失敗したqualityは比較元に取り込まれても変更なし・除外対象・別テストの変更で再実行し、成功後は選択から外す', async () => {
  await seededFixture(
    {
      ...files,
      '.rein/config.json': JSON.stringify({ ...config, ignoredChanges: ['docs/**'] }),
      'docs/note.md': '# note\n',
    },
    async (f) => {
      const failed = () => expectFailure(run(f, ['run', 'check:affected']));
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 0;\n');
      failed();
      commitFixture(f.repo, 'break');
      const retryUnchanged = () =>
        expectOutputToContain(failed(), 'test/a.test.ts:', '検査失敗または取消: 1');
      retryUnchanged();
      const record = join(f.repo, 'mutator.accepted.json');
      await writeFile(record, '[]\n');
      const recorded = failed();
      expect(recorded.output).toContain(bunFailedLine('a'));
      expect(recorded.output).not.toContain('変更なし: 壊し方の記録ファイルの変更だけのため');
      await rm(record);
      retryUnchanged();
      const doc = join(f.repo, 'docs/note.md');
      await writeFile(doc, '# note\n\nchanged\n');
      const ignored = failed();
      expect(ignored.output).toContain(bunFailedLine('a'));
      expect(ignored.output).not.toContain(
        '変更なし: ignoredChangesに当たる変更だけのため、テストを実行していません',
      );
      await writeFile(doc, '# note\n');
      retryUnchanged();
      await writeFile(join(f.repo, 'test/b.test.ts'), files['test/b.test.ts'] + '\n');
      const result = failed();
      expectOutputToContain(result, bunFailedLine('a'), bunPassedLine('b'));
      expect(result.output).not.toContain('選択したqualityが成功しました');
      await writeFile(join(f.repo, 'src/input.ts'), files['src/input.ts']);
      const fixed = expectSuccess(run(f, ['run', 'check:affected']));
      expect(fixed.output).toContain(bunPassedLine('a'));
      commitFixture(f.repo, 'fix');
      await writeFile(join(f.repo, 'test/b.test.ts'), files['test/b.test.ts']);
      const unrelated = expectSuccess(run(f, ['run', 'check:affected']));
      expectPartialQuality(unrelated, 1, [bunPassedLine('b')], [bunPassedLine('a')]);
    },
  );
});

test('新規テストの読み込み失敗は、同時に落ちた別のテストがコミット後に通っても再検査する', async () => {
  await seededFixture(
    {
      ...files,
      'test/d.test.ts':
        header +
        "import { value } from '../src/input.ts'; test('d', () => expect(process.env.FAIL_D ?? value).not.toBe('1'));\n",
    },
    async (f) => {
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
      await writeFile(
        join(f.repo, 'test/e.test.ts'),
        header +
          "import { value } from '../src/input.ts'; if (value === 2) throw new Error('LOAD_BROKEN'); test('e', () => expect(value).toBe(1));\n",
      );
      const affected = ['run', 'check:affected'];
      const failed = expectFailure(run(f, affected, { FAIL_D: '1' }));
      expectOutputToContain(failed, 'LOAD_BROKEN', bunFailedLine('d'));
      commitFixture(f.repo, 'break');
      expectOutputToContain(expectFailure(run(f, affected)), 'LOAD_BROKEN', bunPassedLine('d'));
    },
  );
});

test('--changedの実行で読み込み中に落ちたqualityは、壊した変更が比較元に入っても、届かない変更だけの次の実行で選ばれて失敗する', async () => {
  await seededFixture(
    {
      ...files,
      'test/a.test.ts':
        header +
        "import { value } from '../src/input.ts'; if (value <= 0) throw new Error('LOAD_BROKEN'); test('a', () => expect(value).toBeGreaterThan(0));\n",
      'test/d.test.ts':
        header +
        "import { value } from '../src/input.ts'; test('d', () => expect(process.env.FAIL_D ?? value).not.toBe('1'));\n",
    },
    async (f) => {
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 0;\n');
      expectFailure(run(f, ['run', 'check:affected'], { FAIL_D: '1' }));
      commitFixture(f.repo, 'break');
      const feedback = ['run', 'check:feedback'];
      expect(expectFailure(run(f, feedback)).output).toContain('LOAD_BROKEN');
      expect(expectFailure(run(f, feedback)).output).toContain('LOAD_BROKEN');
      await writeFile(join(f.repo, 'test/b.test.ts'), files['test/b.test.ts'] + '\n');
      const result = expectFailure(run(f, feedback));
      expectOutputToContain(result, 'LOAD_BROKEN', bunPassedLine('d'));
      expect(result.output).not.toContain('選択したqualityが成功しました');
    },
  );
});

test('--changedの実行で読み込み中に落ちたqualityは記録を残し、変更を戻さない次の実行は届かないqualityを選ばずに失敗する', async () => {
  await seededFixture(
    {
      ...files,
      'src/other.ts': 'export const other = 1;\n',
      'test/a.test.ts':
        header +
        "import { value } from '../src/input.ts'; if (value <= 0) throw new Error('LOAD_BROKEN'); test('a', () => expect(value).toBeGreaterThan(0));\n",
      'test/d.test.ts':
        header +
        "import { other } from '../src/other.ts'; test('d', () => expect(process.env.FAIL_D ?? other).not.toBe('1'));\n",
    },
    async (f) => {
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 0;\n');
      await writeFile(join(f.repo, 'src/other.ts'), 'export const other = 2;\n');
      const failed = expectFailure(run(f, ['run', 'check:affected'], { FAIL_D: '1' }));
      expectOutputToContain(failed, 'LOAD_BROKEN', bunFailedLine('d'));
      const retried = expectFailure(run(f, ['run', 'check:affected']));
      expectOutputToContain(retried, 'LOAD_BROKEN', bunPassedLine('d'));
      expectOutputNotToContain(retried, 'quality全件の理由:', bunPassedLine('b'));
    },
  );
});

test('Bunが0以外で終わってもJUnitに失敗が無ければ、実行を信じずにすべての記録を外す', async () => {
  await declaredDependencyFixture(async (f) => {
    await recordEveryQualityLeavingInputChanged(f);
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 3;\n');
    await writeFile(join(f.repo, 'test/b.test.ts'), "throw new Error('LOAD_FAILURE');\n");
    const failed = run(f, ['run', 'check:affected']);
    expect(failed.code, failed.output).toBe(1);
    expect(failed.output).toContain('LOAD_FAILURE');
    expect(failed.output).toContain(bunPassedLine('a'));
    expect(failed.output).toContain('rein未完了: 検査失敗または取消: 1');
    await writeFile(
      join(f.repo, 'test/b.test.ts'),
      filesWhereOnlyDeclaredDependencySelectsB['test/b.test.ts'],
    );
    const retried = expectSuccess(run(f, ['run', 'check:affected']));
    expect(retried.output).toContain('依存記録がありません');
  });
});

const filesSkippingAWhenSkipAIsSet = {
  ...files,
  'test/a.test.ts':
    header +
    "import { value } from '../src/input.ts'; (process.env.SKIP_A ? test.skip : test)('a', () => expect(value).toBeGreaterThan(0));\n",
};

function expectBothSelectedAfterSkip(f: Fixture) {
  const result = expectSuccess(run(f, ['run', 'check:affected', '--explain']));
  expectOutputToContain(result, '選択理由: test/a.test.ts ← 依存記録なし');
  expectPartialQuality(result, 2, [bunPassedLine('a'), bunPassedLine('b')], []);
}

test('選んだqualityがすべてskipなら失敗にし、skipだったqualityの記録を外す', async () => {
  await seededFixture(filesSkippingAWhenSkipAIsSet, async (f) => {
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 1;\n\n');
    const result = run(f, ['run', 'check:affected'], { SKIP_A: '1' });
    expect(result.code, result.output).toBe(1);
    expectOutputToContain(
      result,
      'quality選択: 1',
      '未実行: 選択したテストがすべてskipされています',
    );
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 1;\n');
    await writeFile(join(f.repo, 'test/b.test.ts'), files['test/b.test.ts'] + '\n');
    expectBothSelectedAfterSkip(f);
  });
});

test('他のqualityが成功しても、skipだったqualityの記録を外す', async () => {
  await seededFixture(filesSkippingAWhenSkipAIsSet, async (f) => {
    await writeFile(join(f.repo, 'test/b.test.ts'), files['test/b.test.ts'] + '\n');
    const result = expectSuccess(run(f, ['run', 'check:affected'], { SKIP_A: '1' }));
    expect(result.output).toContain('quality選択: 2');
    expect(result.output).toContain(bunPassedLine('b'));
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 1;\n');
    expectBothSelectedAfterSkip(f);
  });
});

test('worktreeごとに依存記録を分離し、それぞれの動的importから部分選択する', async () => {
  await installedFixture(
    {
      ...files,
      'src/other.ts': 'export const value = 1;\n',
      'test/a.test.ts': `${header}test('a', async () => {
      expect((await import('../src/' + (process.env.MODULE ?? 'input') + '.ts')).value).toBeGreaterThan(0);
    });\n`,
    },
    async (f) => {
      const linked = join(f.signalsOutsideRepo, 'worktree');
      git(f.repo, 'worktree', 'add', '-b', 'linked', linked);
      const other = { ...f, repo: linked };
      await recordEveryQualityLeavingInputChanged(f);
      await writeFile(join(linked, 'src/other.ts'), 'export const value = 2;\n');
      expectSuccess(run(other, ['run', 'check:affected'], { MODULE: 'other' }));
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 3;\n');
      const original = expectSuccess(run(f, ['run', 'check:affected']));
      expectPartialQuality(original, 1, [bunPassedLine('a')], [bunPassedLine('b')]);
      await writeFile(join(linked, 'src/other.ts'), 'export const value = 3;\n');
      const selected = expectSuccess(run(other, ['run', 'check:affected'], { MODULE: 'other' }));
      expectPartialQuality(selected, 1, [bunPassedLine('a')], [bunPassedLine('b')]);
    },
  );
});

test('記録ファイルが読めなければ診断して全qualityを実行し、保存できなければ非ゼロ終了する', async () => {
  await configuredFixture(async (f) => {
    await recordEveryQualityLeavingInputChanged(f);
    await unlink(internalRecordFile(f.repo));
    await mkdir(internalRecordFile(f.repo));
    const result = run(f, ['run', 'check:affected']);
    expect(result.output).toContain('を読めないため、記録なしとして扱います');
    expect(result.output).not.toContain('依存記録がありません');
    expect(result.output).toContain('quality選択: 2');
    expect(result.output).toContain(bunPassedLine('a'));
    expect(result.output).toContain(bunPassedLine('b'));
    expect(result.code, result.output).not.toBe(0);
    const entriesInRunnerTmpdir = await readdir(f.runnerTmpdirOutsideRepo);
    expect(entriesInRunnerTmpdir, '保存に失敗しても、一時ディレクトリを残さない').toEqual([]);
    await rm(internalRecordFile(f.repo), { recursive: true });
    const repaired = expectSuccess(run(f, ['run', 'check:affected']));
    expect(repaired.output).not.toContain('を読めないため');
    const partial = expectSuccess(run(f, ['run', 'check:affected']));
    expect(partial.output).toContain('quality選択: 1');
    expect(partial.output).not.toContain('quality全件の理由:');
  });
});

test('BunはignoredChangesに当たる届かない変更を全件の理由にせず、それだけなら終了0で終える', async () => {
  await installedFixture(
    { ...files, '.rein/config.json': JSON.stringify({ ...config, ignoredChanges: ['docs/**'] }) },
    async (f) => {
      await recordEveryQuality(f);
      await mkdir(join(f.repo, 'docs'));
      await writeFile(join(f.repo, 'docs/note.md'), 'memo\n');
      const ignored = expectSuccess(run(f, ['run', 'check:affected']));
      expect(ignored.output).toContain(
        '変更なし: ignoredChangesに当たる変更だけのため、テストを実行していません',
      );
      expectOutputNotToContain(
        ignored,
        '(pass)',
        '選択したqualityが成功しました',
        'ignoredChangesの指定を見直してください',
      );
    },
  );
});

function reviewIgnoredLine(path: string) {
  return `ignoredChangesに当たりますが、テストに届くため選択に使いました。ignoredChangesの指定を見直してください: ${path}`;
}

const ignoredImport = reusableFixture(
  (initial, body) =>
    installedFixture(initial, async (f) => {
      await recordEveryQuality(f);
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
      await body(f);
    }),
  { ...files, '.rein/config.json': JSON.stringify({ ...config, ignoredChanges: ['src/**'] }) },
);

test('BunはignoredChangesに当たる変更がimportでqualityに届くなら、そのテストを実行し、宣言の見直しを案内する', async () => {
  await ignoredImport(async (f) => {
    const result = expectSuccess(run(f, ['run', 'check:affected']));
    expectPartialQuality(result, 1, [bunPassedLine('a')], [bunPassedLine('b')]);
    expect(result.stdout.split('\n')).toContain(reviewIgnoredLine('src/input.ts'));
  });
});

test('BunはignoredChangesに当たる変更がimportでqualityに届くなら、宣言の見直しをテストの出力より前に案内する', async () => {
  await ignoredImport(async (f) => {
    const merged = join(f.signalsOutsideRepo, 'merged.log');
    const descriptor = openSync(merged, 'w');
    const result = spawnSync(process.execPath, ['run', 'check:affected'], {
      cwd: f.repo,
      timeout: 15000,
      env: baseEnv(f),
      stdio: ['ignore', descriptor, descriptor],
    });
    closeSync(descriptor);
    const output = await readFile(merged, 'utf8');
    expect(result.status, output).toBe(0);
    const lines = output.split('\n');
    const notice = lines.indexOf(reviewIgnoredLine('src/input.ts'));
    expect(notice, output).toBeGreaterThanOrEqual(0);
    expect(notice, output).toBeLessThan(lines.findIndex((line) => line.startsWith('bun test ')));
  });
});

test('BunはignoredChangesに当たる変更をqualityがreadFileSyncで読むなら、そのテストを実行し、宣言の見直しを案内する', async () => {
  await installedFixture(
    {
      ...files,
      '.rein/config.json': JSON.stringify({ ...config, ignoredChanges: ['public/**'] }),
      'public/manifest.json': '{"value":1}\n',
      'test/b.test.ts': `${header}import { readFileSync } from 'node:fs';
test('b', () => expect(readFileSync('public/manifest.json', 'utf8')).toContain('value'));\n`,
    },
    async (f) => {
      await recordEveryQuality(f);
      await writeFile(join(f.repo, 'public/manifest.json'), '{"value":2}\n');
      const result = expectSuccess(run(f, ['run', 'check:affected']));
      expectPartialQuality(result, 1, [bunPassedLine('b')], [bunPassedLine('a')]);
      expect(result.stdout.split('\n')).toContain(reviewIgnoredLine('public/manifest.json'));
    },
  );
});

test('壊し方の記録ファイルだけの変更は、ignoredChangesに書かなくても全件の理由にせず、依存記録を残して終了0で終える', async () => {
  await configuredFixture(async (f) => {
    await recordEveryQuality(f);
    const records = await readFile(internalRecordFile(f.repo), 'utf8');
    await writeFile(
      join(f.repo, 'mutator.accepted.json'),
      JSON.stringify({ k1x2y3: { reason: '理由' } }),
    );
    const result = expectSuccess(run(f, ['run', 'check:affected']));
    expect(result.output).toContain(
      '変更なし: 壊し方の記録ファイルの変更だけのため、テストを実行していません',
    );
    expectOutputNotToContain(result, 'quality全件の理由:', '(pass)');
    expect(await readFile(internalRecordFile(f.repo), 'utf8')).toBe(records);

    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
    const reused = expectSuccess(run(f, ['run', 'check:affected']));
    expectPartialQuality(reused, 1, [bunPassedLine('a')], [bunPassedLine('b')]);

    await writeFile(join(f.repo, 'mixed.txt'), 'mixed\n');
    const withUnreachedChangeBesideRecordFile = expectSuccess(run(f, ['run', 'check:affected']));
    expect(
      withUnreachedChangeBesideRecordFile.stdout.split('\n'),
      '記録ファイルと一緒に届かない変更があれば、その変更だけを全件の理由にする',
    ).toContain('quality全件の理由: 未追跡: mixed.txt');
  });
});

const mutantsRecord = JSON.stringify({ k1x2y3: { reason: '理由' } });

test('一部の依存記録が古ければ、壊し方の記録ファイルだけの変更でも、古い記録の件数を表示してそのqualityを記録なしとして選ぶ', async () => {
  await fixture(
    {
      ...files,
      'test/b.test.ts': `${header}import { value } from '../../external.ts';
test('b', () => expect(value).toBeGreaterThan(0));\n`,
    },
    async (f) => {
      const external = join(f.repo, '..', 'external.ts');
      await writeFile(external, 'export const value = 1;\n');
      installed(f);
      await recordEveryQuality(f);

      await writeFile(external, 'export const value = 2;\n');
      await writeFile(join(f.repo, 'mutator.accepted.json'), mutantsRecord);
      const result = expectSuccess(run(f, ['run', 'check:affected']));
      expect(result.output).toContain('依存記録が古いため、1件のqualityを記録なしとして選びます');
      expect(result.output).not.toContain('変更なし:');
    },
  );
});

test('Bunで依存記録がなければ、壊し方の記録ファイルだけの変更でも、全qualityを実行して終了0で終える', async () => {
  await configuredFixture(async (f) => {
    await writeFile(join(f.repo, 'mutator.accepted.json'), mutantsRecord);
    const result = expectSuccess(run(f, ['run', 'check:affected']));
    expect(result.stdout.split('\n')).toContain('quality全件の理由: 依存記録がありません');
    expect(result.output).toContain(bunPassedLine('a'));
    expect(result.output).toContain(bunPassedLine('b'));
    expect(result.output).not.toContain('変更なし:');
  });
});

test('壊し方の記録ファイルをdependenciesに書いたrepoでは、記録ファイルだけの変更で対応するqualityだけを実行する', async () => {
  await installedFixture(
    {
      ...files,
      '.rein/config.json': JSON.stringify({
        ...config,
        dependencies: [{ inputs: ['mutator.accepted.json'], tests: ['test/b.test.ts'] }],
      }),
    },
    async (f) => {
      await recordEveryQuality(f);
      await writeFile(join(f.repo, 'mutator.accepted.json'), mutantsRecord);
      const result = expectSuccess(run(f, ['run', 'check:affected']));
      expect(result.output).toContain(bunPassedLine('b'));
      expect(result.output).not.toContain(bunPassedLine('a'));
      expect(result.output).toContain('quality選択: 1');
      expect(result.output).not.toContain('変更なし:');
    },
  );
});

test('Bunはassuranceのテストファイルの変更を全qualityへ広げず、届かない他の変更だけを全件の理由にする', async () => {
  const assuranceFile = `${header}test('cleanup', () => { console.log('ASSURANCE_RAN'); expect(1).toBe(1); });\n`;
  await installedFixture(
    {
      ...files,
      '.rein/config.json': JSON.stringify({
        ...config,
        assurance: ['test/assurance.test.ts'],
        ignoredChanges: ['docs/**'],
      }),
      'src/orphan.ts': 'export const orphan = 1;\n',
      'test/assurance.test.ts': assuranceFile,
    },
    async (f) => {
      const notice =
        'assuranceのテストファイルは、このコマンドの実行対象に選びません。全体checkとCIで実行します: test/assurance.test.ts';

      await writeFile(join(f.repo, 'test/assurance.test.ts'), `${assuranceFile}\n`);
      const assuranceOnlyChangeBeforeRecords = expectSuccess(run(f, ['run', 'check:affected']));
      expect(assuranceOnlyChangeBeforeRecords.stdout.split('\n')).toContain(
        'quality全件の理由: 依存記録がありません',
      );
      expect(assuranceOnlyChangeBeforeRecords.output).toContain('quality選択: 2');
      expect(assuranceOnlyChangeBeforeRecords.output).not.toContain('ASSURANCE_RAN');

      const only = expectSuccess(run(f, ['run', 'check:affected']));
      expect(only.stdout.split('\n')).toContain(notice);
      expect(only.output).toContain(
        '変更なし: assuranceのテストファイルの変更だけのため、テストを実行していません',
      );
      expectOutputNotToContain(only, '(pass)', 'quality全件の理由:');

      await mkdir(join(f.repo, 'docs'));
      await writeFile(join(f.repo, 'docs/note.md'), 'memo\n');
      const declared = expectSuccess(run(f, ['run', 'check:affected']));
      expect(declared.output).toContain(
        '変更なし: ignoredChangesに当たる変更とassuranceのテストファイルの変更だけのため、テストを実行していません',
      );
      expect(declared.output).not.toContain('(pass)');

      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
      const reached = expectSuccess(run(f, ['run', 'check:affected']));
      expect(reached.stdout.split('\n')).toContain(notice);
      expect(reached.output).toContain(bunPassedLine('a'));
      expect(reached.output).not.toContain(bunPassedLine('b'));
      expectOutputNotToContain(reached, 'ASSURANCE_RAN', 'quality全件の理由:');

      await writeFile(join(f.repo, 'src/orphan.ts'), 'export const orphan = 2;\n');
      const unreached = expectSuccess(run(f, ['run', 'check:affected']));
      expect(unreached.stdout.split('\n')).toContain(
        'quality全件の理由: 依存先不明: src/orphan.ts',
      );
      expect(unreached.output).toContain('quality選択: 2');
      expect(unreached.output).not.toContain('ASSURANCE_RAN');
    },
  );
});

test('Bunは依存記録のある状態で全件の実行で確かめた中身のままの届かない変更を、次の実行で全件の理由にせず、テストを実行せず終了0で終える', async () => {
  await installedFixture({ ...files, 'src/orphan.ts': 'export const orphan = 1;\n' }, async (f) => {
    await recordEveryQuality(f);
    git(f.repo, 'checkout', '-b', 'feature');
    await writeFile(join(f.repo, 'src/orphan.ts'), 'export const orphan = 2;\n');
    commitFixture(f.repo, 'orphanを変える');

    const first = expectSuccess(run(f, ['run', 'check:affected']));
    expect(first.stdout.split('\n')).toContain('quality全件の理由: 依存先不明: src/orphan.ts');
    expect(first.output).toContain('quality選択: 2');

    const second = expectSuccess(run(f, ['run', 'check:affected']));
    expectOutputNotToContain(second, 'quality全件の理由:', '(pass)');
    expect(second.output).toContain(
      '全件で確かめた中身のままのため、全件の理由にしません。テストが子プロセスやファイル読込みで使うファイルなら、dependenciesで対応を指定してください: src/orphan.ts',
    );
    expect(second.output).toContain(
      '変更なし: 全件で確かめた中身のままの変更だけのため、テストを実行していません',
    );
  });
});

test('Bunは依存記録のある状態で全件の実行で確かめた中身のままのpackage.jsonの変更を、次の実行で全件の理由にしない', async () => {
  await configuredFixture(async (f) => {
    await recordEveryQuality(f);
    git(f.repo, 'checkout', '-b', 'feature');
    const path = join(f.repo, 'package.json');
    const manifest: unknown = JSON.parse(await readFile(path, 'utf8'));
    assert(isRecord(manifest));
    await writeFile(path, JSON.stringify({ ...manifest, description: 'changed' }, null, 2));
    commitFixture(f.repo, 'package.jsonを変える');

    const first = expectSuccess(run(f, ['run', 'check:affected']));
    expect(first.output).toContain('quality全件の理由: 全件の入力: package.json');

    const second = expectSuccess(run(f, ['run', 'check:affected']));
    expectOutputNotToContain(second, 'quality全件の理由:');
    expect(second.output).toContain(
      '全件で確かめた中身のままのため、全件の理由にしません。テストが子プロセスやファイル読込みで使うファイルなら、dependenciesで対応を指定してください: package.json',
    );
  });
});

test('Bunの--auditは通常の選択外で失敗したファイルを示し、選択の記録を変えない', async () => {
  await seededFixture(
    {
      ...files,
      'test/b.test.ts': header + "test('b', () => expect(process.env.FAIL_B).toBeUndefined());\n",
      'test/c.test.ts': header + "test('c', () => expect(true).toBe(true));\n",
    },
    async (f) => {
      const before = await readFile(internalRecordFile(f.repo), 'utf8');
      const check = ['run', 'check:affected'];
      const audit = [...check, '--audit'];
      const fail = { FAIL_B: 'yes' };
      expectSuccess(run(f, check, fail));
      const missed = expectFailure(run(f, audit, fail));
      expectOutputToContain(
        missed,
        '選択外で失敗: test/b.test.ts',
        '--audit でテストが失敗しました',
        bunPassedLine('c'),
      );
      expectOutputNotToContain(missed, '選択外で失敗: test/c.test.ts');
      const clean = expectSuccess(run(f, audit));
      expectOutputToContain(clean, '通常選択: 1ファイル、選択外: 2ファイル');
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 0;\n');
      const selected = expectFailure(run(f, audit));
      expectOutputToContain(selected, bunFailedLine('a'), bunPassedLine('b'));
      expectOutputNotToContain(selected, '選択外で失敗:');
      const both = expectFailure(run(f, audit, fail));
      expectOutputToContain(both, bunFailedLine('a'), '選択外で失敗: test/b.test.ts');
      expectOutputNotToContain(both, '選択外で失敗: test/a.test.ts');
      expect(await readFile(internalRecordFile(f.repo), 'utf8')).toBe(before);
    },
  );
});

test('Bunの--auditは無視する変更だけでも子プロセスが読む入力の失敗を拾う', async () => {
  await seededFixture(
    {
      ...files,
      '.rein/config.json': JSON.stringify({ ...config, ignoredChanges: ['hidden.txt'] }),
      'hidden.txt': 'ok',
      'test/b.test.ts':
        header +
        `import { execFileSync } from 'node:child_process';
test('b', () => expect(execFileSync(process.execPath, ['-e', 'process.stdout.write(require("node:fs").readFileSync("hidden.txt"))'], {env:{}, encoding:'utf8'})).toBe('ok'));\n`,
    },
    async (f) => {
      await writeFile(join(f.repo, 'src/input.ts'), files['src/input.ts']);
      await writeFile(join(f.repo, 'hidden.txt'), 'bad');
      const check = ['run', 'check:affected'];
      expectOutputNotToContain(expectSuccess(run(f, check)), bunFailedLine('b'));
      const result = expectFailure(run(f, [...check, '--audit']));
      expectOutputToContain(
        result,
        '通常選択: 0ファイル、選択外: 2ファイル',
        '選択外で失敗: test/b.test.ts',
      );
    },
  );
});

test('Bunの--explainは実際の選択に重なった理由を示し、監査で追加したファイルを含めない', async () => {
  await seededFixture(
    {
      ...files,
      '.rein/config.json': JSON.stringify({
        ...config,
        dependencies: [
          { inputs: ['src/input.ts'], tests: ['test/a.test.ts'] },
          { inputs: ['docs/**', 'src/**'], tests: ['test/b.test.ts'] },
          { inputs: ['src/*.ts'], tests: ['test/b.test.ts'] },
        ],
      }),
      'test/c.test.ts': header + "test('c', () => expect(true).toBe(true));\n",
    },
    async (f) => {
      const check = ['run', 'check:affected'];
      const normal = expectSuccess(run(f, check));
      expectOutputNotToContain(normal, '選択理由:', bunPassedLine('c'));
      const explained = expectSuccess(run(f, [...check, '--explain', '--audit']));
      expectOutputToContain(
        explained,
        '選択理由: test/a.test.ts ← Bun --changed; 設定 src/input.ts; 依存記録 src/input.ts',
        '選択理由: test/b.test.ts ← 設定 src/input.ts（src/**, src/*.ts）',
        bunPassedLine('c'),
      );
      expectOutputNotToContain(explained, '選択理由: test/c.test.ts');
      await writeFile(join(f.repo, 'src/input.ts'), files['src/input.ts']);
      await writeFile(join(f.repo, 'test/b.test.ts'), files['test/b.test.ts'] + '\n');
      const direct = expectSuccess(run(f, [...check, '--explain']));
      expectOutputToContain(direct, 'テスト自身の変更');
      expectOutputToContain(direct, '選択理由: test/a.test.ts ← 依存記録が古い');
      expectOutputNotToContain(direct, '選択理由: test/c.test.ts', '依存記録 test/b.test.ts');
      const full = expectSuccess(run(f, [...check, '--explain'], { REIN_FULL: '1' }));
      expectOutputToContain(full, 'quality全件の理由: REIN_FULLの指定');
      expectOutputNotToContain(full, '選択理由:');
      await writeFile(join(f.repo, 'test/b.test.ts'), "throw new Error('broken module');\n");
      const broken = expectFailure(run(f, [...check, '--explain']));
      expectOutputToContain(broken, 'Bun --changed の実行結果を確認できません');
    },
  );
});
