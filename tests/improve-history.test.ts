import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { fingerprint, preservedVersion } from '../src/verification-versions.ts';
import { existsSync } from 'node:fs';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fakeGh, passingTest } from './support/improve.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { files } from './support/rein-batch.ts';
import type { Fixture } from './support/rein-batch.ts';
import { commitFixture } from './support/runner-affected.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';
import {
  createConfiguredFixture,
  improve,
  parsed,
  setScript,
  startSession,
  aTest,
  bTest,
} from './support/improve-cli.ts';

useDefaultTimeout();

const configuredFixture = createConfiguredFixture();

test('improve body testsは空の検証記録でも見出しを順に出し、ghに接続しない', async () => {
  await configuredFixture(async (f) => {
    const gh = await fakeGh(f);
    const result = expectSuccess(improve(f, ['body', 'tests', ...startSession(f)], gh.env));
    expect(result.stdout.match(/^## .+$/gm)).toEqual([
      '## 埋めた壊し方',
      '## 記録へ足した壊し方',
      '## 埋めていない壊し方',
      '## 飛ばしたモジュール',
    ]);
    expect(await gh.calls()).toEqual([]);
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
