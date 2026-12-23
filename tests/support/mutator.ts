import { expect } from 'bun:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { rm } from 'node:fs/promises';
import { expectFailure, expectSuccess } from './command-exit.ts';
import { alive, waitFor } from './rein-cancellation.ts';
import { run, config, files, header, installedFixtureWithModules } from './rein-batch.ts';
import type { Fixture } from './rein-batch.ts';
import { isRecord } from './json.ts';
import { vitestHeader } from './vitest.ts';

export const mutatorConfig = {
  ...config,
  bunWorkers: 1,
};

export const mutatorFiles = {
  ...files,
  '.gitignore': 'node_modules\n',
  '.rein.json': JSON.stringify(mutatorConfig),
};

export function parseReport(stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    return undefined;
  }
}

type Listed = {
  key: string;
  path: string;
  line: number;
  rule: string;
  original: string;
  replacement: string;
  childProcess?: true;
};

function isListed(value: unknown): value is Listed {
  return (
    isRecord(value) &&
    typeof value.key === 'string' &&
    typeof value.path === 'string' &&
    typeof value.line === 'number' &&
    typeof value.rule === 'string' &&
    typeof value.original === 'string' &&
    (value.childProcess === undefined || value.childProcess === true) &&
    typeof value.replacement === 'string'
  );
}

export function listed(report: unknown, name: 'survived' | 'uncovered' | 'timedOut' | 'errors') {
  assert(isRecord(report), 'mutationの標準出力がJSONのオブジェクトではありません');
  const value = report[name];
  assert(Array.isArray(value) && value.every(isListed), `${name}の要素の形が違います`);
  return value;
}

export function withoutKeys(items: Listed[]) {
  return items.map(({ key: _key, ...rest }) => rest);
}

export function keyOf(items: Listed[], original: string, replacement: string) {
  const found = items.find(
    (item) => item.original === original && item.replacement === replacement,
  );
  expect(found, `${original} -> ${replacement}`).toBeDefined();
  return found?.key ?? '';
}

export function prepareCount(f: Fixture) {
  const log = join(f.signalsOutsideRepo, 'prepare.log');
  return existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0;
}

export const narrowingItem = {
  path: 'src/rules.ts',
  line: 2,
  rule: 'ConditionalExpression',
  original: "typeof value !== 'string'",
  replacement: 'false',
};

export function leavingTest(testHeader: string, moduleImport: string, check: string) {
  return `${testHeader}import { appendFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
${moduleImport}
test('left', () => {
  appendFileSync(process.env.LEFT_LOG ?? '/dev/null', \`\${mkdtempSync(join(tmpdir(), 'left-'))}\\n\`);
  ${check};
});
`;
}

export function leftLog(f: Fixture) {
  return join(f.signalsOutsideRepo, 'left.log');
}

export function leftLocations(f: Fixture) {
  const log = leftLog(f);
  const paths = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
  return new Set(
    paths.map((path) =>
      relative(f.runnerTmpdirOutsideRepo, path)
        .split('/')
        .map((part) => part.replace(/^(left-|rein-tmp-|rein-mutation-).+$/, '$1'))
        .join('/'),
    ),
  );
}

export function temporaryEntries(f: Fixture, prefixes: string[]) {
  return readdirSync(f.runnerTmpdirOutsideRepo).filter((name) =>
    prefixes.some((prefix) => name.startsWith(prefix)),
  );
}

export const baselineFailureGuide =
  '壊す前の実行で、テストが落ちました。落ちたテストは、標準エラーのmutatorの表示（tests fail without mutants）にあります。mutationを使わずに同じテストを実行すると、通常の実行でも落ちるかを確認できます。通常は通っても、計測で処理が遅くなり、時間切れになることがあります。mutationは、テストのファイルに書いたタイムアウトを伸ばしません。';

export function baselineFile(f: Fixture) {
  return join(f.repo, '.rein-records/mutator/copy-baseline.json');
}

export function copiesLeft(f: Fixture) {
  return temporaryEntries(f, ['rein-mutation-']);
}

function mutation(f: Fixture, args: string[], env: NodeJS.ProcessEnv = {}) {
  const command = [
    '--no-env-file',
    join(import.meta.dir, '../../src/runtime.ts'),
    'mutation',
    ...args,
  ];
  const result = run(
    f,
    command,
    { PREPARE_LOG: join(f.signalsOutsideRepo, 'prepare.log'), ...env },
    120000,
  );
  return { ...result, report: parseReport(result.stdout) };
}

function keyReport(
  f: Fixture,
  module: string,
  key: string,
  env: NodeJS.ProcessEnv = {},
  extra: string[] = [],
) {
  const result = mutation(f, [module, '--key', key, ...extra], env);
  assert(isRecord(result.report), result.output);
  return { ...result, report: result.report };
}

export function mutationCommands(runtime: 'bun' | 'node') {
  const bun = runtime === 'bun';
  async function expectChildTimeout(base: Record<string, string>) {
    const testHeader = bun
      ? header
      : vitestHeader + "import { spawn } from 'node:child_process';\n";
    const spawnChild = bun
      ? "Bun.spawn([process.execPath, 'src/cli.ts', done]);"
      : "spawn(process.execPath, ['--experimental-strip-types', 'src/cli.ts', done]);";
    await installedFixtureWithModules(
      {
        ...base,
        'src/countdown.ts':
          'export function countdown(n: number) {\n  while (n > 0) {\n    n--;\n  }\n  return n;\n}\n',
        'src/cli.ts': `import { appendFileSync, writeFileSync } from 'node:fs';
import { countdown } from './countdown.ts';
appendFileSync(process.env.PID_LOG ?? '/dev/null', \`\${process.pid}\\n\`);
writeFileSync(process.argv[2] ?? '', String(countdown(3)));
`,
        'test/cli.test.ts': `${testHeader}import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
test('cli', () => {
  appendFileSync(process.env.PID_LOG ?? '/dev/null', \`\${process.pid}\\n\`);
  const done = join(tmpdir(), \`done-\${process.pid}\`);
  ${spawnChild}
  let written = '';
  while (written === '') {
    written = existsSync(done) ? readFileSync(done, 'utf8') : '';
  }
  expect(written).toBe('0');
});
`,
      },
      async (f) => {
        const pidLog = join(f.signalsOutsideRepo, 'pids.log');
        const list = expectSuccess(mutation(f, ['src/countdown.ts']));
        const items = [...listed(list.report, 'survived'), ...listed(list.report, 'uncovered')];
        const loop = keyOf(items, 'n--', 'n++');
        await rm(pidLog, { force: true });
        const result = expectFailure(keyReport(f, 'src/countdown.ts', loop, { PID_LOG: pidLog }));
        expect(String(result.report.unobserved)).toContain('時間の上限');
        const pids = readFileSync(pidLog, 'utf8').split('\n').filter(Boolean).map(Number);
        expect(pids.length).toBeGreaterThanOrEqual(4);
        await waitFor(
          () => pids.every((pid) => !alive(pid)),
          () => `時間の上限の後も動いているプロセス: ${pids.filter(alive).join(', ')}`,
        );
        expect(copiesLeft(f)).toEqual([]);
      },
    );
  }

  return { mutation, keyReport, expectChildTimeout };
}
