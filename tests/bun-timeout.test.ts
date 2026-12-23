import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { envWithoutOuterRecorder, fileFixture } from './support/runner-affected.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

const bunTest = "import { beforeAll, setDefaultTimeout, test } from 'bun:test';\n";
const slowTest = (name: string) => `test('${name}', async () => {\n  await Bun.sleep(300);\n});\n`;

const files = {
  'short.ts': `${bunTest}export function useShortTimeout() {\n  setDefaultTimeout(50);\n}\n`,
  'direct.test.ts': `${bunTest}setDefaultTimeout(50);\n${slowTest('direct-slow')}`,
  'shared-a.test.ts': `${bunTest}import { useShortTimeout } from './short.ts';\nuseShortTimeout();\n${slowTest('shared-a-slow')}`,
  'shared-b.test.ts': `${bunTest}import { useShortTimeout } from './short.ts';\nuseShortTimeout();\n${slowTest('shared-b-slow')}`,
  'plain.test.ts': `${bunTest}${slowTest('plain-slow')}`,
  'own.test.ts': `${bunTest}setDefaultTimeout(50);
test('own-options', { timeout: 2000 }, async () => {
  await Bun.sleep(300);
});
test('own-argument', async () => {
  await Bun.sleep(300);
}, 2000);
`,
  'hook.test.ts': `${bunTest}setDefaultTimeout(5000);
beforeAll(async () => {
  await Bun.sleep(300);
});
test('after-hook', () => {});
`,
};
const shortFiles = ['./direct.test.ts', './shared-a.test.ts', './shared-b.test.ts'];
const shortTests = ['direct-slow', 'shared-a-slow', 'shared-b-slow'];

function bunTestIn(repo: string, args: string[], bunOptions?: string) {
  const env = envWithoutOuterRecorder();
  if (bunOptions !== undefined) {
    env.BUN_OPTIONS = bunOptions;
  }
  const result = spawnSync(process.execPath, ['test', ...args], {
    cwd: repo,
    encoding: 'utf8',
    env,
    timeout: 30_000,
  });
  const output = `${result.stdout}${result.stderr}`;
  expect(result.error, output).toBeUndefined();
  return {
    output,
    failed: Array.from(output.matchAll(/^\(fail\) (\S+) /gm), ([, name]) =>
      String(name),
    ).toSorted(),
    passed: Number(/^ (\d+) pass$/m.exec(output)?.[1]),
  };
}

const runs = [[], ['--isolate'], ['--parallel=2']];

for (const mode of runs) {
  test(`テストのファイルの本体が直接か共有のモジュールの関数でsetDefaultTimeoutを呼ぶと、${mode.join(' ') || '1つのprocess'}で3ファイルを並べても、どのファイルのテストもその値で時間切れになり、呼ばないファイルのテストは既定の値で通る`, async () => {
    await fileFixture(files, async ({ repo }) => {
      const result = bunTestIn(repo, [...mode, ...shortFiles, './plain.test.ts']);
      expect(result.failed, result.output).toEqual(shortTests);
      expect(result.passed, result.output).toBe(1);
    });
  });
}

for (const { name, args, bunOptions } of [
  { name: 'コマンドラインの--timeout=5000', args: ['--timeout=5000'], bunOptions: undefined },
  { name: 'BUN_OPTIONSの--timeout=5000', args: [], bunOptions: '--timeout=5000' },
]) {
  for (const mode of runs) {
    test(`${name}を${mode.join(' ') || '1つのprocess'}で渡しても、テストのファイルの本体のsetDefaultTimeoutの値が優先され、3ファイルのテストが時間切れになる`, async () => {
      await fileFixture(files, async ({ repo }) => {
        const result = bunTestIn(repo, [...args, ...mode, ...shortFiles], bunOptions);
        expect(result.failed, result.output).toEqual(shortTests);
      });
    });
  }
}

test('テストのファイルの本体がsetDefaultTimeout(50)を呼んでも、テストごとに2000を指定したテストは、オプションでも第3引数でも通る', async () => {
  await fileFixture(files, async ({ repo }) => {
    const result = bunTestIn(repo, ['./own.test.ts']);
    expect(result.failed, result.output).toEqual([]);
    expect(result.passed, result.output).toBe(2);
  });
});

test('テストのファイルの本体がsetDefaultTimeout(5000)を呼ぶと、--timeout=50を渡しても、300ミリ秒待つbeforeAllが通る', async () => {
  await fileFixture(files, async ({ repo }) => {
    const result = bunTestIn(repo, ['--timeout=50', './hook.test.ts']);
    expect(result.failed, result.output).toEqual([]);
    expect(result.passed, result.output).toBe(1);
  });
});
