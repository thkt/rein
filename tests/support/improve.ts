import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isStringArray } from './json.ts';
import { header } from './rein-batch.ts';
import type { Fixture } from './rein-batch.ts';
import { baseEnv, git } from './runner-affected.ts';

type Responses = Record<string, string | { status: number; stderr: string }>;

export const authenticated = { 'auth status': '' };
export const defaultBranchIsMain = { 'repo view --json defaultBranchRef': 'main\n' };

export async function fakeGh(f: Fixture, responses: Responses) {
  const calls = join(f.signalsOutsideRepo, 'gh-calls.log');
  const answers = join(f.signalsOutsideRepo, 'gh-responses.json');
  await writeFile(calls, '');
  await writeFile(answers, JSON.stringify(responses));
  const PATH = await fakeCommand(
    f,
    'gh',
    `import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2).join(' ');
appendFileSync(${JSON.stringify(calls)}, args + '\\n');
const responses = JSON.parse(readFileSync(${JSON.stringify(answers)}, 'utf8'));
const prefix = Object.keys(responses)
  .filter((candidate) => args.startsWith(candidate))
  .sort((a, b) => b.length - a.length)[0];
if (prefix === undefined) {
  console.error('fakeのghが知らない呼び出し: ' + args);
  process.exit(1);
}
const response = responses[prefix];
if (typeof response === 'string') {
  process.stdout.write(response);
} else {
  console.error(response.stderr);
  process.exit(response.status);
}
`,
  );
  return {
    env: {
      PATH,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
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

export function addOrigin(f: Fixture) {
  const origin = join(f.signalsOutsideRepo, 'origin.git');
  git(f.signalsOutsideRepo, 'init', '--bare', '-b', 'main', origin);
  git(f.repo, 'remote', 'add', 'origin', origin);
  git(f.repo, 'push', 'origin', 'main');
  return origin;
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

export function filledBody(headings: string[]) {
  return headings.map((heading) => `## ${heading}\n\nなし\n`).join('\n');
}

export const passingTest = `${header}test('a', () => expect(2).toBe(2));\n`;

export const readyToRun = {
  ...defaultBranchIsMain,
  ...authenticated,
  'pr list --state open': '[]',
};

export async function fakeAgent(f: Fixture) {
  const log = join(f.signalsOutsideRepo, 'agent-args.json');
  await fakeCommand(
    f,
    'agent',
    `import { writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));
for (const args of JSON.parse(process.env.AGENT_FINISH ?? '[]')) {
  spawnSync(process.execPath, [${JSON.stringify(join(import.meta.dir, '../../src/runtime.ts'))}, 'improve', 'finish', ...args], {
    encoding: 'utf8',
  });
}
process.stdout.write(process.env.AGENT_OUTPUT ?? '');
process.exit(Number(process.env.AGENT_EXIT ?? 0));
`,
  );
  return {
    args: async (): Promise<unknown[]> => {
      const args: unknown = JSON.parse(await readFile(log, 'utf8'));
      assert(isStringArray(args));
      return args;
    },
    log,
  };
}

export const finishing = (...calls: string[][]) => JSON.stringify(calls);

export function resultFile(f: Fixture) {
  return join(f.repo, '.git/rein/improve-result.json');
}

export async function reportFile(f: Fixture, text = filledBody(bodyHeadings.report)) {
  const path = join(f.signalsOutsideRepo, 'report.md');
  await writeFile(path, text);
  return path;
}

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
