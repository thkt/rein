import { expect } from 'bun:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';

import { join, relative } from 'node:path';
import { config, files } from './rein-batch.ts';
import type { Fixture } from './rein-batch.ts';
import { isRecord } from './json.ts';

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
};

function isListed(value: unknown): value is Listed {
  return (
    isRecord(value) &&
    typeof value.key === 'string' &&
    typeof value.path === 'string' &&
    typeof value.line === 'number' &&
    typeof value.rule === 'string' &&
    typeof value.original === 'string' &&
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
  '壊す前の実行で、テストが落ちました。落ちたテストは、標準エラーのmutatorの表示（tests fail without mutants）にあります。mutationを使わずに同じテストを実行し、通らなければテストか対象を直してください。通るなら、mutationの計測の下でだけ落ちています。計測は、壊す対象の中の計算を数十倍遅くします。mutationは、テストのファイルに書いたタイムアウトを伸ばしません。時間切れなら、そのテストのタイムアウトを伸ばしてください';
