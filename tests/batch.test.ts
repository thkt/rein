import { readConfig } from '../src/config.ts';
import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { baseEnv, commitFixture, git, reusableFixture } from './support/runner-affected.ts';
import {
  writeConfig,
  applyFeedback,
  config,
  files,
  fixture,
  header,
  installed,
  installedFixture,
  tracedExecutionsInWrittenOrder,
  internalRecordFile,
  run,
  recordEveryQualityLeavingInputChanged,
  seededFixture,
  feedbackTraceFile,
  type Fixture,
} from './support/rein-batch.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';
import { vitestConfig } from './support/vitest.ts';

useDefaultTimeout();

const configuredFixture = reusableFixture(installedFixture, files);

const names = ['a', 'b', 'c', 'd', 'e'];

function selfTracingIsolationProbeImportingInput(name: string) {
  return `${header}import { appendFileSync } from 'node:fs';
import { state } from './state.ts';
import { value } from '../src/input.ts';
test('${name}', () => {
  expect(state.used).toBe(false);
  state.used = true;
  expect(Reflect.has(globalThis, 'feedbackBatchOwner')).toBe(false);
  Reflect.set(globalThis, 'feedbackBatchOwner', '${name}');
  expect(value).toBeGreaterThan(0);
  appendFileSync(process.env.FEEDBACK_TRACE, '${name}\\n');
});\n`;
}

function selfTracingIsolationProbeImportingNothing(name: string) {
  return `${header}import { appendFileSync } from 'node:fs';
import { state } from './state.ts';
test('${name}', () => {
  expect(state.used).toBe(false);
  state.used = true;
  expect(Reflect.has(globalThis, 'feedbackBatchOwner')).toBe(false);
  Reflect.set(globalThis, 'feedbackBatchOwner', '${name}');
  appendFileSync(process.env.FEEDBACK_TRACE, '${name}\\n');
});\n`;
}

const tests = {
  'test/a.test.ts': selfTracingIsolationProbeImportingInput('a'),
  'test/b.test.ts': selfTracingIsolationProbeImportingInput('b'),
  'test/c.test.ts': selfTracingIsolationProbeImportingNothing('c'),
  'test/d.test.ts': selfTracingIsolationProbeImportingNothing('d'),
  'test/e.test.ts': selfTracingIsolationProbeImportingNothing('e'),
};

async function drainExecutedNames(f: Fixture) {
  const ran = (await tracedExecutionsInWrittenOrder(f)).toSorted();
  await writeFile(feedbackTraceFile(f), '');
  return ran;
}

for (const { workers, limit } of [
  { workers: undefined, limit: 4 },
  { workers: 1, limit: 1 },
  { workers: 2, limit: 2 },
]) {
  test(`bunWorkers=${String(workers)}で、ファイル間の状態を引き継がず、設定した並列数で、関連するqualityと明示依存のqualityを実行する`, async () => {
    await installedFixture(
      {
        ...files,
        ...tests,
        'test/state.ts': 'export const state = { used: false };\n',
        'data/input.json': '{"value":1}\n',
        '.rein.json': JSON.stringify({
          ...config,
          bunWorkers: workers,
          dependencies: [
            { inputs: ['data/input.json'], tests: ['test/c.test.ts', 'test/d.test.ts'] },
          ],
        }),
      },
      async (f) => {
        const affected = () =>
          run(f, ['run', 'check:affected'], { FEEDBACK_TRACE: feedbackTraceFile(f) });
        await writeFile(feedbackTraceFile(f), '');
        await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
        const initial = expectSuccess(affected());
        expect(
          initial.output,
          'その数で動かすのはBunの責任なので、並列数の上限はBunへ渡すコマンドで確かめる',
        ).toContain(` --parallel=${limit} `);
        expect(await drainExecutedNames(f), initial.output).toEqual(names);

        await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 3;\n');
        await writeFile(join(f.repo, 'data/input.json'), '{"value":2}\n');
        const selected = expectSuccess(affected());
        expect(selected.output).toContain(` --parallel=${limit} `);
        expect(await drainExecutedNames(f), selected.output).toEqual(['a', 'b', 'c', 'd']);
        expect(selected.output).toContain('quality候補: 5');
        expect(selected.output).not.toContain('test/e.test.ts');
        expect(selected.output).toContain('quality選択: 4');
        expect(selected.output).not.toContain('quality全件の理由:');
      },
    );
  });
}

test('Bunの選択と依存記録と明示依存が重なっても、動的importを含む各テストを一度だけ実行する', async () => {
  const dynamic = `${header}import { appendFileSync } from 'node:fs';
test('dynamic', async () => {
  const path = ['..', 'src', 'input.ts'].join('/');
  expect((await import(path)).value).toBeGreaterThan(0);
  appendFileSync(process.env.FEEDBACK_TRACE, 'dynamic\\n');
});\n`;
  await installedFixture(
    {
      ...files,
      ...tests,
      'test/state.ts': 'export const state = { used: false };\n',
      'test/dynamic.test.ts': dynamic,
      '.rein.json': JSON.stringify({
        ...config,
        dependencies: [{ inputs: ['src/input.ts'], tests: ['test/a.test.ts', 'test/c.test.ts'] }],
      }),
    },
    async (f) => {
      const affected = () =>
        expectSuccess(run(f, ['run', 'check:affected'], { FEEDBACK_TRACE: feedbackTraceFile(f) }));
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
      affected();
      expect(await drainExecutedNames(f)).toEqual([...names, 'dynamic'].toSorted());
      for (const value of [3, 4]) {
        await writeFile(join(f.repo, 'src/input.ts'), `export const value = ${value};\n`);
        const result = affected();
        expect(await drainExecutedNames(f), result.output).toEqual(['a', 'b', 'c', 'dynamic']);
      }
    },
  );
});

test('明示依存だけで全qualityが対象なら、該当なしの表示を挟まず全件を実行する', async () => {
  await installedFixture(
    {
      ...files,
      'docs/input.md': 'before',
      '.rein.json': JSON.stringify({
        ...config,
        dependencies: [{ inputs: ['docs/input.md'], tests: ['test/a.test.ts', 'test/b.test.ts'] }],
      }),
    },
    async (f) => {
      await writeFile(join(f.repo, 'docs/input.md'), 'after');
      const affected = () => expectSuccess(run(f, ['run', 'check:affected']));
      affected();
      const { output } = affected();
      expect(output).toContain('quality選択: 2件');
      expect(output).not.toContain('quality全件の理由:');
      expect(output).not.toContain('no test files are affected');
    },
  );
});

const notPositiveInteger = 'bunWorkersは正の安全な整数で指定してください';
const fixedIsolation = 'テストファイルごとの分離は固定です。並列数はbunWorkersで指定してください';
const timeoutInArgs =
  'Bunのテストのタイムアウトは、bunArgsとtestArgsには置けません。直接のbun testに届かないためです。テストのファイルの本体でsetDefaultTimeoutを呼ぶか、テストごとにタイムアウトを指定してください';

test('不正なBun設定は診断ごとに配置前の状態を保つ', async () => {
  await fixture(files, async (f) => {
    const manifest = join(f.repo, 'package.json');
    const original = await readFile(manifest, 'utf8');
    for (const [options, diagnostic] of [
      [{ bunArgs: null }, 'bunArgsは空でない文字列の配列で指定してください'],
      [{ bunWorkers: 0 }, notPositiveInteger],
      [{ runner: 'vitest', bunArgs: [], bunWorkers: 2 }, 'VitestにはbunWorkersを指定できません'],
      [{ bunArgs: ['--parallel=2'] }, fixedIsolation],
      [{ testArgs: ['--timeout', '1000'] }, timeoutInArgs],
    ] as const) {
      await writeConfig(f, { ...config, ...options });
      const rejected = expectFailure(applyFeedback(f, 'bun run check:affected', run));
      expect(rejected.output).toContain(`setup-rein未完了: ${diagnostic}`);
      expect(existsSync(join(f.repo, 'scripts/rein')), diagnostic).toBe(false);
      expect(await readFile(manifest, 'utf8'), diagnostic).toBe(original);
    }
  });
});

test('並列数の範囲と、bunArgsとtestArgsで上書きできない実行条件を検査する', async () => {
  await fixture(files, async (f) => {
    const reject = async (options: Record<string, unknown>, message: string) => {
      await writeConfig(f, { ...config, ...options });
      expect(() => readConfig(f.repo), JSON.stringify(options)).toThrow(message);
    };
    for (const bunWorkers of [-1, 1.5, '2', null, Number.MAX_SAFE_INTEGER + 1]) {
      await reject({ bunWorkers }, notPositiveInteger);
    }
    for (const key of ['bunArgs', 'testArgs']) {
      for (const flag of [
        '--isolate',
        '--no-isolate',
        '--parallel',
        '--no-parallel',
        '--parallel=2',
      ]) {
        await reject({ [key]: [flag] }, fixedIsolation);
      }
      await reject({ [key]: ['--timeout=1000'] }, timeoutInArgs);
      await reject({ [key]: ['--timeout', '1000'] }, timeoutInArgs);
    }
  });
});

for (const { name, value } of [
  {
    name: 'VitestのtestArgsに--testTimeoutがある',
    value: { ...vitestConfig(config), testArgs: ['--testTimeout', '1000'] },
  },
  { name: 'BunのtestArgsに--bailがある', value: { ...config, testArgs: ['--bail'] } },
]) {
  test(`${name}設定はタイムアウトの検査で止めずに配置する`, async () => {
    await fixture(files, async (f) => {
      await writeConfig(f, value);
      const applied = applyFeedback(f, 'bun run check:affected', run);
      expect(applied.output).not.toContain('setup-rein未完了');
      expect(applied.code, applied.output).toBe(0);
      expect(existsSync(join(f.repo, 'scripts/rein'))).toBe(false);
    });
  });
}

test('package.jsonがimportと明示依存で1件に届いても全qualityを実行する', async () => {
  await seededFixture(
    {
      ...files,
      '.rein.json': JSON.stringify({
        ...config,
        globalChanges: [],
        dependencies: [{ inputs: ['package.json'], tests: ['test/a.test.ts'] }],
      }),
      'test/a.test.ts': `${header}import '../package.json'; test('a', () => expect(1).toBe(1));\n`,
    },
    async (f) => {
      await writeFile(join(f.repo, 'src/input.ts'), files['src/input.ts']);
      const target = join(f.repo, 'package.json');
      await writeFile(target, `${await readFile(target, 'utf8')}\n`);
      const affected = expectSuccess(run(f, ['run', 'check:affected']));
      expect(affected.output).toContain('quality全件の理由: 全件の入力: package.json');
      expect(affected.output).toContain('quality選択: 2');
    },
  );
});

const untrackedGuidance =
  '未追跡のファイルがどのテストにも届きません。テストが読まないファイルなら.gitignoreかignoredChangesに、テストが読むファイルならdependenciesに足してください';

test('全件実行の理由は変更ファイルをrepo相対パスで1回ずつ、全件の入力、依存先不明、依存記録の理由の順に示す', async () => {
  await installedFixture({ ...files, 'src/other.ts': 'export const other = 0;\n' }, async (f) => {
    const pkg = join(f.repo, 'package.json');
    await writeFile(pkg, `${await readFile(pkg, 'utf8')}\n`);
    await writeFile(join(f.repo, 'src/other.ts'), 'export const other = 1;\n');
    const affected = expectSuccess(run(f, ['run', 'check:affected']));
    expect(affected.stdout.split('\n'), affected.output).toContain(
      'quality全件の理由: 全件の入力: package.json; 依存先不明: src/other.ts; 依存記録がありません',
    );
    expect(affected.output).not.toContain(untrackedGuidance);
  });
});

test('Bunはどのテストにも届かない未追跡のファイルを未追跡の理由として表示し、扱い方を案内する', async () => {
  await configuredFixture(async (f) => {
    await recordEveryQualityLeavingInputChanged(f);
    await writeFile(join(f.repo, 'debug.har'), '{}\n');
    const affected = expectSuccess(run(f, ['run', 'check:affected']));
    const lines = affected.stdout.split('\n');
    const reason = 'quality全件の理由: 未追跡: debug.har';
    expect(lines, affected.output).toContain(reason);
    expect(lines[lines.indexOf(reason) + 1]).toBe(untrackedGuidance);
    expect(affected.output).not.toContain('依存先不明: ');
  });
});

test('Bunは未追跡のファイルのパスをgitの引数に渡さずに、未追跡の理由を求める', async () => {
  await configuredFixture(async (f) => {
    await recordEveryQualityLeavingInputChanged(f);
    const bin = join(f.signalsOutsideRepo, 'bin');
    await mkdir(bin);
    const shim = join(bin, 'git');
    await writeFile(
      shim,
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "$GIT_ARGS_LOG"\nexec ${JSON.stringify(Bun.which('git'))} "$@"\n`,
    );
    await chmod(shim, 0o755);
    const log = join(f.signalsOutsideRepo, 'git-args.log');
    const untracked = ['note-1.har', 'note-2.har', 'note-3.har'];
    await Promise.all(untracked.map((name) => writeFile(join(f.repo, name), '{}\n')));
    const affected = run(f, ['run', 'check:affected'], {
      PATH: `${bin}:${baseEnv(f).PATH}`,
      GIT_ARGS_LOG: log,
    });
    expect(affected.code, affected.output).toBe(0);
    expect(affected.stdout.split('\n')).toContain(
      `quality全件の理由: 未追跡: ${untracked.join(', ')}`,
    );
    const calls = (await readFile(log, 'utf8')).trim().split('\n');
    expect(
      calls.some((call) => call.startsWith('ls-files --others')),
      calls.join('\n'),
    ).toBe(true);
    expect(calls.filter((call) => untracked.some((name) => call.includes(name)))).toEqual([]);
  });
});

test('Bunは依存記録が無いとき、テストが読む未追跡のファイルを未追跡の理由に示し、扱い方を案内しない', async () => {
  await installedFixture(
    {
      ...files,
      'test/b.test.ts': `${header}import { existsSync, readFileSync } from 'node:fs';
test('b', () => expect(existsSync('data/fresh.txt') ? readFileSync('data/fresh.txt', 'utf8') : 'none').toBeTruthy());\n`,
    },
    async (f) => {
      await mkdir(join(f.repo, 'data'));
      await writeFile(join(f.repo, 'data/fresh.txt'), 'fresh\n');
      const affected = expectSuccess(run(f, ['run', 'check:affected']));
      expect(affected.stdout.split('\n')).toContain(
        'quality全件の理由: 未追跡: data/fresh.txt; 依存記録がありません',
      );
      expect(affected.output).not.toContain(untrackedGuidance);
    },
  );
});

test('Bunは一部のqualityの依存記録だけが古いとき、どのテストにも届かない未追跡のファイルがあっても扱い方を案内しない', async () => {
  await fixture(
    {
      ...files,
      'test/b.test.ts': `${header}import { value } from '../../external.ts';
test('b', () => expect(value).toBeGreaterThan(0));\n`,
    },
    async (f) => {
      const external = join(f.repo, '..', 'external.ts');
      await writeFile(external, 'export const value = 1;\n');
      installed(f);
      await recordEveryQualityLeavingInputChanged(f);
      await writeFile(external, 'export const value = 2;\n');
      await writeFile(join(f.repo, 'debug.har'), '{}\n');
      const affected = expectSuccess(run(f, ['run', 'check:affected']));
      expect(affected.stdout.split('\n')).toContain('quality全件の理由: 未追跡: debug.har');
      expect(affected.output).not.toContain(untrackedGuidance);
    },
  );
});

test('Bunは区切りの記号を含むパスだけを引用符で囲んで、全件の理由に示す', async () => {
  await configuredFixture(async (f) => {
    await recordEveryQualityLeavingInputChanged(f);
    await writeFile(join(f.repo, 'a, b.txt'), 'a\n');
    await writeFile(join(f.repo, 'plain.txt'), 'plain\n');
    const affected = expectSuccess(run(f, ['run', 'check:affected']));
    expect(affected.stdout.split('\n')).toContain(
      'quality全件の理由: 未追跡: "a, b.txt", plain.txt',
    );
  });
});

const onlyAssurance = {
  ...files,
  '.rein.json': JSON.stringify({
    ...config,
    assurance: ['a', 'b'].map((name) => `test/${name}.test.ts`),
  }),
};

test('quality候補が0件なら成功とせず非ゼロ終了する', async () => {
  await installedFixture(onlyAssurance, async (f) => {
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
    const result = expectFailure(run(f, ['run', 'check:affected']));
    expect(result.output).toContain('候補0件');
    expect(result.output).not.toContain('選択したqualityが成功しました');
  });
});

test('収集と分岐点の取得の両方が失敗したら、完了の順によらず収集の診断を返す', async () => {
  await configuredFixture(async (f) => {
    const baseThatReadsAsCommitButHasNoMergeBase = 'unrelated';
    git(f.repo, 'checkout', '-q', '--orphan', baseThatReadsAsCommitButHasNoMergeBase);
    commitFixture(f.repo, 'unrelated');
    git(f.repo, 'checkout', '-q', 'main');
    await writeConfig(f, { ...config, base: baseThatReadsAsCommitButHasNoMergeBase });
    await writeFile(join(f.repo, 'scripts/collect.ts'), 'console.log("[]");\n');
    const result = expectFailure(run(f, ['run', 'check:affected']));
    expect(result.output).toContain('rein未完了: 通常収集とtestGlobsの集合が一致しません');
    expect(result.output).not.toContain('分岐点を求められません');
    expect(result.output).not.toMatch(/^実行:/m);
  });
});

const mappedToEveryQuality = {
  ...files,
  'data/input.json': '{}\n',
  '.rein.json': JSON.stringify({
    ...config,
    dependencies: [{ inputs: ['data/input.json'], tests: ['test/a.test.ts', 'test/b.test.ts'] }],
  }),
};

const mappedFixture = reusableFixture(installedFixture, mappedToEveryQuality);

test('Bunは依存記録が無いとき、変更が明示依存で全qualityへ届いても、どのテストにも届かない未追跡のファイルの扱い方を案内しない', async () => {
  await mappedFixture(async (f) => {
    await writeFile(join(f.repo, 'data/input.json'), '{"changed":true}\n');
    await writeFile(join(f.repo, 'debug.har'), '{}\n');
    const result = expectSuccess(run(f, ['run', 'check:affected']));
    expect(result.stdout.split('\n'), result.output).toContain(
      'quality全件の理由: 未追跡: debug.har; 依存記録がありません',
    );
    expect(result.output).not.toContain(untrackedGuidance);
  });
});

test('依存記録がなければ、明示依存が全qualityへ届いても全件の理由に示し、次回は部分選択へ戻る', async () => {
  await mappedFixture(async (f) => {
    await writeFile(join(f.repo, 'data/input.json'), '{"changed":true}\n');
    const result = expectSuccess(run(f, ['run', 'check:affected']));
    expect(result.output).toContain('quality全件の理由: 依存記録がありません');

    await writeFile(join(f.repo, 'data/input.json'), '{}\n');
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 3;\n');
    const partial = expectSuccess(run(f, ['run', 'check:affected']));
    expect(partial.output).toContain('quality選択: 1');
    expect(partial.output).not.toContain('quality全件の理由:');
  });
});

for (const { label, body } of [
  { label: '壊れたJSON', body: '{invalid' },
  { label: 'オブジェクトでないJSON', body: 'null' },
  { label: '旧形式', body: '{"version":1,"tests":{}}' },
  { label: '不正な基点', body: '{"version":4,"tests":{"a":{"basis":null,"inputs":{}}}}' },
  {
    label: '不正なハッシュ',
    body: '{"version":4,"tests":{"a":{"basis":"x","inputs":{"b":null}}}}',
  },
]) {
  test(`依存記録が${label}なら、明示依存が全qualityへ届いても全件の理由に示し、次回は部分選択へ戻る`, async () => {
    await mappedFixture(async (f) => {
      await recordEveryQualityLeavingInputChanged(f);
      await writeFile(join(f.repo, 'src/input.ts'), files['src/input.ts']);
      await writeFile(internalRecordFile(f.repo), body);
      await writeFile(join(f.repo, 'data/input.json'), '{"changed":true}\n');
      const result = expectSuccess(run(f, ['run', 'check:affected']));
      expect(
        result.stdout.split('\n').filter((line) => line.includes(internalRecordFile(f.repo))),
        result.output,
      ).toEqual([
        `quality全件の理由: ${internalRecordFile(f.repo)} の形が不正なため、記録なしとして扱います`,
      ]);

      await writeFile(join(f.repo, 'data/input.json'), '{}\n');
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 3;\n');
      const partial = expectSuccess(run(f, ['run', 'check:affected']));
      expect(partial.output).toContain('quality選択: 1');
      expect(partial.output).not.toContain('quality全件の理由:');
    });
  });
}

test('変更されたquality自身と、そのファイルを入力とする明示依存の先を両方選ぶ', async () => {
  await seededFixture(
    {
      ...files,
      '.rein.json': JSON.stringify({
        ...config,
        dependencies: [{ inputs: ['test/a.test.ts'], tests: ['test/b.test.ts'] }],
      }),
    },
    async (f) => {
      await writeFile(join(f.repo, 'test/a.test.ts'), `${files['test/a.test.ts']}\n`);
      const result = expectSuccess(run(f, ['run', 'check:affected']));
      expect(result.output).toContain('quality選択: 2');
      expect(result.output).not.toContain('quality全件の理由:');
    },
  );
});

for (const { condition, kind, extra } of [
  {
    condition: 'globalChangesに当たる',
    kind: '全件の入力',
    extra: { globalChanges: ['test/assurance.test.ts'] },
  },
  {
    condition: '明示依存の先がassuranceだけの入力である',
    kind: '依存先不明',
    extra: {
      dependencies: [{ inputs: ['test/assurance.test.ts'], tests: ['test/guard.test.ts'] }],
    },
  },
]) {
  test(`${condition}assuranceのテストファイルの変更は、全qualityを実行する`, async () => {
    const assuranceFile = `${header}test('cleanup', () => { console.log('ASSURANCE_RAN'); expect(1).toBe(1); });\n`;
    await seededFixture(
      {
        ...files,
        'test/assurance.test.ts': assuranceFile,
        'test/guard.test.ts': `${header}test('guard', () => expect(1).toBe(1));\n`,
        '.rein.json': JSON.stringify({
          ...config,
          assurance: ['test/assurance.test.ts', 'test/guard.test.ts'],
          ...extra,
        }),
      },
      async (f) => {
        await writeFile(join(f.repo, 'test/assurance.test.ts'), `${assuranceFile}\n`);
        const result = expectSuccess(run(f, ['run', 'check:affected']));
        expect(result.stdout.split('\n')).toContain(
          `quality全件の理由: ${kind}: test/assurance.test.ts`,
        );
        expect(result.output).toContain('quality選択: 2');
        expect(result.output).not.toContain('ASSURANCE_RAN');
      },
    );
  });
}
