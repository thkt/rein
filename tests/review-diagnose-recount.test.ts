import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { files, installedFixture, run } from './support/rein-batch.ts';
import { diagnosticExamples, fakeGh, readyToRun } from './support/improve.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

test('最新のcountを渡せば再集計後の不足を示し、診断は保存しない', async () => {
  await installedFixture(files, async (f) => {
    const { input } = diagnosticExamples();
    const gh = await fakeGh(f, readyToRun);
    const cli = (...args: string[]) =>
      run(f, [join(import.meta.dir, '../src/runtime.ts'), 'improve', ...args], gh.env);
    expectSuccess(cli('start', 'lint'));
    const source = join(f.signalsOutsideRepo, 'source.json');
    const items = join(f.signalsOutsideRepo, 'items.json');
    const counts = join(f.signalsOutsideRepo, 'counts.json');
    await writeFile(
      source,
      JSON.stringify({ pullRequests: [222, 226, 230].map((number) => ({ number })), reverts: [] }),
    );
    async function count(prs: number[]) {
      await writeFile(items, JSON.stringify(prs.map((pr) => ({ issue: input.issue, pr }))));
      await writeFile(counts, expectSuccess(cli('count', source, '--items', items)).stdout);
      await writeFile(items, JSON.stringify(input));
    }
    const log = join(f.repo, '.git/rein/improve-lint.jsonl');
    const check = () => cli('diagnose', counts, '--items', items);
    await count([222, 226]);
    const initial = await readFile(log, 'utf8');
    await writeFile(items, JSON.stringify([{ issue: input.issue, pr: 222 }]));
    expect(expectSuccess(cli('count', source, '--items', items, '--local')).stdout).toContain(
      '222',
    );
    await writeFile(items, JSON.stringify(input));
    expect(expectSuccess(check()).stdout).toContain('提案');
    expect(await readFile(log, 'utf8')).toBe(initial);
    await count([222, 226, 230]);
    const latest = await readFile(log, 'utf8');
    expect(expectFailure(check()).stdout).toContain('#230');
    expect(await readFile(log, 'utf8')).toBe(latest);
    expect(expectSuccess(cli('body', 'lint')).stdout).not.toContain('提案（全例');
  });
});
