import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { header } from './rein-batch.ts';
import type { Fixture } from './rein-batch.ts';
import { baseEnv } from './runner-affected.ts';

export async function fakeGh(f: Fixture) {
  const calls = join(f.signalsOutsideRepo, 'gh-calls.log');
  await writeFile(calls, '');
  const PATH = await fakeCommand(
    f,
    'gh',
    `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(' ') + '\\n');
process.exit(1);`,
  );
  return {
    env: { PATH },
    calls: async () => (await readFile(calls, 'utf8')).split('\n').filter(Boolean),
  };
}

export async function fakeCommand(f: Fixture, name: string, body: string) {
  const bin = join(f.signalsOutsideRepo, 'bin');
  await mkdir(bin, { recursive: true });
  const command = join(bin, name);
  await writeFile(command, `#!${process.execPath}\n${body}`);
  await chmod(command, 0o755);
  return `${bin}:${baseEnv(f).PATH}`;
}

export const bodyHeadings = {
  tests: ['埋めた壊し方', '記録へ足した壊し方', '埋めていない壊し方', '飛ばしたモジュール'],
  lint: [
    '足した規則',
    '元になった指摘',
    '規則を確かめた結果',
    '閾値に届かない候補',
    '表せなかった指摘',
  ],
  review: ['見直した規則', '判断と理由', '変える前と後の診断の件数', '利用者に尋ねたいこと'],
  report: ['見直した規則', '候補', '採らなかった指摘'],
};

export const passingTest = `${header}test('a', () => expect(2).toBe(2));\n`;

export function diagnosticExamples() {
  const issue = '後始末';
  const rule = 'no-unsafe-finally';
  const hit = { rule, path: 'src/a.ts', line: 7, column: 3 };
  function pair(pr: number, revision: string, fix: string) {
    const before = {
      rule,
      source: `https://github.com/o/r/pull/${pr}#discussion_r123`,
      revision,
      path: hit.path,
      start: { line: 7, column: 3 },
      end: { line: 7, column: 15 },
      command: 'oxlint src/a.ts',
      status: 'ok',
      diagnostics: [hit],
    };
    return { pr, before, after: { ...before, revision: fix, diagnostics: [] } };
  }
  const first = pair(222, 'a'.repeat(40), 'b'.repeat(40));
  const second = pair(226, 'c'.repeat(40), 'd'.repeat(40));
  const allowed = { ...first.after, source: '自作', revision: 'e'.repeat(64) };
  const input = { issue, rule, existing: 0, prs: [first, second], valid: [allowed] };
  const counts = { rules: [{ issue, prs: [222, 226] }], candidates: [] };
  return { counts, input, first, second, allowed, hit };
}
