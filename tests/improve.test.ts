import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { diagnosticExamples, fakeCommand, fakeGh } from './support/improve.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { isStringArray } from './support/json.ts';
import { config, files } from './support/rein-batch.ts';
import { commitFixture, git } from './support/runner-affected.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';
import {
  createConfiguredFixture,
  improve,
  parsed,
  setScript,
  startSession,
} from './support/improve-cli.ts';

useDefaultTimeout();

const configuredFixture = createConfiguredFixture();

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

test('引数不足や残った公開オプションで単独検証を開始しない', async () => {
  await configuredFixture(async (f) => {
    const gh = await fakeGh(f);
    for (const args of [
      [],
      ['start'],
      ['start', 'both'],
      ['start', 'tests'],
      ['run', 'lint', '--', 'agent'],
      ['finish', 'tests', '--exit', '0'],
      ['body'],
      ['body', 'both'],
      ['body', 'lint'],
      ['body', 'review'],
      ['body', 'report'],
      ['body', 'tests'],
      ['body', 'tests', '--title', 't'],
      ['ast-grep-init', 'lint'],
      ['ast-grep-init', '--title', 't'],
      ['local', 'tests', '--exit', '0'],
      ['local', 'lint', '--', 'agent'],
      ['close', 'tests'],
      ['constructor'],
      ['body', 'constructor'],
      ['local', 'lint', '--session', 'invalid'],
    ]) {
      const result = expectFailure(improve(f, args, gh.env));
      expect(result.stdout).toBe('');
      expect(result.stderr).not.toContain('improve run');
    }
    expect(await gh.calls()).toEqual([]);
    expect(git(f.repo, 'status', '--porcelain')).toBe('');
  });
});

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

test('先頭のオプション値と -- 以降の引数をそのまま渡す', async () => {
  await configuredFixture(async (f) => {
    await setScript(f, 'check:feedback', 'echo ok');
    await writeFile(join(f.repo, 'run'), '[]');
    await writeFile(join(f.repo, 'history'), JSON.stringify({ pullRequests: [], reverts: [] }));
    const count = expectSuccess(improve(f, ['--items', 'run', 'count', 'history'], {}));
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
    expectFailure(improve(f, ['count', source, '--items', items, '--local'], {}));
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

test('localは作業中の差分を保ち、認証なしで規則診断とrunner別のテスト改善を案内する', async () => {
  await configuredFixture(async (f) => {
    const gh = await fakeGh(f);
    await writeFile(join(f.repo, 'notes'), '作業中');
    const plan = (kind: string, bunTests = false) => {
      const parsedResult = parsed(expectSuccess(improve(f, ['local', kind], gh.env)).stdout);
      const { steps } = parsedResult;
      assert(isStringArray(steps));
      expect(parsedResult.proceed).toBe(true);
      const instructions = steps.join(' ');
      expect(instructions).toContain('local ' + kind);
      expect(instructions.includes('--fault')).toBe(bunTests);
      for (const hint of ['env: process.env', '--audit --explain', '--base HEAD']) {
        expect(instructions.includes(hint)).toBe(bunTests);
      }
      return parsedResult.session;
    };
    expect(plan('lint')).toBeUndefined();
    const session = plan('tests', true);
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
