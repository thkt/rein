import { expect, test } from 'bun:test';
import { files, fixture, runSetup as run, setup, snapshot } from './support/rein-batch.ts';
import type { Fixture } from './support/rein-batch.ts';
import { mutatorVersion } from './support/rein-skill.ts';
import { expectSuccess } from './support/command-exit.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

function apply(f: Fixture) {
  return run(f, [setup, 'apply', '--repo', f.repo, '--feedback-command', 'bun run check:affected']);
}

test('applyはAGENTS.mdとCLAUDE.mdが無いrepoで、その2つを作らない', async () => {
  await fixture(files, async (f) => {
    expectSuccess(apply(f));
    const after = await snapshot(f.repo);
    expect(after['AGENTS.md']).toBeUndefined();
    expect(after['CLAUDE.md']).toBeUndefined();
  });
});

test('applyは既存のAGENTS.mdとCLAUDE.mdを変えない', async () => {
  const given = { 'AGENTS.md': '# Project\n', 'CLAUDE.md': '# Claude\n' };
  await fixture({ ...files, ...given }, async (f) => {
    expectSuccess(apply(f));
    expect(await snapshot(f.repo)).toMatchObject(given);
  });
});

test('applyはcheckのscriptが無いrepoでも終了0で終わる', async () => {
  await fixture(
    {
      ...files,
      'package.json': JSON.stringify({
        private: true,
        type: 'module',
        packageManager: 'bun@1.4.4',
        scripts: {},
        devDependencies: { '@mizchi/mutator': mutatorVersion },
      }),
    },
    async (f) => {
      expectSuccess(apply(f));
    },
  );
});
