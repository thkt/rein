import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { delimiter, join, relative } from 'node:path';
import * as api from 'rein';
import { config, files, fixture, header, linkModules, run } from './support/rein-batch.ts';
import { mutationCommands, keyOf } from './support/mutator.ts';
import { git } from './support/runner-affected.ts';
import { vitestConfig, vitestHeader, vitestModules } from './support/vitest.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

const module = 'src/adult.ts';
const source = 'export const adult = (age: number) => age >= 18;\n';
const prepare = [process.execPath, 'scripts/prepare-api.ts'];

for (const runtime of ['bun', 'node'] as const) {
  const bun = runtime === 'bun';
  const { mutation } = mutationCommands(runtime);
  const check = (
    age: number,
  ) => `${bun ? header : vitestHeader}import { adult } from '../src/adult.ts';
test('adult', () => expect(adult(${age})).toBe(true));`;
  test(`${runtime}で親の依存は同じGitのworkspaceからだけ利用できる`, async () => {
    const project = {
      ...files,
      '.rein.json': JSON.stringify(bun ? config : vitestConfig(config)),
      'test/a.test.ts': check(30),
      'test/b.test.ts': check(30),
      [module]: source,
    };
    const nested = Object.fromEntries(
      Object.entries(project).map(([path, body]) => [`workspace/${path}`, body]),
    );
    await fixture(nested, async (parent) => {
      await linkModules(parent.repo);
      const root = join(parent.repo, 'workspace');
      const verify = () => api.verifyMutation({ root, module });
      const cli = () => mutation({ ...parent, repo: root }, [module]);
      const report = await verify();
      expect(report.survived.length).toBeGreaterThan(0);
      assert.deepEqual(report, expectSuccess(cli()).report);
      git(root, 'init', '-b', 'main');
      const expectMissing = async (name: string) => {
        const result = cli();
        await assert.rejects(verify(), { message: new RegExp(name) });
        expect(expectFailure(result).stderr).toContain(name);
      };
      await expectMissing('@mizchi/mutator');
      if (!bun) {
        const scope = join(root, 'node_modules/@mizchi');
        await mkdir(scope, { recursive: true });
        await symlink(join(vitestModules, '@mizchi/mutator'), join(scope, 'mutator'));
        await expectMissing('vitest');
        await writeFile(
          join(root, '.rein.json'),
          JSON.stringify({ runner: 'vitest', testGlobs: config.testGlobs }),
        );
        await expectMissing('vitest');
      }
    });
  }, 180000);

  test(`${runtime}でverifyMutationは別のrepoを準備し、失敗の前後もCLIと同じ壊し方を判定する`, async () => {
    expect(Object.keys(api)).toEqual(['verifyMutation']);
    const cwd = process.cwd();
    const exitCode = process.exitCode;
    await fixture(
      {
        ...files,
        '.rein.json': JSON.stringify({ ...(bun ? config : vitestConfig(config)), prepare }),
        'scripts/prepare-api.ts': "await Bun.write('prepared', process.cwd());",
        'test/a.test.ts': check(30),
        'test/b.test.ts': check(30),
        [module]: source,
      },
      async (f) => {
        const target = { root: relative(cwd, f.repo), module };
        const verify = () => api.verifyMutation(target);
        await assert.rejects(verify(), /@mizchi\/mutator/);
        await linkModules(f.repo);
        const report = await verify();
        expect(readFileSync(join(f.repo, 'prepared'), 'utf8')).toBe(f.repo);
        expect(existsSync(join(f.repo, '.rein-records/mutator/report/mutation.json'))).toBe(true);
        assert.deepEqual(report, expectSuccess(mutation(f, [module])).report);
        const key = keyOf(report.survived, 'age >= 18', 'age > 18');
        const recheck = () => api.verifyMutation({ ...target, key });
        const cli = () => mutation(f, [module, '--key', key]);
        assert.deepEqual(await recheck(), expectFailure(cli()).report);
        await assert.rejects(api.verifyMutation({ ...target, key: 'missing' }), /鍵/);
        const file = join(f.repo, 'test/a.test.ts');
        await writeFile(file, check(1));
        await assert.rejects(recheck(), /壊す前/);
        expect(process.cwd()).toBe(cwd);
        expect(process.exitCode).toBe(exitCode);
        await writeFile(file, check(18));
        const caught = await recheck();
        expect(caught.verdict).toBe('killed');
        assert.deepEqual(caught, expectSuccess(cli()).report);
        expect(readFileSync(join(f.repo, module), 'utf8')).toBe(source);
        expect(process.cwd()).toBe(cwd);
        expect(process.exitCode).toBe(exitCode);
      },
    );
  }, 180000);
}

test('verifyMutationは呼び出し元のBUN_OPTIONSを変更せず、収集・準備・テストに渡さない', async () => {
  await fixture(
    {
      ...files,
      '.rein.json': JSON.stringify({
        ...config,
        prepare,
        bunArgs: ['--preload=./scripts/target.ts'],
      }),
      'scripts/prepare-api.ts': "await Bun.write('prepared', process.cwd());",
      'scripts/target.ts': "Reflect.set(globalThis, 'target', true);",
      'tsconfig.json': JSON.stringify({ include: ['src/**'] }),
      'test/a.test.ts': `${header}import { adult } from '../src/adult.ts';
test('adult', () => {
  expect(Reflect.get(globalThis, 'target')).toBe(true);
  expect(Reflect.get(globalThis, 'caller')).toBeUndefined();
  expect(adult(30)).toBe(true);
});`,
      [module]: source,
    },
    async (f) => {
      await linkModules(f.repo);
      const log = join(f.signalsOutsideRepo, 'preloaded');
      const hook = join(f.signalsOutsideRepo, 'caller.ts');
      await writeFile(
        hook,
        `Reflect.set(globalThis, 'caller', true); await Bun.write(${JSON.stringify(log)}, process.cwd());`,
      );
      const options = '--preload=' + hook;
      const script = `import { verifyMutation } from ${JSON.stringify(import.meta.resolve('rein'))};
process.env.BUN_OPTIONS = ${JSON.stringify(options)};
const report = await verifyMutation({ root: ${JSON.stringify(f.repo)}, module: ${JSON.stringify(module)} });
console.log(JSON.stringify([process.env.BUN_OPTIONS, report.survived.length > 0]));`;
      const result = expectSuccess(
        run({ ...f, repo: f.signalsOutsideRepo }, ['-e', script], {}, 120000),
      );
      expect(JSON.parse(result.stdout)).toEqual([options, true]);
      expect(existsSync(log)).toBe(false);
      expect(readFileSync(join(f.repo, 'prepared'), 'utf8')).toBe(f.repo);
      const { mutation } = mutationCommands('bun');
      await writeFile(
        join(f.repo, 'test/a.test.ts'),
        `${header}import { adult } from '../src/adult.ts';
test('CLI', () => {
  expect(Reflect.get(globalThis, 'caller')).toBe(true);
  expect(adult(18)).toBe(true);
});`,
      );
      expectSuccess(mutation(f, [module], { BUN_OPTIONS: options }));
      expect(readFileSync(log, 'utf8')).toBe(f.repo);
    },
  );
}, 180000);

for (const scenario of ['同名のコマンド', '呼び出し元だけのコマンド', 'NODE_OPTIONS']) {
  test(`verifyMutationは${scenario}をVitestの対象から分離する`, async () => {
    const command = 'rein-prepare-local';
    const missing = scenario === '呼び出し元だけのコマンド';
    const optionsOnly = scenario === 'NODE_OPTIONS';
    await fixture(
      {
        ...files,
        '.rein.json': JSON.stringify({
          ...vitestConfig(config),
          prepare: optionsOnly ? ['node', '--version'] : [command],
        }),
        'test/a.test.ts': `${vitestHeader}import { adult } from '../src/adult.ts';
test('adult', () => expect(adult(30)).toBe(true));`,
        'test/b.test.ts': `${vitestHeader}test('b', () => expect(1).toBe(1));`,
        [module]: source,
      },
      async (f) => {
        const caller = f.signalsOutsideRepo;
        const bin = join(caller, 'node_modules/.bin');
        const local = join(f.repo, 'node_modules/.bin');
        await mkdir(bin, { recursive: true });
        await mkdir(local, { recursive: true });
        for (const name of ['@mizchi', 'vitest']) {
          await symlink(join(vitestModules, name), join(f.repo, 'node_modules', name));
        }
        await writeFile(join(bin, command), '#!/bin/sh\necho caller > prepared\n', { mode: 0o755 });
        if (!missing && !optionsOnly) {
          await writeFile(join(local, command), '#!/bin/sh\necho target > prepared\n', {
            mode: 0o755,
          });
        }
        const hook = join(caller, 'caller.cjs');
        const mark = join(caller, 'node-executed');
        await writeFile(
          hook,
          `require('node:fs').writeFileSync(${JSON.stringify(mark)}, 'loaded');`,
        );
        const script = `import assert from 'node:assert/strict';
import { verifyMutation } from ${JSON.stringify(import.meta.resolve('rein'))};
const { PATH, NODE_OPTIONS } = process.env;
const verify = () => verifyMutation({ root: ${JSON.stringify(f.repo)}, module: ${JSON.stringify(module)} });
if (${missing}) {
  await assert.rejects(verify());
} else {
  assert((await verify()).survived.length > 0);
}
assert.equal(process.env.PATH, PATH);
assert.equal(process.env.NODE_OPTIONS, NODE_OPTIONS);`;
        const result = run(
          { ...f, repo: caller },
          ['-e', script],
          {
            PATH: [bin, process.env.PATH].join(delimiter),
            NODE_OPTIONS: '--require=' + hook,
          },
          120000,
        );
        const prepared = join(f.repo, 'prepared');
        if (missing) {
          expect(existsSync(prepared)).toBe(false);
          expect(result.stderr).toMatch(/rein未完了: .*rein-prepare-local/);
        } else if (!optionsOnly) {
          expect(readFileSync(prepared, 'utf8')).toBe('target\n');
        }
        expect(existsSync(mark)).toBe(false);
        expectSuccess(result);
      },
    );
  }, 180000);
}
