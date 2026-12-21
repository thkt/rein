import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fakeGh } from './support/improve.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { isRecord, isStringArray } from './support/json.ts';
import {
  config,
  files,
  header,
  installedFixture,
  installedFixtureWithModules,
} from './support/rein-batch.ts';
import type { Fixture } from './support/rein-batch.ts';
import { git } from './support/runner-affected.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';
import { createConfiguredFixture, improve, parsed, setScript } from './support/improve-cli.ts';

useDefaultTimeout();

const configuredFixture = createConfiguredFixture();

test('improve measureは空白でつなぐと同名になる別のdescribeを区別する', async () => {
  const file = 'test/a.test.ts';
  const nested =
    header + "import { describe } from 'bun:test'; describe('g', () => test('a', () => {}));";
  await installedFixture({ ...files, [file]: nested }, async (f) => {
    const saved = join(f.signalsOutsideRepo, 'before.ts');
    await writeFile(saved, header + "test('g a', () => {});");
    const result = improve(f, ['measure', file, '--before', saved], {});
    expect(expectFailure(result).stderr).toContain('テスト名');
  });
});

test('improve measureは作業中のテストと退避版を交互に測り、結果の違いを拒否する', async () => {
  await configuredFixture(async (f) => {
    const file = 'test/a.test.ts';
    const saved = join(f.signalsOutsideRepo, 'before.ts');
    const copies = join(f.signalsOutsideRepo, 'copies');
    const record =
      header +
      `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(copies)}, process.cwd() + '\\n');`;
    const changed = record + "test('a', () => expect(2).toBe(2));";
    await writeFile(join(f.repo, file), changed);
    await writeFile(saved, files[file]);
    const measure = () => improve(f, ['measure', file, '--before', saved], {});
    const { tests, runs, beforeMs, afterMs } = parsed(expectSuccess(measure()).stdout);
    expect(tests).toEqual(['a']);
    assert(Array.isArray(runs));
    const samples = runs.map((r: unknown) => {
      assert(isRecord(r) && typeof r.version === 'string' && typeof r.ms === 'number' && r.ms > 0);
      return { version: r.version, ms: r.ms };
    });
    expect(samples.map((r) => r.version)).toEqual([
      'before',
      'after',
      'after',
      'before',
      'before',
      'after',
    ]);
    const median = (version: string) =>
      samples
        .filter((r) => r.version === version)
        .map((r) => r.ms)
        .toSorted((a, b) => a - b)[1];
    expect(beforeMs).toBe(median('before'));
    expect(afterMs).toBe(median('after'));
    expect(await readFile(saved, 'utf8')).toBe(files[file]);
    expectFailure(improve(f, ['measure', file, '--before', file], {}));
    await writeFile(saved, header + "test('removed', () => {});");
    expect(expectFailure(measure()).stderr).toContain('テスト名');
    await writeFile(saved, header + "test('a', () => {}); test.skip('other', () => {});");
    expect(expectFailure(measure()).stderr).toContain('skip');
    await writeFile(saved, record + "test('a', () => expect(1).toBe(2));");
    expectFailure(measure());
    const roots = (await readFile(copies, 'utf8')).trim().split('\n');
    expect(roots.length).toBeGreaterThanOrEqual(4);
    expect(new Set(roots).size).toBe(roots.length);
    expect(roots.filter((root) => existsSync(root))).toEqual([]);
    expect(await readFile(join(f.repo, file), 'utf8')).toBe(changed);
  });
});

test('improve start speedは作業中の差分を保ち、GitHubを使わず計測の前提を確認する', async () => {
  await configuredFixture(async (f) => {
    const gh = await fakeGh(f);
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
    const diff = git(f.repo, 'diff');
    const { steps, proceed } = parsed(expectSuccess(improve(f, ['start', 'speed'], gh.env)).stdout);
    expect(proceed).toBe(true);
    assert(isStringArray(steps));
    expect(steps.length).toBeGreaterThan(0);
    expect(git(f.repo, 'diff')).toBe(diff);
    expect(await gh.calls()).toEqual([]);
    const startSpeed = () => expectFailure(improve(f, ['start', 'speed'], gh.env)).stderr;
    const configure = (options: Partial<typeof config> & { mutation?: boolean }) =>
      writeFile(join(f.repo, '.rein.json'), JSON.stringify({ ...config, ...options }));
    await configure({ runner: 'vitest', bunArgs: [] });
    expect(startSpeed()).toContain('Bunの--explain');
    await configure({ mutation: false });
    expect(startSpeed()).toContain('mutation');
    await configure({});
    await setScript(f, 'check:affected', undefined);
    expect(startSpeed()).toContain('check:affected');
    await setScript(f, 'mutation', undefined);
    expect(startSpeed()).toContain('mutation');
  });
});

test('speedは選定外の期待値の見逃しを以前からの見逃しと区別し、作業中の版を戻す', async () => {
  await installedFixtureWithModules(files, async (f) => {
    const path = 'test/a.test.ts';
    const module = 'src/input.ts';
    const target = join(f.repo, path);
    const plan = join(f.signalsOutsideRepo, 'speed.json');
    await writeFile(join(f.repo, module), 'export function value(n:number){return n + 1;}\n');
    const after =
      header +
      "import { value } from '../src/input.ts'; test('a', () => expect(value(0)).toBe(1));\n";
    const before = after + 'Bun.sleepSync(200);\n';
    await writeFile(target, before);
    const execute = async (text: string) => {
      await writeFile(
        plan,
        JSON.stringify({
          path,
          before,
          after: text,
          modules: [module],
          probes: [],
          faults: [],
          heldOut: [
            { module, from: 'n + 1', to: 'n + 2' },
            { module, from: 'n + 1', to: '1' },
          ],
        }),
      );
      return improve(f, ['speed', plan], {});
    };
    const lost = expectFailure(await execute(after.replace('toBe(1)', 'toBeGreaterThan(0)')));
    expect(parsed(lost.stdout).summary, lost.stderr).toMatchObject({
      faults: [
        { group: 'heldOut', status: 'lost' },
        { group: 'heldOut', status: 'previously-missed' },
      ],
    });

    expect(await readFile(target, 'utf8')).toBe(before);
    const kept = expectSuccess(await execute(after));
    expect(kept.stdout).toContain('detected-again');
    expect(await readFile(target, 'utf8')).toBe(after);
  });
}, 120000);

test('speedは全6組で短縮できない編集を戻し、検査中の別の編集は上書きしない', async () => {
  await installedFixtureWithModules(files, async (f) => {
    const path = 'test/a.test.ts';
    const module = 'src/input.ts';
    const target = join(f.repo, path);
    const plan = join(f.signalsOutsideRepo, 'speed.json');
    await writeFile(join(f.repo, module), 'export function value(n:number){return n + 1;}\n');
    const before =
      header +
      "import { value } from '../src/input.ts'; test('a', () => expect(value(0)).toBe(1));\n";
    await writeFile(target, before);
    await writeFile(
      plan,
      JSON.stringify({
        path,
        before,
        after: before + 'Bun.sleepSync(100);',
        modules: [module],
        probes: [],
        faults: [],
        heldOut: [],
      }),
    );
    const execute = () => expectFailure(improve(f, ['speed', plan], {}));
    const slow = execute();
    expect(slow.stdout, slow.stderr).toContain('短縮が不明確');
    const { events } = parsed(slow.stdout);
    assert(Array.isArray(events));
    const record: unknown = events.find((e: unknown) => isRecord(e) && Array.isArray(e.samples));
    assert(isRecord(record));
    expect(record.samples).toHaveLength(12);
    expect(await readFile(target, 'utf8')).toBe(before);
    await setScript(f, 'check:affected', 'bun conflict.ts');
    await writeFile(
      join(f.repo, 'conflict.ts'),
      "await Bun.write('test/a.test.ts','// human');process.exit(1)",
    );
    const conflict = execute();
    expect(conflict.stdout, conflict.stderr).toContain('復元できない');
    expect(await readFile(target, 'utf8')).toBe('// human');
  });
}, 120000);

test('speedは未計測と準備失敗を採用せず、依存先が変わった故障を見逃しに数えない', async () => {
  await installedFixtureWithModules(files, async (f) => {
    const path = 'test/a.test.ts';
    const module = 'src/input.ts';
    const target = join(f.repo, path);
    const plan = join(f.signalsOutsideRepo, 'speed.json');
    const before = files[path];
    const execute = () => expectFailure(improve(f, ['speed', plan], {}));
    await writeFile(
      plan,
      JSON.stringify({
        path,
        before,
        after: before + '\n',
        modules: [module],
        probes: [],
        faults: [],
        heldOut: [{ module, from: '= 1', to: '= 0' }],
      }),
    );
    const empty = execute();
    expect(empty.stdout, empty.stderr).toContain('変異が未計測');
    expect(await readFile(target, 'utf8')).toBe(before);
    await writeFile(
      join(f.repo, module),
      'function add(n:number){return n + 1;} export const value = 1 * add(0);',
    );
    await setScript(f, 'check:affected', 'bun change.ts');
    await writeFile(join(f.repo, 'change.ts'), "await Bun.write('dependency.txt','changed')");
    const changed = execute();
    expect(parsed(changed.stdout).summary, changed.stderr).toMatchObject({
      faults: [{ group: 'heldOut', status: 'incomparable' }],
    });
    expect(await readFile(target, 'utf8')).toBe(before);
    const configFile = join(f.repo, '.rein.json');
    await writeFile(
      configFile,
      JSON.stringify({
        ...parsed(await readFile(configFile, 'utf8')),
        prepare: ['bun', '-e', 'process.exit(2)'],
      }),
    );
    const failed = execute();
    expect(parsed(failed.stdout)).toMatchObject({ complete: false, original: true, events: [] });
    expect(await readFile(target, 'utf8')).toBe(before);
  });
}, 120000);

async function speedCase(
  f: Fixture,
  before: string,
  after: string,
  options: Record<string, unknown> = {},
) {
  const path = 'test/a.test.ts';
  const target = join(f.repo, path);
  const plan = join(f.signalsOutsideRepo, 'speed.json');
  await writeFile(target, before);
  await writeFile(
    plan,
    JSON.stringify({
      path,
      before,
      after,
      modules: ['src/input.ts'],
      faults: [],
      heldOut: [],
      probes: [],
      ...options,
    }),
  );
  const result = improve(f, ['speed', plan], {});
  return { result, contents: await readFile(target, 'utf8') };
}

for (const strict of [true, false]) {
  test(
    'speedの比較元を型検査後の鍵に揃える strict=' + strict,
    async () => {
      await installedFixtureWithModules(files, async (f) => {
        await writeFile(
          join(f.repo, 'tsconfig.json'),
          JSON.stringify({ compilerOptions: { strict }, include: ['src/input.ts'] }),
        );
        await writeFile(
          join(f.repo, 'src/input.ts'),
          'export function value(n:string | null){if(n !== null) return n.length + 1; return 0;}',
        );
        const after =
          header +
          "import {value} from '../src/input.ts';test('a',()=>{expect(value('ab')).toBe(3);expect(value(null)).toBe(0);});\n";
        const { result, contents } = await speedCase(f, after + 'Bun.sleepSync(300);', after);
        const report = parsed(expectSuccess(result).stdout);
        expect(report.summary).toMatchObject({
          mutations: [{ retained: strict ? 2 : 5, lost: 0, incomparable: 0 }],
        });
        expect(contents).toBe(after);
      });
    },
    120000,
  );
}

for (const scenario of [
  '標準変異だけ見逃し',
  '故障定義なしで依存先変更',
  '未到達の本体を追加',
  '通常監査だけ失敗',
  '子プロセスの出力検査を削除',
]) {
  test(
    'speedは作業中の版を保つ（' + scenario + '）',
    async () => {
      await installedFixtureWithModules(files, async (f) => {
        const module = 'src/input.ts';
        const child = 'scripts/child.ts';
        await writeFile(
          join(f.repo, module),
          "export function value(n:number){return n + 1;} export const marker='ok';",
        );
        const original =
          header +
          "import {value,marker} from '../src/input.ts';test('a',()=>{expect(value(0)).toBe(1);expect(marker).toBe('ok');});\n";
        let normal = original;
        let after = original;
        const options: Record<string, unknown> = {};
        if (scenario === '標準変異だけ見逃し') {
          after = original.replace('expect(value(0)).toBe(1);', 'value(0);');
          options.heldOut = [{ module, from: "marker='ok'", to: "marker='bad'" }];
        }
        if (scenario === '故障定義なしで依存先変更') {
          await setScript(f, 'check:affected', 'bun change.ts');
          await writeFile(join(f.repo, 'change.ts'), "await Bun.write('dependency.txt','changed')");
        }
        if (scenario === '未到達の本体を追加') {
          await writeFile(
            join(f.repo, 'src/unused.ts'),
            'export function unused(n:number){return n - 1;}',
          );
          options.modules = [module, 'src/unused.ts'];
        }
        if (scenario === '通常監査だけ失敗') {
          await setScript(f, 'check:affected', 'bun audit.ts');
          await writeFile(join(f.repo, 'audit.ts'), 'process.exit(7)');
        }
        if (scenario === '子プロセスの出力検査を削除') {
          await writeFile(join(f.repo, child), 'console.log(JSON.stringify({x:1}))');
          normal +=
            "test('child',()=>{const r=Bun.spawnSync([process.execPath,'scripts/child.ts']);expect(JSON.parse(r.stdout.toString()).x).toBe(1);});\n";
          after = normal.replace(
            'expect(JSON.parse(r.stdout.toString()).x).toBe(1)',
            'expect(r.exitCode).toBe(0)',
          );
          options.probes = [[child]];
        }
        const before = normal + 'Bun.sleepSync(250);';
        const { result, contents } = await speedCase(f, before, after, options);
        const report = parsed(expectFailure(result).stdout);
        expect(contents).toBe(before);
        if (scenario === '標準変異だけ見逃し') {
          expect(report.summary).toMatchObject({
            mutations: [{ incomparable: 0 }],
            faults: [{ status: 'detected-again' }],
          });
          expect(report.reason).toContain('src/input.ts lost');
        } else if (scenario === '故障定義なしで依存先変更') {
          expect(report.reason).toContain('比較条件が変わりました');
        } else if (scenario === '未到達の本体を追加') {
          expect(report.reason).toContain('検出済みの故障がない本体');
        } else if (scenario === '通常監査だけ失敗') {
          expect(report.reason).toBe('通常検査が失敗しました');
        } else {
          expect(report.events).toContainEqual(
            expect.objectContaining({ label: 'after probe0', status: 'incomparable' }),
          );
        }
      });
    },
    120000,
  );
}

for (const change of ['鍵の差し替え', '判定不能']) {
  test(
    'speedは比較件数が同じでも' + change + 'なら復元する',
    async () => {
      await installedFixtureWithModules(files, async (f) => {
        await writeFile(
          join(f.repo, 'src/input.ts'),
          'export function value(n:number){return n + 1;}',
        );
        const runtime = join(import.meta.dir, '../src/runtime.ts');
        await writeFile(
          join(f.repo, 'scan.ts'),
          `
 const result=Bun.spawnSync([process.execPath,${JSON.stringify(runtime)},'mutation',...process.argv.slice(2)]);
 const report=JSON.parse(result.stdout.toString());
 if(report.comparison){
   ${change === '鍵の差し替え' ? "report.killed[0].key='different';" : "report.comparison.retained--;report.comparison.uncertain.push({...report.killed.pop(),status:'Timeout'});"}
 }
 console.log(JSON.stringify(report));
 process.exit(result.exitCode);
 `,
        );
        await setScript(f, 'mutation', 'bun scan.ts');
        const after =
          header +
          "import {value} from '../src/input.ts';test('a',()=>expect(value(0)).toBe(1));\n";
        const before = after + 'Bun.sleepSync(250);';
        const { result, contents } = await speedCase(f, before, after);
        const report = parsed(expectFailure(result).stdout);
        expect(report.reason).toContain(
          change === '鍵の差し替え'
            ? '型検査後の変異の鍵が一致しません'
            : 'src/input.ts incomparable',
        );
        expect(contents).toBe(before);
      });
    },
    120000,
  );
}
