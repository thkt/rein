import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { isRecord } from './support/json.ts';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { files, installedFixture, run } from './support/rein-batch.ts';
import { diagnosticExamples, fakeGh } from './support/improve.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

test('提案と見送りの両雛形で検証記録を案内し、診断で保留理由を返す', async () => {
  await installedFixture(files, async (f) => {
    const gh = await fakeGh(f);
    const cli = (...args: string[]) =>
      run(f, [join(import.meta.dir, '../src/runtime.ts'), 'improve', ...args], gh.env);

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
    const body = (kind: string) => expectSuccess(cli('body', kind)).stdout;
    for (const kind of ['lint', 'report']) {
      const template = body(kind);
      for (const word of [
        '候補ごと',
        '提案',
        '保留',
        '理由',
        '出典',
        '版',
        '位置',
        'コマンド',
        '期待',
        '実際',
        '取得',
        '実行',
      ]) {
        expect(template).toContain(word);
      }
    }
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
    assert(isRecord(evidence) && typeof evidence.report === 'string');
    expect(await gh.calls()).toEqual([]);
  });
});
