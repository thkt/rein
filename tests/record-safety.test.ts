import { recordablePath } from '../src/record-changes.ts';
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { assertObject, readObject, sha256 } from '../src/values.ts';
import { chmod, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openRecords, openVerified, verifiedPath } from '../src/records.ts';
import {
  bunFailedLine,
  commitFixture,
  fixture,
  git,
  internalRecordFile,
  recordChanges,
  reusableFixture,
} from './support/runner-affected.ts';
import {
  affectedArgs,
  config,
  files,
  header,
  installedFixture,
  run,
  type Fixture,
} from './support/rein-batch.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

const configuredFixture = reusableFixture(installedFixture, files);

test('依存記録のハッシュは文字列とバイト列の範囲に対して従来のSHA-256と一致する', () => {
  for (const input of ['', '日本語😀', new Uint8Array([1, 0, 255, 2]).subarray(1, 3)]) {
    expect(sha256(input)).toBe(createHash('sha256').update(input).digest('hex'));
  }
});

const affected = (f: Fixture) => run(f, ['run', 'check:affected']);
const direct = (f: Fixture, path: string) => run(f, ['--no-env-file', 'test', `./${path}`]);

function write(f: Fixture, path: string, body: string) {
  return writeFile(join(f.repo, path), body);
}

const bounded = 'test/a.test.ts';
const boundedTest = `${header}import { value } from '../src/route.ts';
test('bounded', () => { console.log('A_RAN'); expect(value).toBeLessThan(3); });\n`;
const positiveTest = `${header}import { value } from '../src/input.ts';
test('positive', () => { console.log('B_RAN'); expect(value).toBeGreaterThan(0); });\n`;
const routeByFileHiddenFromBunChanged = `import { readFileSync } from 'node:fs';
const name = readFileSync('src/path.txt', 'utf8').trim();
export const value: number = (await import(['.', name].join('/'))).value;\n`;
const routeToInputHiddenFromBunChanged = `export const value: number = (await import(['.', 'input.ts'].join('/'))).value;\n`;

function expectBothRanAndBoundedFailed(result: ReturnType<typeof run>) {
  expect(result.output).toContain('A_RAN');
  expect(result.output).toContain('B_RAN');
  expect(result.code, result.output).toBe(1);
}

test('全件成功の照合は削除済みと読取不能を区別し、同じ内容のファイルだけを免除する', async () => {
  await fixture({ 'same.txt': 'same', 'edit.txt': 'old', 'gone.txt': 'old' }, async (f) => {
    const changes = recordChanges(f, ['same.txt', 'edit.txt', 'gone.txt', 'loop']);
    const open = () => openVerified(f.repo, 'bun', changes);
    await rm(join(f.repo, 'gone.txt'));
    await symlink('loop', join(f.repo, 'loop'));
    open().save();
    const saved = readObject(verifiedPath(f.repo));
    assertObject(saved.files);
    expect(saved.files['gone.txt']).toBe('missing');
    expect(Object.hasOwn(saved.files, 'loop')).toBe(false);
    const reverted = openVerified(f.repo, 'bun', {
      ...changes,
      changedInRootAndAncestorLockfiles: ['same.txt', 'gone.txt'],
    });
    expect(reverted.unchanged.size).toBe(0);
    await write(f, 'edit.txt', 'new');
    expect([...open().unchanged]).toEqual(['same.txt', 'gone.txt']);
    await write(f, 'gone.txt', 'restored');
    await rm(join(f.repo, 'same.txt'));
    await symlink('same.txt', join(f.repo, 'same.txt'));
    expect(open().unchanged.size).toBe(0);
  });
});

test('Bunの全件確認と依存記録の開始処理の間に変化した入力は保存しない', async () => {
  await fixture({ 'pkg/input.txt': 'base', '.gitignore': 'bunfig.toml\n' }, async (top) => {
    const f = { ...top, repo: join(top.repo, 'pkg') };
    const changes = {
      ...recordChanges(top, ['input.txt', '../bun.lock']),
      changedAncestorLockfiles: ['../bun.lock'],
      existingAncestorLockfiles: ['../bun.lock'],
    };
    await write(f, 'input.txt', 'before');
    await write(top, 'bun.lock', 'before');
    const verified = openVerified(f.repo, 'bun', changes);
    await write(f, 'input.txt', 'after');
    await write(top, 'bun.lock', 'after');
    const records = await openRecords(f.repo, changes, [], verified.start);
    await write(f, 'bunfig.toml', '# added');
    await records.save(
      new Map([
        ['changed.test.ts', { inputs: new Set(['input.txt']), failed: false }],
        ['lock.test.ts', { inputs: new Set([join(top.repo, 'bun.lock')]), failed: false }],
        ['ignored.test.ts', { inputs: new Set(['bunfig.toml']), failed: false }],
      ]),
      true,
    );
    const { tests } = readObject(internalRecordFile(f.repo));
    assertObject(tests);
    expect(Object.keys(tests)).toEqual(['ignored.test.ts']);
    expect(tests['ignored.test.ts']).toMatchObject({
      inputs: { 'bunfig.toml': sha256('# added') },
    });
  });
});

const priorFixture = reusableFixture(installedFixture, {
  ...files,
  'prior.txt': 'prior',
  'test/a.test.ts': `${header}import { readFileSync, writeFileSync } from 'node:fs';
test('a', () => {
  if (process.env.EDIT) writeFileSync('prior.txt', process.env.EDIT);
  expect(process.env.FAIL).toBeUndefined();
  expect(readFileSync('prior.txt', 'utf8')).toBe('prior');
});`,
});

test('強制全件の開始時に古かった依存を実行中に書き換えても、失敗したテストを再試行する', async () => {
  await priorFixture(async (f) => {
    const args = ['run', 'check:affected'];
    expectSuccess(run(f, args, { REIN_FULL: '1' }));
    await write(f, 'prior.txt', 'new');
    commitFixture(f.repo, 'update prior input');
    expectFailure(run(f, args, { REIN_FULL: '1', EDIT: 'prior', FAIL: '1' }));
    git(f.repo, 'restore', 'prior.txt');
    expect(expectFailure(run(f, args, { FAIL: '1' })).output).toContain(bunFailedLine('a'));
  });
});

test('強制全件の失敗では前回だけ読んだ入力も残し、実行中に変わった場合は記録を破棄する', async () => {
  await priorFixture(async (f) => {
    const full = (env = {}) => run(f, ['run', 'check:affected'], { REIN_FULL: '1', ...env });
    const entry = () => {
      const { tests } = readObject(internalRecordFile(f.repo));
      assertObject(tests);
      return tests[bounded];
    };
    expectSuccess(full());
    expectFailure(full({ FAIL: '1' }));
    expect(entry()).toMatchObject({ failed: true, inputs: { 'prior.txt': sha256('prior') } });
    expectFailure(full({ FAIL: '1', EDIT: 'edited' }));
    expect(entry()).toBeUndefined();
  });
});

test('部分実行・全件のaudit・全件失敗は直前の全件成功記録を置き換えない', async () => {
  await configuredFixture(async (f) => {
    const full = () => run(f, ['run', 'check:affected'], { REIN_FULL: '1' });
    const saved = () => readFile(verifiedPath(f.repo), 'utf8');
    await write(f, 'src/input.ts', 'export const value = 2;\n');
    expectSuccess(full());
    const initial = await saved();

    await write(f, 'src/input.ts', 'export const value = 3;\n');
    expect(expectSuccess(affected(f)).output).toContain('quality選択: 1件');
    expect(await saved()).toBe(initial);

    await write(f, 'scripts/collect.ts', files['scripts/collect.ts'] + '\n');
    const audit = expectSuccess(run(f, ['run', 'check:affected', '--audit']));
    expect(audit.output).toContain('quality全件の理由:');
    expect(await saved()).toBe(initial);

    await write(f, 'src/input.ts', 'export const value = 0;\n');
    expect(expectFailure(full()).output).toContain('(fail) a');
    expect(await saved()).toBe(initial);

    await write(f, 'src/input.ts', 'export const value = 4;\n');
    expectSuccess(full());
    expect(await saved()).not.toBe(initial);
  });
});

test('同じ入力を再検査しても、内容が同じ記録とGitの除外設定は書き直さない', async () => {
  await configuredFixture(async (f) => {
    await write(f, 'src/input.ts', 'export const value = 2;\n');
    const full = () => expectSuccess(run(f, ['run', 'check:affected'], { REIN_FULL: '1' }));
    full();
    const records = ['records/records.json', 'records/verified.json', '.gitignore'].map((file) =>
      join(f.repo, '.rein', file),
    );
    const stamp = new Date('2020-01-01T00:00:00Z');
    for (const path of records) {
      await utimes(path, stamp, stamp);
    }
    expect(full().output).toContain('quality選択: 2件');
    expect(expectSuccess(affected(f)).output).toContain('quality選択: 1件');
    for (const path of records) {
      expect((await stat(path)).mtimeMs, path).toBe(stamp.getTime());
    }
    await write(f, 'src/input.ts', 'export const value = 3;\n');
    full();
    expect((await stat(internalRecordFile(f.repo))).mtimeMs).toBeGreaterThan(stamp.getTime());
  });
});

test('Gitのディレクトリへ書けない環境でも、記録を更新して関連選択へ戻り、記録はgitの変更に現れない', async () => {
  await configuredFixture(async (f) => {
    await write(f, 'src/input.ts', 'export const value = 2;\n');
    const gitDir = join(f.repo, '.git');
    await chmod(gitDir, 0o555);
    try {
      const first = expectSuccess(affected(f));
      expect(first.output).toContain('quality選択: 2件');

      const second = expectSuccess(affected(f));
      expect(second.output).toContain('quality選択: 1件');
      expect(git(f.repo, 'status', '--porcelain')).toBe('M src/input.ts');
    } finally {
      await chmod(gitDir, 0o755);
    }
  });
});

const dynamicFiles = {
  ...files,
  'src/old.ts': 'export const value = 1;\n',
  [bounded]: boundedTest,
  'test/b.test.ts': positiveTest,
};

const routedFiles = {
  ...dynamicFiles,
  'src/path.txt': 'old.ts\n',
  'src/route.ts': routeByFileHiddenFromBunChanged,
};

test('依存構造の変更をcommitした古い記録では、部分選択せず変更入力を読むテストも実行する', async () => {
  await installedFixture(routedFiles, async (f) => {
    await write(f, 'src/old.ts', 'export const value = 2;\n');
    expectSuccess(affected(f));
    commitFixture(f.repo, '正常な記録の基点');

    await write(f, 'src/input.ts', 'export const value = 2;\n');
    expectSuccess(affected(f));
    await write(f, 'src/input.ts', 'export const value = 2; // same commit\n');
    const controlNarrowedWithinSameCommit = expectSuccess(affected(f));
    expect(controlNarrowedWithinSameCommit.output).toContain('B_RAN');
    expect(controlNarrowedWithinSameCommit.output).not.toContain('A_RAN');

    await write(f, 'src/path.txt', 'input.ts\n');
    commitFixture(f.repo, '依存構造を変更');
    await write(f, 'src/input.ts', 'export const value = 3;\n');
    expect(git(f.repo, 'diff', '--name-only')).toBe('src/input.ts');
    const control = direct(f, bounded);
    expect(control.code, control.output).toBe(1);
    expect(control.output).toContain('A_RAN');
    expectBothRanAndBoundedFailed(affected(f));
  });
}, 60000);

test('未commitの依存構造で取得した記録を、コード復元後の部分選択に流用しない', async () => {
  await installedFixture(
    { ...dynamicFiles, 'src/route.ts': routeToInputHiddenFromBunChanged },
    async (f) => {
      const head = git(f.repo, 'rev-parse', 'HEAD');
      await write(f, 'src/route.ts', "export { value } from './old.ts';\n");
      const recorded = expectSuccess(affected(f));
      expect(recorded.output).toContain('A_RAN');
      expect(recorded.output).toContain('B_RAN');

      await write(f, 'src/route.ts', routeToInputHiddenFromBunChanged);
      await write(f, 'src/input.ts', 'export const value = 2;\n');
      expectSuccess(direct(f, bounded));
      await write(f, 'src/input.ts', 'export const value = 3;\n');
      expect(git(f.repo, 'rev-parse', 'HEAD'), 'HEADは記録時と同じ').toBe(head);
      expect(
        git(f.repo, 'diff', '--name-only'),
        '記録時だけ存在した依存構造の差分は消えている',
      ).toBe('src/input.ts');
      const failing = direct(f, bounded);
      expect(failing.code, failing.output).toBe(1);
      expectBothRanAndBoundedFailed(affected(f));
    },
  );
}, 60000);

const unrelated = 'test/c.test.ts';
const unrelatedTest = `${header}import { other } from '../src/other.ts';
test('unrelated', () => { console.log('C_RAN'); expect(other).toBeGreaterThan(0); });\n`;
const branchFiles = {
  ...files,
  'src/other.ts': 'export const other = 1;\n',
  'test/a.test.ts': `${header}import { value } from '../src/input.ts';
test('a', () => { console.log('A_RAN'); expect(value).toBeGreaterThan(0); });\n`,
  'test/b.test.ts': `${header}test('b', () => console.log('B_RAN'));\n`,
  [unrelated]: unrelatedTest,
};

const branchFixture = reusableFixture(installedFixture, branchFiles);

function expectBranchChangesSelected(result: ReturnType<typeof run>) {
  expect(result.code, result.output).toBe(0);
  expect(result.output).not.toContain('quality全件の理由:');
  expect(result.output).toContain('A_RAN');
  expect(result.output).toContain('C_RAN');
  expect(result.output).not.toContain('B_RAN');
  expect(result.output).toContain('quality選択: 2件');
}

for (const amend of [false, true]) {
  test(`記録後のcommit${amend ? 'を書き換えた' : 'を作った'}後も変更が届くqualityだけを選ぶ`, async () => {
    await branchFixture(async (f) => {
      git(f.repo, 'checkout', '-b', 'topic');
      await write(f, 'src/input.ts', 'export const value = 2;\n');
      expectSuccess(affected(f));
      commitFixture(f.repo, 'topicの変更');
      await write(f, 'src/other.ts', 'export const other = 2;\n');
      if (amend) {
        expectSuccess(affected(f));
        await write(f, 'src/input.ts', 'export const value = 3;\n');
        git(f.repo, 'add', '-A');
        git(f.repo, 'commit', '--amend', '-m', 'topicの変更を書き換え');
        await write(f, 'src/other.ts', 'export const other = 3;\n');
      }
      expectBranchChangesSelected(affected(f));
    });
  }, 60000);
}

test('ファイルの読み込みで依存先を決める入力を比較元の中身へ戻すと、その入力で記録したテストを選ぶ', async () => {
  await installedFixture(
    {
      ...routedFiles,
      [unrelated]: unrelatedTest,
      'src/other.ts': branchFiles['src/other.ts'],
      'src/old.ts': 'export const value = 5;\n',
    },
    async (f) => {
      await write(f, 'src/path.txt', 'input.ts\n');
      const recorded = expectSuccess(affected(f));
      expect(recorded.output).toContain('A_RAN');

      await write(f, 'src/path.txt', 'old.ts\n');
      await write(f, 'src/other.ts', 'export const other = 2;\n');
      expect(git(f.repo, 'diff', '--name-only')).toBe('src/other.ts');
      const control = direct(f, bounded);
      expect(control.code, control.output).toBe(1);
      const result = affected(f);
      expect(result.output).toContain('A_RAN');
      expect(result.code, result.output).toBe(1);
    },
  );
}, 60000);

test('記録の後に、あるテストだけが読むファイルを比較元の中身へ戻し、ほかのテストが読むファイルを変えると、全件にせずその2つのテストを選ぶ', async () => {
  await branchFixture(async (f) => {
    await write(f, 'src/input.ts', 'export const value = 2;\n');
    expectSuccess(affected(f));

    await write(f, 'src/input.ts', branchFiles['src/input.ts']);
    await write(f, 'src/other.ts', 'export const other = 2;\n');
    expect(git(f.repo, 'diff', '--name-only')).toBe('src/other.ts');
    const result = affected(f);
    expectBranchChangesSelected(result);
    expect(result.output).toContain('依存記録が古いため、1件のqualityを記録なしとして選びます');
  });
}, 60000);

test('記録の後に、どの記録にも無いファイルの変更を比較元へ取り込んでも、次の実行は全件にならない', async () => {
  await branchFixture(async (f) => {
    await write(f, 'src/input.ts', 'export const value = 2;\n');
    expectSuccess(affected(f));
    await write(f, 'README.md', 'readme\n');
    commitFixture(f.repo, 'どの記録にも無いファイル');

    await write(f, 'src/other.ts', 'export const other = 2;\n');
    const result = expectSuccess(affected(f));
    expect(result.output).not.toContain('quality全件の理由:');
    expect(result.output).toContain('C_RAN');
    expect(result.output).not.toContain('A_RAN');
    expect(result.output).not.toContain('B_RAN');
    expect(result.output).toContain('quality選択: 1件');
  });
}, 60000);

for (const { version, body } of [
  {
    version: '4（有効と無効が重複）',
    body: (path: string) =>
      JSON.stringify({ ...readObject(path), invalidated: { 'test/b.test.ts': 'rev' } }),
  },
  {
    version: 2,
    body: '{"version":2,"tests":{"test/a.test.ts":{"basis":"x","files":{"src/input.ts":"y"}}}}\n',
  },
  {
    version: 3,
    body: '{"version":3,"snapshots":{"s":{"basis":"x","comparison":"0123456789abcdef0123456789abcdef01234567","changed":{}}},"tests":{"test/a.test.ts":{"snapshot":"s","files":{"src/input.ts":"y"}}}}\n',
  },
]) {
  test(`version: ${version}の記録のファイルは採用せず、全件にする`, async () => {
    await branchFixture(async (f) => {
      await write(f, 'src/input.ts', 'export const value = 2;\n');
      expectSuccess(affected(f));
      const path = internalRecordFile(f.repo);
      await writeFile(path, typeof body === 'string' ? body : body(path));

      await write(f, 'src/other.ts', 'export const other = 2;\n');
      const result = expectSuccess(affected(f));
      expect(result.output).toContain(`${path} の形が不正なため、記録なしとして扱います`);
      expect(result.output).toContain('A_RAN');
      expect(result.output).toContain('B_RAN');
      expect(result.output).toContain('C_RAN');
    });
  }, 60000);
}

test('パッケージ内の追加は外側の祖先の再帰一覧を無効にする', async () => {
  await fixture({ 'pkg/base.txt': 'base' }, async (top) => {
    const root = join(top.repo, 'pkg');
    const records = await openRecords(root, recordChanges(top, []), [], undefined);
    await writeFile(join(root, 'new.txt'), 'new');
    await records.save(
      new Map([
        ['ancestor.test.ts', { inputs: new Set([top.repo + '\0tree']), failed: false }],
        ['other.test.ts', { inputs: new Set(['base.txt']), failed: false }],
      ]),
      true,
    );
    const { tests } = readObject(internalRecordFile(root));
    assertObject(tests);
    expect(Object.keys(tests)).toEqual(['other.test.ts']);
  });
});

test('依存記録から除くのはReinが生成するディレクトリだけ', () => {
  expect(recordablePath('pkg/.rein/records/records.json', '/')).toBe(false);
  expect(recordablePath('pkg/.rein/mutator/report/mutation.json', '/')).toBe(false);
  expect(recordablePath('pkg/.rein/logs/run.log', '/')).toBe(true);
  expect(recordablePath('pkg/.rein/config.json', '/')).toBe(true);
});

test('setup後の.reinは設定と除外規則だけをGitに残し、設定変更で全qualityを選ぶ', async () => {
  await installedFixture(files, async (f) => {
    expect(git(f.repo, 'ls-files', '.rein')).toBe('.rein/.gitignore\n.rein/config.json');
    await Bun.write(join(f.repo, '.rein/mutator/report/mutation.json'), '{}');
    await Bun.write(join(f.repo, '.rein/logs/run.log'), 'run');
    expectSuccess(run(f, ['run', 'check:affected'], { REIN_FULL: '1' }));
    expect(git(f.repo, 'status', '--porcelain', '--ignored', '.rein')).toBe(
      '!! .rein/logs/\n!! .rein/mutator/\n!! .rein/records/',
    );
    await write(f, '.rein/config.json', files['.rein/config.json'] + '\n');
    const changed = expectSuccess(affected(f));
    expect(changed.output).toContain('全件の入力: .rein/config.json');
    expect(changed.output).toContain('quality選択: 2件');
  });
});

for (const ignore of [undefined, '']) {
  test(`.rein/.gitignoreが${ignore === undefined ? 'なく' : '空であっ'}ても検査が未追跡ファイルを増やさない`, async () => {
    await fixture(
      { ...files, ...(ignore === undefined ? {} : { '.rein/.gitignore': ignore }) },
      async (f) => {
        await write(f, 'src/input.ts', 'export const value = 2;\n');
        expectSuccess(run(f, affectedArgs, { REIN_FULL: '1' }));
        expect(git(f.repo, 'status', '--porcelain')).toBe('M src/input.ts');
        expect(expectSuccess(run(f, affectedArgs)).output).toContain('quality選択: 1件');
      },
    );
  });
}

test('bunfig.toml の lint だけを変えると明示依存と実際に読んだテストだけを選ぶ', async () => {
  const dependencies = [{ inputs: ['bunfig.toml'], tests: ['test/a.test.ts'] }];
  const settings = '[install]\nminimumReleaseAge = 60\n';
  await installedFixture(
    {
      ...files,
      '.rein/config.json': JSON.stringify({ ...config, dependencies }),
      'bunfig.toml': settings,
      'test/reader.test.ts':
        header +
        "import { readFileSync } from 'node:fs'; test('read', () => { readFileSync('bunfig.toml'); console.log('READER_RAN'); });",
    },
    async (f) => {
      expectSuccess(run(f, affectedArgs, { REIN_FULL: '1' }));
      const lint =
        '[lint.rules]\n"no-debugger" = "warn"\n[[lint.overrides]]\nfiles = ["test/*.ts"]\n[lint.overrides.rules]\n"no-debugger" = "off"\n';
      await write(f, 'bunfig.toml', settings + lint);
      const changed = expectSuccess(affected(f)).output;
      expect(changed).toContain('READER_RAN');
      expect(changed).toContain('quality選択: 2件');
      await write(f, 'bunfig.toml', settings.replace('60', '90') + lint);
      expect(expectSuccess(affected(f)).output).toContain('quality選択: 3件');
    },
  );
});

test('bunfig.toml の test 変更や解析失敗では全件成功の記録を使わない', async () => {
  await fixture({ 'bunfig.toml': '[test]\nroot = "tests"', 'a.txt': 'a' }, async (f) => {
    const open = () => openVerified(f.repo, 'bun', recordChanges(f, ['a.txt']));
    open().save();
    expect(open().unchanged.has('a.txt')).toBe(true);
    await write(f, 'bunfig.toml', '[test]\nroot = "other"');
    expect(open().unchanged.size).toBe(0);
    await write(f, 'bunfig.toml', '[lint');
    open().save();
    expect(open().unchanged.size).toBe(0);
  });
});

test('lint だけの bunfig.toml でも追加と削除で全件成功の記録を無効にする', async () => {
  await fixture({ 'a.txt': 'a' }, async (f) => {
    const open = () => openVerified(f.repo, 'bun', recordChanges(f, ['a.txt']));
    open().save();
    expect(open().unchanged.has('a.txt')).toBe(true);
    await write(f, 'bunfig.toml', '[lint.rules]\n"no-debugger" = "warn"\n');
    expect(open().unchanged.size).toBe(0);
    open().save();
    expect(open().unchanged.has('a.txt')).toBe(true);
    await rm(join(f.repo, 'bunfig.toml'));
    expect(open().unchanged.size).toBe(0);
  });
});
