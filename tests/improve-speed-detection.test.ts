import { useDefaultTimeout } from './support/default-timeout.ts';
import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { files, header, installedFixtureWithModules } from './support/rein-batch.ts';
import type { Fixture } from './support/rein-batch.ts';
import { reusableFixture } from './support/runner-affected.ts';
import { improve, parsed, setScript } from './support/improve-cli.ts';

useDefaultTimeout();

const speedFixture = reusableFixture(installedFixtureWithModules, files);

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
      await speedFixture(async (f) => {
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
      await speedFixture(async (f) => {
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
      await speedFixture(async (f) => {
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
