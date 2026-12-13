import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Run } from '../src/command.ts';
import { readConfig } from '../src/config.ts';
import { bunTestCopies, judgeInCopy } from '../src/mutation-copy.ts';
import { commitFixture, fixture, git } from './support/runner-affected.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

test('末尾に空白がある作業ツリーから変更中のファイルを写す', async () => {
  await fixture({ 'input.txt': 'original' }, async (f) => {
    const repo = f.repo + ' ';
    git(f.repo, 'worktree', 'add', '--detach', repo);
    writeFileSync(join(repo, 'input.txt'), 'edited');
    const contents = await bunTestCopies(repo)((copy) =>
      readFile(join(copy.root, 'input.txt'), 'utf8'),
    );
    expect(contents).toBe('edited');
  });
});

const failedReport = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="1" assertions="1" failures="1" skipped="0" time="0.1">
  <testsuite name="tests/a.test.ts" file="tests/a.test.ts" tests="1" assertions="1" failures="1" skipped="0" time="0.1">
    <testcase name="a" classname="a" time="0.1" file="tests/a.test.ts" line="1" assertions="1">
      <failure type="AssertionError" />
    </testcase>
  </testsuite>
</testsuites>
`;

const passed = { code: 0, writesFailedReport: false };
const cases = [
  {
    name: '確かめの実行が成功で返った',
    baselineThenMutatedThenConfirming: [passed, { code: 1, writesFailedReport: true }, passed],
  },
  {
    name: '壊したコードの実行が報告を書かずに失敗で返った',
    baselineThenMutatedThenConfirming: [passed, { code: 1, writesFailedReport: false }],
  },
];

for (const { name, baselineThenMutatedThenConfirming } of cases) {
  test(`${name}直後にSIGTERMが届くと、判定を返さずに取消で終わる`, () =>
    cancelledAfter(baselineThenMutatedThenConfirming));
}

async function cancelledAfter(results: (typeof passed)[]) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'rein-copy-cancel-')));
  try {
    mkdirSync(join(repo, 'src'));
    writeFileSync(join(repo, 'src/a.ts'), 'export const a = 1;\n');
    writeFileSync(
      join(repo, '.rein.json'),
      JSON.stringify({ runner: 'bun', testGlobs: ['tests/*.test.ts'] }),
    );
    git(repo, 'init', '--quiet');
    commitFixture(repo, 'fixture');

    let calls = 0;
    const run: Run = async (argv) => {
      const { code, writesFailedReport } = results[calls++] ?? passed;
      if (writesFailedReport) {
        writeFileSync(argv.at(-1) ?? '', failedReport);
      }
      if (calls === results.length) {
        process.kill(process.pid, 'SIGTERM');
      }
      return { stdout: '', stderr: '', code, signal: null, timedOut: false };
    };

    const judgment = judgeInCopy({
      root: repo,
      config: readConfig(repo),
      run,
      tests: ['tests/a.test.ts'],
      path: 'src/a.ts',
      source: 'export const a = 1;\n',
      mutated: 'export const a = 2;\n',
    });

    const settled = await judgment.then(
      () => 'returned',
      () => 'rejected',
    );
    expect(settled).toBe('rejected');
    expect(calls).toBe(results.length);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}
