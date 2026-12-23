import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { run } from './support/rein-batch.ts';
import { fileFixture } from './support/runner-affected.ts';
import { diagnosticExamples } from './support/improve.ts';
import { expectFailure } from './support/command-exit.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

for (const label of ['count', '--items'] as const) {
  test(`diagnoseは不正な入力が${label}であることとパス・理由を示す`, async () => {
    await fileFixture({}, async (f) => {
      const { counts, input } = diagnosticExamples();
      const source = join(f.signalsOutsideRepo, 'source.json');
      const items = join(f.signalsOutsideRepo, 'results.json');
      const path = label === 'count' ? source : items;
      const check = (reason: string) => {
        const result = expectFailure(
          run(
            f,
            [
              join(import.meta.dir, '../src/runtime.ts'),
              'improve',
              'diagnose',
              source,
              '--items',
              items,
            ],
            {},
          ),
        );
        expect(result.output).toContain(label);
        expect(result.output).toContain(path);
        expect(result.output).toContain(reason);
        expect(result.output).not.toContain('severity');
      };
      if (label === 'count') {
        await writeFile(items, JSON.stringify(input));
      } else {
        await writeFile(source, JSON.stringify(counts));
      }
      check('ENOENT');
      for (const [data, reason] of [
        ['[', 'JSON'],
        ['{"rules":', 'JSON'],
        ['[]', 'オブジェクト'],
      ] as const) {
        await writeFile(path, data);
        check(reason);
      }
    });
  });
}
