import { expect, test } from 'bun:test';
import { files, fixture, runSetup as run, setup, snapshot } from './support/rein-batch.ts';
import type { Fixture } from './support/rein-batch.ts';
import { mutatorVersion, useGeneratedSkill } from './support/rein-skill.ts';
import { expectSuccess } from './support/command-exit.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();
useGeneratedSkill();

function apply(f: Fixture) {
  return run(f, [setup, 'apply', '--repo', f.repo, '--feedback-command', 'bun run check:affected']);
}

function notice(path: string) {
  return `reinはAGENTS.mdへ指示を書かなくなりました。以前の指示は変更しません。要らなければ消してください: ${path}`;
}

const commitAndFinish =
  'コードやテストを変更したら、commitする前と、作業を終える前に`bun run check:feedback`を実行する。失敗したら診断を読んで直し、成功するまで再実行する。assuranceのテストや、影響を判断できない変更では`bun run check`も実行する。`check:feedback`の成功を全体checkの成功として報告しない。';

const legacyInstructions = [
  {
    version: '最初の版',
    line: 'コードやテストを変更したら、作業を終える前に`bun run check:feedback`を実行する。失敗したら診断を読んで直し、成功するまで再実行する。assuranceのテストや、影響を判断できない変更では`bun run check`も実行する。`check:feedback`の成功を全体checkの成功として報告しない。',
  },
  {
    version: 'packageのディレクトリへ移動する版',
    line: '`workspace/`のコードやテストを変更したら、作業を終える前に`cd workspace && bun run check:feedback`を実行する。失敗したら診断を読んで直し、成功するまで再実行する。assuranceのテストや、影響を判断できない変更では`cd workspace && bun run check`も実行する。`check:feedback`の成功を全体checkの成功として報告しない。',
  },
  { version: 'commitの前にも求める版', line: commitAndFinish },
];

function legacyAgents(line: string) {
  return `# Project\n\n## 変更後の確認\n\n${line}\n\n独自の指示\n`;
}

test('applyはAGENTS.mdとCLAUDE.mdが無いrepoで、その2つを作らない', async () => {
  await fixture(files, async (f) => {
    expectSuccess(apply(f));
    const after = await snapshot(f.repo);
    expect(after['AGENTS.md']).toBeUndefined();
    expect(after['CLAUDE.md']).toBeUndefined();
  });
});

test('applyは既存のAGENTS.mdとCLAUDE.mdを変えず、指示の行の無いAGENTS.mdには何も表示しない', async () => {
  const given = { 'AGENTS.md': '# Project\n', 'CLAUDE.md': '# Claude\n' };
  await fixture({ ...files, ...given }, async (f) => {
    const result = expectSuccess(apply(f));
    expect(await snapshot(f.repo)).toMatchObject(given);
    expect(result.stdout).not.toContain('AGENTS.mdへ指示を書かなくなりました');
  });
});

test('applyは旧版の各指示を行番号つきで表示し、AGENTS.mdを変えない', async () => {
  const agents = legacyAgents(legacyInstructions.map(({ line }) => line).join('\n'));
  await fixture({ ...files, 'AGENTS.md': agents }, async (f) => {
    const result = expectSuccess(apply(f));
    for (const [index, { version }] of legacyInstructions.entries()) {
      expect(result.stdout.split('\n'), version).toContain(notice(`AGENTS.md:${index + 5}`));
    }
    expect((await snapshot(f.repo))['AGENTS.md']).toBe(agents);
  });
});

test('apply --updateは以前の版の指示の行を行番号つきで表示し、AGENTS.mdを変えない', async () => {
  const agents = legacyAgents(commitAndFinish);
  await fixture(
    {
      ...files,
      'package.json': JSON.stringify({ packageManager: 'bun@1.4.4' }),
      'AGENTS.md': agents,
    },
    async (f) => {
      const result = expectSuccess(run(f, [setup, 'apply', '--update', '--repo', f.repo]));
      expect(result.stdout.split('\n')).toContain(notice('AGENTS.md:5'));
      expect((await snapshot(f.repo))['AGENTS.md']).toBe(agents);
    },
  );
});

test('applyは作業を終える前にを含まずcheck:feedbackだけを含む行には何も表示しない', async () => {
  const agents = '# Project\n\ncommitする前に`bun run check:feedback`を実行する。\n';
  await fixture({ ...files, 'AGENTS.md': agents }, async (f) => {
    const result = expectSuccess(apply(f));
    expect(result.stdout).not.toContain('AGENTS.mdへ指示を書かなくなりました');
    expect((await snapshot(f.repo))['AGENTS.md']).toBe(agents);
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
