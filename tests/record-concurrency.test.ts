import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { localFailedQuality, openRecords, openVerified, verifiedPath } from '../src/records.ts';
import {
  affectedArgs,
  baseEnv,
  files,
  fixture,
  header,
  installedFixture,
  run,
  type Fixture,
} from './support/rein-batch.ts';
import { git, recordChanges, reusableFixture } from './support/runner-affected.ts';
import { waitFor } from './support/rein-cancellation.ts';
import { expectSuccess, expectFailure } from './support/command-exit.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

const changes = (f: Fixture) => recordChanges(f, ['input.txt']);

async function overlap(
  f: Fixture,
  slowEnv: NodeJS.ProcessEnv,
  fastEnv: NodeJS.ProcessEnv,
  slowFails: boolean,
) {
  const gate = join(f.signalsOutsideRepo, 'ready');
  const child = Bun.spawn([process.execPath, ...affectedArgs], {
    cwd: f.repo,
    env: { ...baseEnv(f), ...slowEnv, GATE: gate },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const output = Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  let fast: string;
  try {
    await waitFor(
      () => existsSync(gate),
      () => '先行プロセスが待機地点に達しません',
    );
    const result = run(f, affectedArgs, fastEnv);
    fast = (slowFails ? expectSuccess(result) : expectFailure(result)).output;
  } finally {
    await writeFile(gate + '.go', 'go');
    await child.exited;
  }
  const slow = (await output).join('');
  expect(child.exitCode, slow).toBe(slowFails ? 1 : 0);
  return { slow, fast };
}

test('先に始めた部分実行が後から保存しても、別プロセスの失敗を次の変更なしで再試行する', async () => {
  await installedFixture(
    {
      ...files,
      'test/a.test.ts': `${header}import { value } from '../src/input.ts';
import { existsSync, writeFileSync } from 'node:fs';
test('a', async () => {
  console.log('A_RAN');
  if (process.env.GATE) {
    writeFileSync(process.env.GATE, 'ready');
    while (!existsSync(process.env.GATE + '.go')) await Bun.sleep(10);
  }
  expect(value).toBeGreaterThan(0);
}, 30000);\n`,
      'test/b.test.ts': `${header}test('b', () => { console.log('B_RAN'); expect(process.env.FAIL_B).toBeUndefined(); });\n`,
    },
    async (f) => {
      expectSuccess(run(f, affectedArgs, { REIN_FULL: '1' }));
      const input = join(f.repo, 'src/input.ts');
      await writeFile(input, 'export const value = 2;\n');
      const log = await overlap(f, {}, { REIN_FULL: '1', FAIL_B: '1' }, false);
      expect(log.fast).toContain('(fail) b');
      expect(localFailedQuality(f.repo, ['test/b.test.ts'])).toEqual(['test/b.test.ts']);
      expect(log.slow).not.toContain('B_RAN');
      await writeFile(input, files['src/input.ts']);
      const retry = expectSuccess(run(f, affectedArgs));
      expect(retry.output).toContain('B_RAN');
      expect(retry.output).not.toContain('A_RAN');
    },
  );
});

const update = (failed: boolean) => new Map([['a', { inputs: new Set(['input.txt']), failed }]]);

test('同じテストの失敗を遅れた成功で消さず、その後の再試行成功で消す', async () => {
  await fixture({ 'input.txt': 'one' }, async (f) => {
    const open = () => openRecords(f.repo, changes(f), ['a'], undefined);
    await writeFile(join(f.repo, 'input.txt'), 'changed');
    const slow = await open();
    const fast = await open();
    await fast.save(update(true), true);
    await slow.save(update(false), true);
    expect(localFailedQuality(f.repo, ['a'])).toEqual(['a']);
    const staleRetry = await open();
    await (await open()).save(update(true), true);
    await staleRetry.save(update(false), true);
    expect(localFailedQuality(f.repo, ['a'])).toEqual(['a']);
    await (await open()).save(update(false), true);
    expect(localFailedQuality(f.repo, ['a'])).toEqual([]);
  });
});

test('借用した失敗は別の実行で確定した手元の成功を上書きしない', async () => {
  await fixture({ 'input.txt': 'one' }, async (f) => {
    const second = { ...f, repo: join(f.repo, '..', 'second') };
    git(f.repo, 'worktree', 'add', '--detach', second.repo);
    const open = (tree = second) =>
      openRecords(tree.repo, recordChanges(tree, []), ['a'], undefined);
    await (await open(f)).save(update(true), true);
    const slow = await open();
    expect(slow.failing.has('a')).toBe(true);
    await (await open()).save(update(false), true);
    await slow.save(new Map(), true);
    const latest = await open();
    expect(latest.previous.has('a')).toBe(true);
    expect(latest.failing.has('a')).toBe(false);
  });
});

test('古い全件成功が後で保存しても新しい確認結果を置き換えない', async () => {
  await fixture({ 'input.txt': 'one' }, async (f) => {
    const open = () => openVerified(f.repo, 'bun', changes(f));
    const completed = open();
    open();
    completed.save();
    expect(open().unchanged.has('input.txt')).toBe(true);
    const old = open();
    await writeFile(join(f.repo, 'input.txt'), 'two');
    const fresh = open();
    fresh.save();
    const path = verifiedPath(f.repo);
    const saved = await readFile(path, 'utf8');
    old.save();
    expect(await readFile(path, 'utf8')).toBe(saved);
    expect(open().unchanged.has('input.txt')).toBe(true);
  });
});

function killAtRename(f: Fixture, name: string, after: boolean) {
  const script = `
    import { mock } from 'bun:test';
    import * as fs from 'node:fs';
    const rename = fs.renameSync;
    mock.module('node:fs', () => ({
      ...fs,
      renameSync(from,to) {
        if (!to.endsWith('/${name}')) return rename(from,to);
        if (${after}) rename(from,to);
        process.kill(process.pid,'SIGKILL');
      }
    }));
    const { openVerified, openRecords } = await import(${JSON.stringify(join(import.meta.dir, '../src/records.ts'))});
    const root = process.cwd();
    const input = ${JSON.stringify(changes(f))};
    const verified = openVerified(root,'bun',input);
    if ('${name}' === 'verified.json') verified.save();
    else {
      const writer = await openRecords(root,input,['a'],verified.start);
      await writer.save(new Map([['a',{inputs:new Set(['input.txt']),failed:true}]]),true);
    }
  `;
  const result = Bun.spawnSync([process.execPath, '--no-env-file', '-e', script], {
    cwd: f.repo,
    env: baseEnv(f),
  });
  expect(result.signalCode, result.stderr.toString()).toBe('SIGKILL');
}

for (const name of ['records.json', 'verified.json']) {
  for (const after of [false, true]) {
    test(`${name}の置換直${after ? '後' : '前'}に強制終了しても一方の完全な記録が残り、次の保存が進む`, async () => {
      await fixture({ 'input.txt': 'base' }, async (f) => {
        const open = () => openVerified(f.repo, 'bun', changes(f));
        const records = () => openRecords(f.repo, changes(f), ['a'], undefined);
        const input = join(f.repo, 'input.txt');
        await writeFile(input, 'one');
        open().save();
        await (await records()).save(update(false), true);
        const path = join(f.repo, '.rein-records', name);
        const original = await readFile(path, 'utf8');
        await writeFile(input, 'intermediate');
        const delayed = open();
        await writeFile(input, 'two');
        killAtRename(f, name, after);
        const content = await readFile(path, 'utf8');
        expect(content !== original).toBe(after);
        expect(() => {
          JSON.parse(content);
        }).not.toThrow();
        if (name === 'records.json') {
          expect(localFailedQuality(f.repo, ['a'])).toEqual(after ? ['a'] : []);
        } else {
          delayed.save();
          expect(await readFile(path, 'utf8')).toBe(content);
          expect(open().unchanged.has('input.txt')).toBe(after);
        }
        await writeFile(input, 'three');
        open().save();
        await (await records()).save(update(false), true);
        expect(open().unchanged.has('input.txt')).toBe(true);
        expect(localFailedQuality(f.repo, ['a'])).toEqual([]);
        expect(existsSync(path + '.tmp')).toBe(false);
      });
    });
  }
}

function writer(f: Fixture, key: string) {
  const gate = join(f.signalsOutsideRepo, key);
  const script = `
    import { openVerified, openRecords } from ${JSON.stringify(join(import.meta.dir, '../src/records.ts'))};
    import { existsSync,writeFileSync } from 'node:fs';
    const root=process.cwd();
    const input=${JSON.stringify(changes(f))};
    const key=${JSON.stringify(key)};
    const gate=${JSON.stringify(gate)};
    const verified=openVerified(root,'bun',{...input,mergeBaseCommit:key});
    const records=await openRecords(root,input,['a','b'],undefined);
    writeFileSync(gate,'ready');
    while(!existsSync(gate+'.go')) await Bun.sleep(5);
    await records.save(new Map([[key,{inputs:new Set(['input.txt']),failed:true}]]),true);
    verified.save();
  `;
  const child = Bun.spawn([process.execPath, '--no-env-file', '-e', script], {
    cwd: f.repo,
    env: baseEnv(f),
    stderr: 'pipe',
    stdout: 'pipe',
  });
  return { child, gate };
}

test('同じ記録を開いた2プロセスが同時に保存しても両方の失敗と新しい全件確認が残る', async () => {
  await fixture({ 'input.txt': 'base' }, async (f) => {
    await writeFile(join(f.repo, 'input.txt'), 'changed');
    const workers = [];
    try {
      for (const key of ['a', 'b']) {
        const worker = writer(f, key);
        workers.push(worker);
        await waitFor(
          () => existsSync(worker.gate),
          () => key + 'の開始を待っています',
        );
      }
      await Promise.all(workers.map(({ gate }) => writeFile(gate + '.go', 'go')));
      for (const { child } of workers) {
        expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
      }
      expect(localFailedQuality(f.repo, ['a', 'b'])).toEqual(['a', 'b']);
      expect(
        openVerified(f.repo, 'bun', { ...changes(f), mergeBaseCommit: 'b' }).unchanged.has(
          'input.txt',
        ),
      ).toBe(true);
    } finally {
      for (const { child } of workers) {
        if (child.exitCode === null) {
          child.kill('SIGKILL');
        }
        await child.exited;
      }
    }
  });
});

const loadFailureFixture = reusableFixture(installedFixture, {
  ...files,
  'test/b.test.ts': `${header}import { existsSync, writeFileSync } from 'node:fs';
if (process.env.GATE) {
  writeFileSync(process.env.GATE, 'ready');
  while (!existsSync(process.env.GATE + '.go')) await Bun.sleep(10);
}
if (process.env.FAIL_LOAD) throw new Error('B_LOAD_ERROR');
test('b', () => console.log('B_RAN'));\n`,
});

for (const stale of [false, true]) {
  for (const failLast of [false, true]) {
    test(`読み込み例外を並行した成功で隠さない（開始時は${stale ? '古い記録' : '記録なし'}、失敗の保存が${failLast ? '後' : '先'}）`, async () => {
      await loadFailureFixture(async (f) => {
        const input = join(f.repo, 'src/input.ts');
        await writeFile(input, 'export const value = 2;\n');
        const pass = { REIN_FULL: '1' };
        const fail = { ...pass, FAIL_LOAD: '1' };
        if (stale) {
          expectSuccess(run(f, affectedArgs, pass));
          await writeFile(join(f.repo, 'bunfig.toml'), '# different basis\n');
        }
        const logs = await overlap(f, failLast ? fail : pass, failLast ? pass : fail, failLast);
        expect(failLast ? logs.slow : logs.fast).toContain('B_LOAD_ERROR');
        await writeFile(input, 'export const value = 3;\n');
        expect(expectSuccess(run(f, affectedArgs)).output).toContain('B_RAN');
        await writeFile(input, 'export const value = 4;\n');
        expect(expectSuccess(run(f, affectedArgs)).output).not.toContain('B_RAN');
      });
    });
  }
}

test('壊れた保存順の管理ファイルは上書きせず、パスと復旧手順を表示する', async () => {
  await installedFixture(files, async (f) => {
    const full = { REIN_FULL: '1' };
    expectSuccess(run(f, affectedArgs, full));
    const path = join(f.repo, '.rein-records', 'writers.sqlite');
    await writeFile(path, 'invalid data');
    const failed = expectFailure(run(f, affectedArgs, full));
    expect(failed.output).toContain(path);
    expect(failed.output).toContain('退避');
    expect(await readFile(path, 'utf8')).toBe('invalid data');
  });
});
