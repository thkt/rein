import { expect, test } from 'bun:test';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { files, fixture } from './support/rein-batch.ts';
import { diagnosticExamples, fakeGh } from './support/improve.ts';
import { improve } from './support/improve-cli.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

test('診断で保留理由を返す', async () => {
  await fixture(files, async (f) => {
    const gh = await fakeGh(f);
    const cli = (...args: string[]) => improve(f, args, gh.env);

    const { input, first, second } = diagnosticExamples();
    const source = join(f.signalsOutsideRepo, 'source.json');
    const items = join(f.signalsOutsideRepo, 'items.json');

    await writeFile(
      source,
      JSON.stringify({ pullRequests: [{ number: 222 }, { number: 226 }], reverts: [] }),
    );
    await writeFile(items, JSON.stringify(input.prs.map(({ pr }) => ({ issue: input.issue, pr }))));
    const counted = expectSuccess(cli('count', source, '--items', items)).stdout;
    await writeFile(source, counted);
    await writeFile(
      items,
      JSON.stringify({
        ...input,
        prs: [first, { ...second, before: { reason: '元の版を取得不能' } }],
      }),
    );
    const result = expectFailure(cli('diagnose', source, '--items', items));
    const evidence: unknown = JSON.parse(result.stdout);
    expect(evidence).toHaveProperty('report', expect.stringContaining('元の版を取得不能'));
    expect(await gh.calls()).toEqual([]);
  });
});

test('最新のcountを渡せば再集計後の不足を示し、診断は保存しない', async () => {
  await fixture(files, async (f) => {
    const { input } = diagnosticExamples();
    const gh = await fakeGh(f);
    const cli = (...args: string[]) => improve(f, args, gh.env);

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
    const records = () =>
      readdir(join(f.repo, '.git'), { recursive: true }).then((names) => names.toSorted());
    const before = await records();
    const check = () => cli('diagnose', counts, '--items', items);
    await count([222, 226]);
    expect(expectSuccess(check()).stdout).toContain('提案');
    expect(await records()).toEqual(before);
    await count([222, 226, 230]);
    expect(expectFailure(check()).stdout).toContain('#230');
    expect(await records()).toEqual(before);
    expect(await gh.calls()).toEqual([]);
  });
});
