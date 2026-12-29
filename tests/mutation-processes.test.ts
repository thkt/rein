import { useDefaultTimeout } from './support/default-timeout.ts';
import { expect, test } from 'bun:test';
import { verifyMutation } from 'rein';
import assert from 'node:assert/strict';
import { promisify } from 'node:util';
import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  writeConfig,
  config,
  files,
  fixture,
  header,
  installed,
  installedFixtureWithModules,
  linkModules,
} from './support/rein-batch.ts';
import type { Fixture } from './support/rein-batch.ts';
import { baseEnv, commitFixture, git, reusableFixture } from './support/runner-affected.ts';
import {
  baselineFile,
  copiesLeft,
  mutationCommands,
  keyOf,
  leavingTest,
  leftLocations,
  leftLog,
  listed,
  mutatorConfig,
  mutatorFiles,
  temporaryEntries,
} from './support/mutator.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';

useDefaultTimeout();

const { mutation, keyReport, expectChildTimeout } = mutationCommands('bun');

function workerProbe(name: string, delay: string) {
  return `${header}import { appendFileSync } from 'node:fs';
test('${name}', async () => {
  const log = process.env.WORKER_LOG;
  if (log !== undefined) appendFileSync(log, \`\${Date.now()} 1\\n\`);
  await Bun.sleep(${delay});
  if (log !== undefined) appendFileSync(log, \`\${Date.now()} -1\\n\`);
});
`;
}
const overlap = workerProbe('overlap', '250');
const pacingFiles = {
  ...files,
  '.gitignore': 'node_modules\n',
  'src/tiny.ts': 'export function isPositive(n: number) {\n  return n > 0;\n}\n',
  'test/tiny.test.ts': `${header}import { isPositive } from '../src/tiny.ts';
test('tiny', () => {
  expect(isPositive(1)).toBe(true);
  expect(isPositive(-1)).toBe(false);
});
`,
  'test/slow.test.ts': workerProbe('slow-baseline', 'Number(process.env.SLOW_MS)'),
  'test/w1.test.ts': overlap,
  'test/w2.test.ts': overlap,
  'test/w3.test.ts': overlap,
};

function maxOverlap(log: string) {
  const events = readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => line.split(' ').map(Number))
    .toSorted(([a = 0, da = 0], [b = 0, db = 0]) => a - b || da - db);
  let running = 0;
  let most = 0;
  for (const [, delta = 0] of events) {
    running += delta;
    most = Math.max(most, running);
  }
  return most;
}

const pacingFixture = reusableFixture(installedFixtureWithModules, pacingFiles);

for (const bunWorkers of [1, 2]) {
  test(`mutatorへbunWorkersを渡し、同時実行数が${bunWorkers}になる`, async () => {
    await pacingFixture(async (f) => {
      await writeConfig(f, { ...config, bunWorkers });
      const log = join(f.signalsOutsideRepo, 'workers.log');
      const result = expectSuccess(
        mutation(f, ['src/tiny.ts'], { WORKER_LOG: log, SLOW_MS: '500' }),
      );
      expect(maxOverlap(log)).toBe(bunWorkers);
      expect(result.stderr).toContain('total test worker limit: ' + bunWorkers);
      if (bunWorkers === 2) {
        expect(result.stderr).toContain('(2 sessions;');
      }
    });
  }, 120000);
}

test('mutatorへ既定の並列数4を渡し、Bunの5秒を超えるテストが入れ子でも同じ結果になる', async () => {
  const reports: unknown[] = [];
  const results = await Promise.allSettled(
    [false, true].map((nested, index) =>
      pacingFixture(async (f) => {
        const env = { ...baseEnv(f), SLOW_MS: '6000' };
        if (nested) {
          Object.assign(env, {
            MUTATOR_BUN_MANIFEST: join(f.signalsOutsideRepo, 'outer-manifest.json'),
            MUTATOR_BUN_OUT: join(f.signalsOutsideRepo, 'outer-out'),
            MUTATOR_ACTIVE: 'outer-mutant',
          });
        }
        const { stdout, stderr } = await promisify(execFile)(
          process.execPath,
          ['run', 'mutation', 'src/tiny.ts'],
          { cwd: f.repo, env, timeout: 120000 },
        );
        expect(stderr).toContain('total test worker limit: 4');
        reports[index] = JSON.parse(stdout);
      }),
    ),
  );
  for (const result of results) {
    if (result.status === 'rejected') {
      const error: unknown = result.reason;
      if (error instanceof Error && 'stdout' in error && typeof error.stdout === 'string') {
        throw new Error(`${error.message}\n${error.stdout}`, { cause: error });
      }
      throw error;
    }
  }
  expect(reports[1]).toEqual(reports[0]);
}, 300000);

const childRules = `export function isAdult(age: number) {
  return age >= 18;
}

export function isChild(age: number) {
  return age < 13;
}
`;

const childFiles = {
  ...mutatorFiles,
  'src/rules.ts': childRules,
  'src/cli.ts': `import { isAdult, isChild } from './rules.ts';
const age = Number(process.argv[2]);
console.log(JSON.stringify([isAdult(age), isChild(age)]));
`,
  'test/cli.test.ts': `${header}import { spawnSync } from 'node:child_process';
test('cli', () => {
  const child = spawnSync(process.execPath, ['src/cli.ts', '18'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '' },
  });
  expect(JSON.parse(child.stdout)[0]).toBe(true);
});
`,
};

const childOnlyTest = `${header}import { spawnSync } from 'node:child_process';
test('child-only', () => {
  const child = spawnSync(process.execPath, ['src/cli.ts', '13'], { encoding: 'utf8' });
  expect(JSON.parse(child.stdout)[1]).toBe(false);
});
`;

const caught = '27q298t4axo';
const missed = '1bnsxrkjg37';

test('bun -eの相対importで子が拾う壊し方も、写しで確認する', async () => {
  await installedFixtureWithModules(
    {
      ...mutatorFiles,
      'src/rules.ts': childRules,
      'src/other.ts': childRules,
      'test/cli.test.ts': `${header}test('inline', () => {
  const child = Bun.spawnSync([process.execPath, '--no-env-file', '-e',
    "import { isAdult } from './src/rules'; console.log(isAdult(18))"]);
  expect(child.stdout.toString().trim()).toBe('true');
});`,
    },
    async (f) => {
      const list = expectSuccess(mutation(f, ['src/rules.ts']));
      const items = [...listed(list.report, 'survived'), ...listed(list.report, 'uncovered')];
      expect(items.find((item) => item.key === caught)).toMatchObject({ childProcess: true });
      const other = expectSuccess(mutation(f, ['src/other.ts']));
      const unrelated = listed(other.report, 'uncovered');
      expect(unrelated.length).toBeGreaterThan(0);
      expect(unrelated.some((item) => item.childProcess === true)).toBe(false);
      expect(existsSync(baselineFile(f))).toBe(false);
      expect(expectSuccess(keyReport(f, 'src/rules.ts', caught)).report).toMatchObject({
        verdict: 'killed',
        childProcess: true,
      });
    },
  );
});

function gitState(f: Fixture) {
  return ['status --porcelain', 'worktree list', 'remote -v', 'branch', 'ls-files -s'].map((args) =>
    git(f.repo, ...args.split(' ')),
  );
}

test('子プロセスが拾う壊し方の--keyは、環境を置き換えた子でも、commitしていないテストでも、repoの写しで判定してkilledにし、拾わない壊し方と子プロセスの印の無い壊し方と一覧はそのままにし、導入先のGitの状態とファイルを変えない', async () => {
  await installedFixtureWithModules(
    {
      ...childFiles,
      'src/sum.ts': 'export function sum(a: number, b: number) {\n  return a + b;\n}\n',
      'test/sum.test.ts': `${header}import { sum } from '../src/sum.ts';\ntest('sum', () => expect(sum(0, 0)).toBe(0));\n`,
    },
    async (f) => {
      const list = expectSuccess(mutation(f, ['src/rules.ts']));
      const items = [...listed(list.report, 'survived'), ...listed(list.report, 'uncovered')];
      expect(keyOf(items, 'age >= 18', 'age > 18')).toBe(caught);
      expect(keyOf(items, 'age < 13', 'age <= 13')).toBe(missed);
      expect(items.find((item) => item.key === caught)).toMatchObject({ childProcess: true });
      expect(items.find((item) => item.key === missed)).toMatchObject({ childProcess: true });
      expect(existsSync(baselineFile(f))).toBe(false);

      const sumList = expectSuccess(mutation(f, ['src/sum.ts']));
      const sumKey = keyOf(listed(sumList.report, 'survived'), 'a + b', 'a - b');
      const plain = expectFailure(keyReport(f, 'src/sum.ts', sumKey));
      expect(plain.report.verdict).toBe('survived');
      expect(plain.report).not.toHaveProperty('childProcess');
      expect(existsSync(baselineFile(f))).toBe(false);

      const before = gitState(f);
      const killed = expectSuccess(keyReport(f, 'src/rules.ts', caught));
      expect(killed.report).toMatchObject({ key: caught, verdict: 'killed', childProcess: true });
      expect(killed.report).not.toHaveProperty('unobserved');
      expect(existsSync(baselineFile(f))).toBe(true);

      const missedResult = expectFailure(keyReport(f, 'src/rules.ts', missed));
      expect(String(missedResult.report.verdict)).toMatch(/^(survived|uncovered)$/);
      expect(missedResult.report).not.toHaveProperty('unobserved');
      expect(missedResult.stderr).toContain('テストは、この壊し方を拾いません');

      expect(gitState(f)).toEqual(before);
      expect(readFileSync(join(f.repo, 'src/rules.ts'), 'utf8')).toBe(childRules);
      expect(copiesLeft(f)).toEqual([]);

      await writeFile(join(f.repo, 'src/notes.txt'), 'staged\n');
      git(f.repo, 'add', 'src/notes.txt');
      const staged = gitState(f);
      const index = { GIT_INDEX_FILE: join(f.repo, '.git/index') };
      expectSuccess(keyReport(f, 'src/rules.ts', caught, index));
      expect(gitState(f)).toEqual(staged);

      await writeFile(join(f.repo, 'test/child-only.test.ts'), childOnlyTest);
      const untracked = expectSuccess(keyReport(f, 'src/rules.ts', missed));
      expect(untracked.report).toMatchObject({ key: missed, verdict: 'killed' });
      expect(readFileSync(join(f.repo, 'src/rules.ts'), 'utf8')).toBe(childRules);
      expect(copiesLeft(f)).toEqual([]);
    },
  );
}, 600000);

test('写しでの判定で導入先のテストが一時ディレクトリに作ったものは、写しのディレクトリのtmpの中に作られ、終わると渡したTMPDIRの直下に残らない', async () => {
  await installedFixtureWithModules(
    {
      ...childFiles,
      'test/left.test.ts': leavingTest(
        header,
        "import { isAdult } from '../src/rules.ts';",
        'expect(isAdult(30)).toBe(true)',
      ),
    },
    async (f) => {
      const env = { LEFT_LOG: leftLog(f) };
      const killed = expectSuccess(keyReport(f, 'src/rules.ts', caught, env));
      expect(killed.report).toMatchObject({ key: caught, verdict: 'killed' });
      expect(temporaryEntries(f, ['left-', 'rein-tmp-', 'rein-mutation-'])).toEqual([]);
      expect(leftLocations(f)).toEqual(new Set(['rein-tmp-/left-', 'rein-mutation-/tmp/left-']));
    },
  );
}, 600000);

const gitProbe = `${header}import { spawnSync } from 'node:child_process';
const out = (...args: string[]) => spawnSync('git', args, { encoding: 'utf8' }).stdout.trim();
test.skipIf(process.env.EXPECT_HEAD === undefined)('git', () => {
  expect(out('branch', '--show-current')).toBe(process.env.EXPECT_BRANCH ?? '');
  expect(out('rev-parse', 'HEAD')).toBe(process.env.EXPECT_HEAD ?? '');
  expect(out('ls-files', '-s')).toBe(process.env.EXPECT_INDEX ?? '');
});
`;

function expectChildVerdicts(f: Fixture, env: NodeJS.ProcessEnv = {}) {
  const killed = expectSuccess(keyReport(f, 'src/rules.ts', caught, env));
  expect(killed.report).toMatchObject({ key: caught, verdict: 'killed', childProcess: true });
  const kept = expectFailure(keyReport(f, 'src/rules.ts', missed, env));
  expect(String(kept.report.verdict)).toMatch(/^(survived|uncovered)$/);
  expect(kept.report).not.toHaveProperty('unobserved');
}

test('導入先のHEADが既定でないbranchを指していても、branchを指していなくても、branchとHEADとindexを読むテストは写しで通り、子プロセスが拾う壊し方だけをkilledにする', async () => {
  await installedFixtureWithModules({ ...childFiles, 'test/git.test.ts': gitProbe }, async (f) => {
    git(f.repo, 'checkout', '--quiet', '-b', 'feature');
    const expected = (branch: string) => ({
      EXPECT_BRANCH: branch,
      EXPECT_HEAD: git(f.repo, 'rev-parse', 'HEAD'),
      EXPECT_INDEX: git(f.repo, 'ls-files', '-s'),
    });
    expectChildVerdicts(f, expected('feature'));
    git(f.repo, 'checkout', '--quiet', '--detach');
    expectChildVerdicts(f, expected(''));
  });
}, 600000);

test('package.jsonがGitのルートより下にあっても、子プロセスが拾う壊し方を写しで判定してkilledにする', async () => {
  const nested = Object.fromEntries(
    Object.entries(childFiles)
      .filter(([path]) => path !== '.gitignore')
      .map(([path, body]) => [`workspace/${path}`, body]),
  );
  await fixture({ ...nested, '.gitignore': 'node_modules\n' }, async (root) => {
    await linkModules(root.repo);
    const f = { ...root, repo: join(root.repo, 'workspace') };
    installed(f);
    expectChildVerdicts(f);
    expect(git(root.repo, 'status', '--porcelain')).toBe('');
  });
}, 600000);

test('prepareが作るファイルを子プロセスが動かすとき、子が拾う壊し方を写しのprepareの後に判定してkilledにする', async () => {
  await installedFixtureWithModules(
    {
      ...childFiles,
      '.gitignore': 'node_modules\nbuild\n',
      '.rein/config.json': JSON.stringify({
        ...mutatorConfig,
        prepare: [process.execPath, 'scripts/prepare.ts'],
      }),
      'scripts/prepare.ts':
        "import { mkdirSync, writeFileSync } from 'node:fs';\nmkdirSync('build', { recursive: true });\nwriteFileSync('build/run.ts', \"import '../src/cli.ts';\\n\");\n",
      'test/cli.test.ts': childFiles['test/cli.test.ts'].replace("'src/cli.ts'", "'build/run.ts'"),
    },
    async (f) => {
      const killed = expectSuccess(keyReport(f, 'src/rules.ts', caught));
      expect(killed.report).toMatchObject({ key: caught, verdict: 'killed', childProcess: true });
    },
  );
}, 600000);

const textProbe = `${header}import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
test('text', () => {
  const committed = spawnSync('git', ['show', 'HEAD:src/rules.ts'], { encoding: 'utf8' }).stdout;
  expect(readFileSync('src/rules.ts', 'utf8')).toBe(committed);
});
`;

for (const [name, source] of [
  ['改行で終わる', childRules],
  ['改行で終わらない', childRules.trimEnd()],
] as const) {
  test(`対象のファイルの全文をcommitした写しと比べるテストだけが落ちる壊し方は、対象が${name}ときも、killedにせずunobservedを付けて非ゼロで終わる`, async () => {
    await installedFixtureWithModules(
      { ...childFiles, 'src/rules.ts': source, 'test/text.test.ts': textProbe },
      async (f) => {
        const result = expectFailure(keyReport(f, 'src/rules.ts', missed));
        expect(String(result.report.verdict)).toMatch(/^(survived|uncovered)$/);
        expect(String(result.report.unobserved)).toContain('test/text.test.ts');
        assert.deepEqual(
          await verifyMutation({ root: f.repo, module: 'src/rules.ts', key: missed }),
          result.report,
        );
        expect(result.stderr).toContain(
          '既存のテストがこの壊し方を拾っているかを判定できませんでした',
        );
        expect(result.stderr).not.toContain('テストは、この壊し方を拾いません');
        expect(readFileSync(join(f.repo, 'src/rules.ts'), 'utf8')).toBe(source);
      },
    );
  }, 600000);
}

test('Gitが無視するファイルを読むテストがあると、子プロセスが拾う壊し方にもunobservedを付け、理由にそのテストファイルを書き、基準の秒数を覚えない', async () => {
  await installedFixtureWithModules(
    {
      ...childFiles,
      '.gitignore': 'node_modules\nlocal.txt\n',
      'local.txt': 'local\n',
      'test/local.test.ts': `${header}import { readFileSync } from 'node:fs';\ntest('local', () => expect(readFileSync('local.txt', 'utf8')).toBe('local\\n'));\n`,
    },
    async (f) => {
      const result = expectFailure(keyReport(f, 'src/rules.ts', caught));
      expect(String(result.report.verdict)).toMatch(/^(survived|uncovered)$/);
      expect(String(result.report.unobserved)).toContain('test/local.test.ts');
      expect(existsSync(baselineFile(f))).toBe(false);
      expect(copiesLeft(f)).toEqual([]);
    },
  );
}, 600000);

test('壊したコードの子が終わらず、テストが子を同期で待つと、--keyは時間の上限でテストのプロセスと子を止め、unobservedを付けて終わる', async () => {
  await expectChildTimeout(mutatorFiles);
}, 600000);

test('基準の実行は、同じHEADとprepareとテストのコマンドなら覚えた秒数を使い、HEADが変わるか、--with-assuranceを付けるか、覚えたファイルをJSONとして読めなければ走らせ直す', async () => {
  const countProbe = `${header}import { appendFileSync, readFileSync } from 'node:fs';
test('count', () => {
  if (process.cwd().includes('rein-mutation-')) {
    const unchanged = readFileSync('src/rules.ts', 'utf8') === ${JSON.stringify(childRules)};
    appendFileSync(process.env.COUNT_LOG ?? '/dev/null', unchanged ? 'baseline\\n' : 'other\\n');
  }
});
`;
  await installedFixtureWithModules(
    {
      ...childFiles,
      '.rein/config.json': JSON.stringify({
        ...mutatorConfig,
        assurance: ['test/assurance.test.ts'],
      }),
      'test/assurance.test.ts': `${header}test('assured', () => expect(1).toBe(1));\n`,
      'test/count.test.ts': countProbe,
    },
    async (f) => {
      const log = join(f.signalsOutsideRepo, 'count.log');
      const env = { COUNT_LOG: log };
      const baselines = () =>
        existsSync(log)
          ? readFileSync(log, 'utf8')
              .split('\n')
              .filter((line) => line === 'baseline').length
          : 0;
      const judge = (extra: string[] = []) =>
        expectFailure(keyReport(f, 'src/rules.ts', missed, env, extra));

      judge();
      expect(baselines()).toBe(1);
      judge();
      expect(baselines()).toBe(1);
      await writeFile(join(f.repo, 'src/extra.txt'), 'extra\n');
      commitFixture(f.repo, 'extra');
      judge();
      expect(baselines()).toBe(2);
      judge(['--with-assurance']);
      expect(baselines()).toBe(3);
      judge(['--with-assurance']);
      expect(baselines()).toBe(3);
      await writeFile(baselineFile(f), '{');
      judge(['--with-assurance']);
      expect(baselines()).toBe(4);
    },
  );
}, 600000);

test('判定のテストの実行中にSIGTERMを送ると、テストのプロセスを止め、対象のファイルを変えず、写しを消して非ゼロで終わる', async () => {
  const beatProbe = `${header}import { appendFileSync, readFileSync } from 'node:fs';
test('beat', async () => {
  const mutated = readFileSync('src/rules.ts', 'utf8') !== ${JSON.stringify(childRules)};
  for (let count = 0; mutated && count < 200; count++) {
    appendFileSync(process.env.BEAT_LOG ?? '/dev/null', 'x');
    await Bun.sleep(100);
  }
}, 30000);
`;
  await installedFixtureWithModules(
    { ...childFiles, 'test/beat.test.ts': beatProbe },
    async (f) => {
      const beat = join(f.signalsOutsideRepo, 'beat.log');
      const child = spawn(
        process.execPath,
        [
          '--no-env-file',
          join(import.meta.dir, '../src/runtime.ts'),
          'mutation',
          'src/rules.ts',
          '--key',
          missed,
        ],
        { cwd: f.repo, env: { ...baseEnv(f), BEAT_LOG: beat }, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stdout = '';
      child.stdout.on('data', (chunk) => (stdout += String(chunk)));
      let stderr = '';
      child.stderr.on('data', (chunk) => (stderr += String(chunk)));
      const closed = new Promise<number | null>((done) =>
        child.once('close', (code) => done(code)),
      );
      try {
        for (let waited = 0; !existsSync(beat) && waited < 120000; waited += 100) {
          await Bun.sleep(100);
        }
        expect(existsSync(beat), stderr).toBe(true);
        expect(copiesLeft(f).length).toBeGreaterThan(0);
        child.kill('SIGTERM');
        expect(await closed).not.toBe(0);
        expect(stdout).toBe('');
        await Bun.sleep(1500);
        const settled = statSync(beat).size;
        await Bun.sleep(1500);
        expect(statSync(beat).size).toBe(settled);
        expect(readFileSync(join(f.repo, 'src/rules.ts'), 'utf8')).toBe(childRules);
        expect(copiesLeft(f)).toEqual([]);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await closed;
        }
      }
    },
  );
}, 600000);
