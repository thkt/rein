import { expect, test } from 'bun:test';
import { pre, post, report, reportProjects, definition } from './support/codex.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

test('対象プロジェクトの応答が一意のときだけ判定する', async () => {
  const cwd = process.cwd();
  const trusted = { cwd, hooks: [pre, post], errors: [] };
  const modified = { cwd, hooks: [pre, { ...post, trustStatus: 'modified' }], errors: [] };
  const other = { ...modified, cwd: cwd + '/other' };
  expect((await reportProjects([other, trusted])).ready).toBe(true);
  for (const data of [[other], [trusted, modified], [modified, trusted], [trusted, trusted]]) {
    const result = await reportProjects(data);
    expect(result.ready).toBe(false);
    expect(result.PostToolUse.message).toContain('取得不能');
    expect(result.PostToolUse.message).toContain('再実行');
  }
});

test('所有者の照合には定義ファイル直上のキャッシュを使う', async () => {
  for (const root of [
    '/repo with spaces/rein',
    '/home/plugins/cache/other/tools/1/.codex/plugins/cache/rein/rein/0.9.0',
  ]) {
    const source = definition(root);
    const result = await report([
      { ...pre, ...source },
      { ...post, ...source, trustStatus: 'untrusted' },
    ]);
    expect(result.PreToolUse.ready).toBe(true);
    expect(result.PostToolUse.trustStatus).toBe('untrusted');
    expect(result.PostToolUse.message).toContain('/hooks');
  }
  for (const owner of ['other/rein', 'rein/other']) {
    const source = definition('/plugins/cache/rein/rein/1/.codex/plugins/cache/' + owner + '/1');
    const result = await report([pre, { ...post, ...source }]);
    expect(result.PreToolUse.ready).toBe(true);
    expect(result.PostToolUse.message).toContain('取得不能');
    expect(result.ready).toBe(false);
    expect((await report([pre, post, { ...post, ...source, pluginId: null }])).ready).toBe(true);
  }
});

test('対象の識別情報が不足または矛盾する場合は承認済みの候補が重複しても確定しない', async () => {
  for (const change of [
    { source: 'project' },
    { source: undefined },
    { sourcePath: undefined },
    { pluginId: null },
    { pluginId: null, sourcePath: undefined },
    { pluginId: undefined, command: undefined },
    { matcher: null },
    { handlerType: null },
    { command: undefined },
    { trustStatus: 'modified', pluginId: undefined },
  ]) {
    const candidate = { ...post, ...change };
    for (const hooks of [
      [pre, candidate],
      [pre, candidate, post],
      [post, pre, candidate],
    ]) {
      const result = await report(hooks);
      expect(result.ready, JSON.stringify(change)).toBe(false);
      expect(result.PostToolUse.message).toContain('取得不能');
      expect(result.PreToolUse.ready).toBe(true);
    }
  }
});

test('明確に別のプラグインや別の検査は判定に使わない', async () => {
  for (const change of [
    { pluginId: 'other@rein' },
    { matcher: 'Read', command: undefined },
    { handlerType: 'prompt' },
    { command: 'node /rein/hooks/other.mjs', matcher: undefined },
  ]) {
    const other = { ...pre, ...change, trustStatus: 'modified' };
    expect((await report([other, pre, post])).ready).toBe(true);
    expect((await report([other, post])).PreToolUse.message).toContain('未検出');
  }
});

test('Node.jsを直接使う旧hookはBun版の承認済みとして扱わない', async () => {
  const source = definition('/rein');
  const result = await report([
    pre,
    { ...post, ...source, command: 'node "/rein/src/commit-hook.ts"' },
  ]);
  expect(result.ready).toBe(false);
  expect(result.PreToolUse.ready).toBe(true);
});

test('定義元と異なるコマンドやシェル展開を含むパスは承認の根拠にしない', async () => {
  for (const command of [
    'echo node /rein/src/commit-hook.ts',
    'node /other/src/commit-hook.ts',
    ...['<', '>', '|', ';', '&&', '*'].map(
      (op) => 'bun /rein/other.mjs' + op + '/rein/src/commit-hook.ts',
    ),
  ]) {
    expect((await report([pre, { ...post, command }])).ready, command).toBe(false);
  }
  const expanded = definition('/repo/$DIR/rein');
  expect((await report([pre, { ...post, ...expanded }])).ready).toBe(false);
  expect(
    (
      await report([
        pre,
        { ...post, ...expanded, command: 'node "/repo/$DIR/rein/src/commit-hook.ts"' },
      ])
    ).ready,
  ).toBe(false);
  const spaced = definition('/repo with spaces/rein');
  expect((await report([pre, { ...post, ...spaced }])).ready).toBe(true);
});

test('読取エラーは定義元を共有する検査に適用し、欠落時にも同じ根拠で判定する', async () => {
  const source = definition('/local/plugins/custom');
  const errors = [{ path: '/local/plugins/custom//hooks/./hooks.json', message: 'invalid JSON' }];
  const first = { ...pre, ...source };
  for (const hooks of [[first], [first, { ...post, ...source }]]) {
    const result = await report(hooks, undefined, errors);
    expect(result.ready).toBe(false);
    for (const hook of [result.PreToolUse, result.PostToolUse]) {
      expect(hook.message).toContain('取得不能');
      expect(hook.message).toContain('再実行');
    }
  }
  const exact = await report([first], undefined, [
    { path: source.sourcePath, message: 'invalid JSON' },
  ]);
  expect(exact.PostToolUse.message).toContain('取得不能');
  const noOwner = await report([], undefined, errors);
  expect(noOwner.PostToolUse.message).toContain('取得不能');
  const partial = await report([first, post], undefined, errors);
  expect(partial.PreToolUse.ready).toBe(false);
  expect(partial.PostToolUse.ready).toBe(true);
  const unrelated = [
    { path: '/plugins/cache/other/other/1/hooks/hooks.json', message: 'invalid JSON' },
  ];
  expect((await report([pre, post], undefined, unrelated)).ready).toBe(true);
  expect((await report([], undefined, unrelated)).PostToolUse.message).toContain('未検出');
  expect((await report([], undefined, [{ path: pre.sourcePath }])).PreToolUse.message).toContain(
    '取得不能',
  );
});

test('reinの定義の読取エラーと未導入の応答が矛盾したら再確認を案内する', async () => {
  const plugin = { installed: false, enabled: false };
  const result = await report([], plugin, [{ path: pre.sourcePath, message: 'invalid JSON' }]);
  expect(result.ready).toBe(false);
  for (const hook of [result.PreToolUse, result.PostToolUse]) {
    expect(hook.message).toContain('取得不能');
    expect(hook.message).toContain('再実行');
    expect(hook.message).not.toContain('未導入');
  }
  const other = definition('/plugins/cache/rein/other/1');
  const unrelated = await report([], plugin, [{ path: other.sourcePath, message: 'invalid JSON' }]);
  expect(unrelated.PostToolUse.message).toContain('未導入');
});

test('plugin/list の未導入・無効は検出済みの hook と矛盾しない場合だけ報告する', async () => {
  const errors = [{ path: '/other-plugin/hooks/hooks.json', message: 'invalid JSON' }];
  for (const installed of [false, true]) {
    const plugin = { installed, enabled: false };
    expect((await report([], plugin, errors)).PostToolUse.message).toContain(
      installed ? '無効' : '未導入',
    );
    expect((await report([pre], plugin)).PostToolUse.message).toContain('取得不能');
    expect((await report([post], plugin)).PreToolUse.message).toContain('取得不能');
  }
});

test('有効化と承認状態は独立に報告し、両方を確認できた場合のみ完了とする', async () => {
  for (const enabled of [true, false, undefined]) {
    for (const trustStatus of ['trusted', 'untrusted', 'modified', 'managed', undefined]) {
      const result = await report([{ ...pre, enabled, trustStatus }, post]);
      const ready = enabled === true && trustStatus === 'trusted';
      expect(result.PreToolUse).toMatchObject({
        enabled: enabled ?? null,
        trustStatus: trustStatus ?? null,
        ready,
      });
      expect(result.ready).toBe(ready);
      if (enabled === false) {
        expect(result.PreToolUse.message).toContain('無効');
      }
      if (trustStatus === 'modified' || trustStatus === 'untrusted') {
        expect(result.PreToolUse.message).toContain('/hooks');
      }
    }
  }
});

test('hookが列挙されないときは警告文から原因を断定せず機能設定と定義の確認を案内する', async () => {
  for (const warnings of [[], ['failed to parse plugin hooks config']]) {
    const result = await reportProjects([{ cwd: process.cwd(), hooks: [], warnings, errors: [] }]);
    expect(result.ready).toBe(false);
    expect(result.PostToolUse.message).toContain('未検出');
    expect(result.PostToolUse.message).toContain('features.hooks');
    expect(result.PostToolUse.message).toContain('hooks/hooks.json');
  }
});

test('承認済みの前後両方に成功を表示し、同じ定義の重複は成功扱いしない', async () => {
  const result = await report([pre, post]);
  for (const hook of [result.PreToolUse, result.PostToolUse]) {
    expect(hook).toMatchObject({ ready: true, message: '有効・承認済み' });
  }
  for (const duplicate of [pre, post]) {
    const ambiguous = await report([pre, post, duplicate]);
    expect(ambiguous.ready).toBe(false);
    const hook = duplicate === pre ? ambiguous.PreToolUse : ambiguous.PostToolUse;
    expect(hook).toMatchObject({ ready: false, enabled: null, trustStatus: null });
    expect(hook.message).toContain('取得不能');
  }
});
