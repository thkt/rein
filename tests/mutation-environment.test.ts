import { useDefaultTimeout } from './support/default-timeout.ts';
import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { isRecord } from './support/json.ts';
import { cp, mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { header, installedFixtureWithModules } from './support/rein-batch.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { baselineFailureGuide, mutationCommands, mutatorFiles, listed } from './support/mutator.ts';

useDefaultTimeout();

const { mutation } = mutationCommands('bun');
const module = 'src/adult.ts';
const check = (age: string) => `${header}import { adult } from '../${module}';
test('adult', () => expect(adult(${age})).toBe(true));`;

test('external inputs invalidate baseline and mutant judgments without deleting history', async () => {
  await installedFixtureWithModules(
    {
      ...mutatorFiles,
      [module]: 'export const adult = (age: number) => age >= 18;\n',
      'test/a.test.ts': check('Number(process.env.AGE)'),
      'test/b.test.ts': check('30'),
      'test/c.test.ts': check('30'),
    },
    async (f) => {
      const before = join(f.signalsOutsideRepo, 'before.json');
      const execute = (age: string, args: string[] = []) =>
        mutation(f, [module, ...args], { AGE: age });
      const tmp = join(await realpath(f.repo), 'tmp');
      await mkdir(tmp);
      expectSuccess(mutation(f, [module], { AGE: '18', TMPDIR: tmp }));
      await cp(join(f.repo, '.rein-records/mutator/report/mutation.json'), before);
      expect(expectSuccess(execute('18', ['--compare', before])).report).toMatchObject({
        comparison: { retained: 4, lost: [], uncertain: [] },
      });
      const weaker = expectFailure(execute('30', ['--compare', before]));
      expect(weaker.report).toMatchObject({
        comparison: {
          retained: 3,
          lost: [expect.objectContaining({ original: 'age >= 18', replacement: 'age > 18' })],
          uncertain: [],
        },
      });
      const report = weaker.report;
      assert(isRecord(report) && isRecord(report.comparison));
      const lost = report.comparison.lost;
      assert(Array.isArray(lost) && isRecord(lost[0]) && typeof lost[0].key === 'string');
      const key = lost[0].key;
      expect(expectSuccess(execute('18', ['--key', key])).report).toMatchObject({
        verdict: 'killed',
      });
      expect(expectFailure(execute('30', ['--key', key])).report).toMatchObject({
        verdict: 'survived',
      });
      expect(
        listed(expectSuccess(execute('30')).report, 'survived').map((item) => item.key),
      ).toContain(key);
      await writeFile(join(f.repo, 'test/a.test.ts'), check('30'));
      await writeFile(join(f.repo, 'test/b.test.ts'), check('18'));
      expect(expectSuccess(execute('30', ['--compare', before])).report).toMatchObject({
        comparison: { retained: 4, lost: [], uncertain: [] },
      });
      await writeFile(join(f.repo, 'test/a.test.ts'), check('Number(process.env.AGE)'));
      expectSuccess(execute('18'));
      for (const args of [[], ['--compare', before], ['--key', key]]) {
        expect(expectFailure(execute('0', args)).stderr).toContain(baselineFailureGuide);
      }
    },
  );
}, 120000);
