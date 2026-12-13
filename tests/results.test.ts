import { expectOutputToContain } from './support/command-output.ts';
import { expect, test } from 'bun:test';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type Fixture,
  bunArgsOfGeneratedAffected,
  config,
  files,
  header,
  installedFixture,
  internalRecordFile,
  run,
  seededFixture,
} from './support/rein-batch.ts';
import assert from 'node:assert/strict';
import { isRecord } from './support/json.ts';
import { bunFailedLine, bunPassedLine } from './support/runner-affected.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { useGeneratedSkill } from './support/rein-skill.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();
useGeneratedSkill();

const reportFault = `const cp = require('node:child_process');
const fs = require('node:fs');
const original = cp.spawn;
cp.spawn = function(command, args, options) {
  const child = original(command, args, options);
  const observe = (args) => {
  const index = args.indexOf('--reporter-outfile');
  if (args.includes('test') && index >= 0 && process.env.REPORT_FAULT) {
    child.prependListener('close', () => {
      const path = args[index + 1];
      if (!fs.existsSync(path)) return;
      let text = fs.readFileSync(path, 'utf8');
      const suite = text.match(/<testsuite\\s[\\s\\S]*?<\\/testsuite>/)?.[0];
      if (!suite) throw new Error('No suite reached the fault boundary');
      const mode = process.env.REPORT_FAULT;
      const root = text.match(/<testsuites\\s[^>]*>/)[0];
      const count = Number(suite.match(/tests="(\\d+)"/)[1]);
      if (mode === 'missing' || mode === 'zero') {
        text = text.replace(root, root.replace(/tests="(\\d+)"/, (_, total) => 'tests="' + (Number(total) - count) + '"'));
        text = text.replace(suite, mode === 'missing' ? '' : suite.replace(/tests="\\d+"/, 'tests="0"').replace(/<testcase[\\s\\S]*?(?:\\/>|<\\/testcase>)/g, ''));
      }
      if (mode === 'count') {
        text = text.replace(root, root.replace(/tests="(\\d+)"/, (_, total) => 'tests="' + (Number(total) + 1) + '"'));
        text = text.replace(suite, suite.replace(/tests="(\\d+)"/, (_, total) => 'tests="' + (Number(total) + 1) + '"'));
      }
      if (mode === 'timing') {
        text = text.replace(/<testcase [^>]*>/g, tag => {
          if (tag.includes('name="missing-time"')) return tag.replace(/time="[^"]*"/, '');
          if (tag.includes('name="missing-line"')) return tag.replace(/line="[^"]*"/, '');
          const time = tag.includes('name="solo"') ? '0.45' : tag.includes('name="skip"') ? '5' : '0.3';
          return tag.replace(/time="[^"]*"/, 'time="' + time + '"');
        });
        text = text.replace(/<testsuite [^>]*>/g, tag => {
          const time = tag.includes('a.test.ts') ? '0.025' : tag.includes('b.test.ts') ? '1.25' : tag.includes('d.test.ts') ? '0.001' : '-1';
          return tag.replace(/time="[^"]*"/, 'time="' + time + '"');
        });
      }
      if (mode === 'foreign') text = text.replace(suite, suite.replace(/file="[^"]+"/g, 'file="test/outside.test.ts"'));
      if (mode === 'failure') text = text.replace(suite, suite.replace('failures="0"', 'failures="1"'));
      fs.writeFileSync(path, text);
      fs.appendFileSync(process.env.REPORT_FAULT_MARKER, mode + '\\n');
    });
  }
  };
  observe(args);
  // 監視プロセス経由でも、実行argvを受け取って結果を読む前の境界へ接続する。
  const send = child.send;
  if (typeof send === 'function') child.send = function(message, ...rest) {
    if (message && Array.isArray(message.argv)) observe(message.argv);
    return send.call(this, message, ...rest);
  };
  return child;
};
require('node:module').syncBuiltinESMExports();
`;

async function retryWithNewQuality(f: Fixture) {
  await writeFile(join(f.repo, 'src/input.ts'), files['src/input.ts']);
  await writeFile(join(f.repo, 'test/c.test.ts'), `${header}test('c', () => expect(1).toBe(1));\n`);
  return expectSuccess(run(f, ['run', 'check:affected']));
}

for (const { mode, report, diagnostic } of [
  {
    mode: 'missing',
    report: 'ファイルの結果が欠けたJUnit',
    diagnostic: '読み込んだテストとJUnitのファイル集合が一致しません',
  },
  {
    mode: 'zero',
    report: 'テストが0件のファイルを含むJUnit',
    diagnostic: 'JUnitの完了件数が不正または0件です',
  },
  {
    mode: 'count',
    report: '件数が実際のテストと合わないJUnit',
    diagnostic: 'JUnitのファイル別件数が一致しません',
  },
  {
    mode: 'foreign',
    report: '候補にないファイルを含むJUnit',
    diagnostic: 'JUnitに候補外のファイルがあります',
  },
  { mode: 'failure', report: '失敗を記録したJUnit', diagnostic: 'JUnitに失敗が記録されています' },
]) {
  test(`Bunが終了0でも、${report}を成功として記録しない`, async () => {
    await seededFixture({ ...files, 'scripts/report-fault.cjs': reportFault }, async (f) => {
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 3;\n');
      await writeFile(join(f.repo, 'new-input.txt'), 'unknown input\n');
      const pkg: unknown = JSON.parse(await readFile(join(f.repo, 'package.json'), 'utf8'));
      expect(pkg).toMatchObject({
        scripts: { 'check:affected': ['bun', ...bunArgsOfGeneratedAffected].join(' ') },
      });
      const marker = join(f.signalsOutsideRepo, 'fault.log');
      const result = run(
        f,
        ['--preload', './scripts/report-fault.cjs', ...bunArgsOfGeneratedAffected],
        {
          REPORT_FAULT: mode,
          REPORT_FAULT_MARKER: marker,
        },
      );
      expect(await readFile(marker, 'utf8'), result.output).toContain(mode);
      expect(result.code, result.output).not.toBe(0);
      expect(result.output).toContain(`rein未完了: ${diagnostic}`);
      await unlink(join(f.repo, 'new-input.txt'));
      const repaired = await retryWithNewQuality(f);
      expectOutputToContain(repaired, 'quality選択: 3', '依存記録がありません');
    });
  });
}

test('読み込まれた0件ファイルは他ファイルの成功で埋め合わせない', async () => {
  await seededFixture(files, async (f) => {
    await writeFile(join(f.repo, 'test/b.test.ts'), "console.log('EMPTY_FILE_LOADED');\n");
    const result = run(f, ['run', 'check:affected']);
    expect(result.output).toContain('EMPTY_FILE_LOADED');
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain(
      'rein未完了: 読み込んだテストとJUnitのファイル集合が一致しません',
    );
    await writeFile(join(f.repo, 'test/b.test.ts'), files['test/b.test.ts']);
    const repaired = await retryWithNewQuality(f);
    expect(repaired.output).toContain(bunPassedLine('b'));
    expect(repaired.output).toContain(bunPassedLine('a'));
    expectOutputToContain(repaired, 'quality選択: 3', '依存記録がありません');
  });
});

test('一部が完了してから失敗したら、落ちたqualityは前の記録に読んだモジュールを足して残し、通ったqualityの記録も残す', async () => {
  await seededFixture(
    {
      ...files,
      '.rein.json': JSON.stringify({ ...config, bunWorkers: 1 }),
      'test/b.test.ts': header + "test('b', () => expect(process.env.BATCH_FAIL).not.toBe('1'));\n",
      'test/c.test.ts': header + "test('c', () => expect(1).toBe(1));\n",
    },
    async (f) => {
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 3;\n');
      await writeFile(join(f.repo, 'new-input.txt'), 'unknown input\n');
      const failed = expectFailure(run(f, ['run', 'check:affected'], { BATCH_FAIL: '1' }));
      expect(failed.output).toContain(bunPassedLine('a'));
      expect(failed.output).toContain(bunFailedLine('b'));
      const records: unknown = JSON.parse(await readFile(internalRecordFile(f.repo), 'utf8'));
      assert(isRecord(records));
      assert(isRecord(records.tests));
      expect(Object.keys(records.tests).toSorted()).toEqual([
        'test/a.test.ts',
        'test/b.test.ts',
        'test/c.test.ts',
      ]);
      await unlink(join(f.repo, 'new-input.txt'));
      const repaired = expectSuccess(run(f, ['run', 'check:affected']));
      expect(repaired.output).toContain(bunPassedLine('a'));
      expect(repaired.output).toContain(bunPassedLine('b'));
      expect(repaired.output).not.toContain(bunPassedLine('c'));
      expect(repaired.output).not.toContain('quality全件の理由:');
    },
  );
});

const grouped = `${header}import { describe } from 'bun:test';
test('top', () => expect(1).toBe(1));
describe('outer', () => {
  test('a', () => expect(process.env.GROUPED_FAIL).not.toBe('1'));
  test.skip('skipped', () => expect(1).toBe(2));
  describe('inner', () => {
    test('b', () => expect(1).toBe(1));
    test.todo('later');
  });
});
`;

test('describeの入れ子とトップレベルのテストが混在しても、成功を終了0にして記録する', async () => {
  await seededFixture({ ...files, 'test/b.test.ts': grouped }, async (f) => {
    await writeFile(join(f.repo, 'test/b.test.ts'), `${grouped}// changed\n`);
    const related = expectSuccess(run(f, ['run', 'check:affected']));
    expect(related.output).toContain(bunPassedLine('outer > inner > b'));
    expect(related.output, 'seedの変更が残るため、aも選ばれる').toContain('quality選択: 2');
    expect(related.output, '全件の理由が出なければ、seedで記録を採用できている').not.toContain(
      'quality全件の理由:',
    );
    const failed = expectFailure(run(f, ['run', 'check:affected'], { GROUPED_FAIL: '1' }));
    expect(failed.output).toContain(bunFailedLine('outer > a'));
  });
});

test('describeの中のskipとtodoも、allowSkippedがfalseなら拒否する', async () => {
  await installedFixture(
    {
      ...files,
      '.rein.json': JSON.stringify({ ...config, allowSkipped: false }),
      'test/b.test.ts': grouped,
    },
    async (f) => {
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
      const result = expectFailure(run(f, ['run', 'check:affected']));
      expect(result.output).toContain('許可されていないskipがあります');
    },
  );
});

test('Bunの--explainは通常選択の2回分をファイルの所要時間順にまとめ、時間不明を末尾に置く', async () => {
  await seededFixture(
    {
      ...files,
      'scripts/report-fault.cjs': reportFault,
      '.rein.json': JSON.stringify({
        ...config,
        dependencies: [{ inputs: ['src/input.ts'], tests: ['test/b.test.ts'] }],
      }),
      'test/b.test.ts': `${header}import { describe } from 'bun:test';
test('solo', () => {});
describe('group', () => {
  for (const name of ['first', 'second']) test(name, () => {});
  test.skip('skip', () => {});
});
`,
      'test/c.test.ts': header + "test('c', () => {});\ntest('missing-time', () => {});\n",
      'test/d.test.ts': header + "test('d', () => {});\ntest('missing-line', () => {});\n",
    },
    async (f) => {
      const args = [
        '--preload',
        './scripts/report-fault.cjs',
        ...bunArgsOfGeneratedAffected,
        '--explain',
      ];
      const env = {
        REPORT_FAULT: 'timing',
        REPORT_FAULT_MARKER: join(f.signalsOutsideRepo, 'timing.log'),
      };
      const partial = expectSuccess(run(f, [...args, '--audit'], env));
      expect(partial.stdout.split('\n').filter((line) => line.startsWith('選択理由:'))).toEqual([
        '選択理由: test/b.test.ts ← 設定 src/input.ts（1250 ms） 最長: 5行目の2件で600 ms',
        '選択理由: test/a.test.ts ← Bun --changed; 依存記録 src/input.ts（25 ms）',
      ]);
      const full = expectSuccess(run(f, args, { ...env, REIN_FULL: '1' }));
      expect(full.stdout.split('\n').filter((line) => line.startsWith('全件実行:'))).toEqual([
        '全件実行: test/b.test.ts（1250 ms） 最長: 5行目の2件で600 ms',
        '全件実行: test/a.test.ts（25 ms）',
        '全件実行: test/d.test.ts（1 ms）',
        '全件実行: test/c.test.ts（時間不明）',
      ]);
    },
  );
});
