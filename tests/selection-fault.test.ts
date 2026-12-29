import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { cp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { probeCases } from '../src/bun-report.ts';
import { expectSuccess } from './support/command-exit.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';
import { isRecord } from './support/json.ts';
import {
  config,
  files,
  header,
  installedFixture,
  internalRecordFile,
  run,
  type Fixture,
} from './support/rein-batch.ts';

useDefaultTimeout();

const weak = 'test/a.test.ts';
const precise = 'test/b.test.ts';
const unrelated = 'test/c.test.ts';
const assurance = 'test/slow.test.ts';
const quality = [weak, precise, unrelated];
const input = 'value.txt';
const readsValue =
  header +
  "import { readFileSync } from 'node:fs'; const value = Number(readFileSync('value.txt', 'utf8'));\n";

async function normalSelection(f: Fixture, drop: boolean) {
  const repo = join(f.signalsOutsideRepo, drop ? 'missing' : 'complete');
  await cp(f.repo, repo, { recursive: true });
  if (drop) {
    const path = internalRecordFile(repo);
    const data: unknown = JSON.parse(await readFile(path, 'utf8'));
    assert(isRecord(data) && isRecord(data.tests));
    expect(Object.keys(data.tests).toSorted()).toEqual(quality);
    const entry = data.tests[precise];
    assert(isRecord(entry) && isRecord(entry.inputs));
    expect(entry.inputs[input]).toBeString();
    delete entry.inputs[input];
    await writeFile(path, JSON.stringify(data));
  }
  const { output } = expectSuccess(run({ ...f, repo }, ['run', 'check:affected', '--explain']));
  expect(output).not.toContain('選択理由: ' + assurance);
  return new Set(quality.filter((file) => output.includes('選択理由: ' + file + ' ←')));
}

async function probe(f: Fixture, file: string, mode: string) {
  const report = join(f.runnerTmpdirOutsideRepo, crypto.randomUUID() + '.xml');
  const result = run(f, ['test', './' + file, '--reporter=junit', '--reporter-outfile', report], {
    PROBE_MODE: mode,
  });
  const { failed } = probeCases(await readFile(report, 'utf8'), f.repo, file, 'review');
  expect(result.code, result.output).toBe(failed.length ? 1 : 0);
  return failed.length > 0;
}

async function failedQuality(f: Fixture, mode: string) {
  const failures = [];
  for (const file of quality) {
    try {
      if (await probe(f, file, mode)) {
        failures.push(file);
      }
    } catch (error) {
      assert(error instanceof Error && error.message.includes('期待値の不一致を確認できません'));
      return undefined;
    }
  }
  return failures;
}

function classify(selected: Set<string>, failures: string[] | undefined) {
  if (!failures) {
    return '実行不能';
  }
  if (failures.some((file) => selected.has(file))) {
    return '選択内で検出';
  }
  return failures.length ? '選択外だけで検出' : '全qualityで見逃し';
}

test('同じ故障で依存1件の欠落とqualityの見逃しを区別し、assuranceは判定に含めない', async () => {
  await installedFixture(
    {
      ...files,
      '.rein/config.json': JSON.stringify({ ...config, assurance: [assurance] }),
      [input]: '1',
      [weak]: readsValue + "test('positive', () => expect(value).toBeGreaterThan(0));",
      [precise]:
        readsValue +
        `test('exact', () => {
      if (process.env.PROBE_MODE === 'broken' && value === 3) throw new Error('runner unavailable');
      if (process.env.PROBE_MODE === 'weak') expect(value).toBeGreaterThan(0);
      else expect(value).toBe(2);
    });`,
      [unrelated]: files['test/b.test.ts'],
      [assurance]: readsValue + "test('slow', () => expect(value).toBe(2));",
    },
    async (f) => {
      const path = join(f.repo, input);
      await writeFile(path, '2');
      expectSuccess(run(f, ['run', 'check:affected'], { REIN_FULL: '1' }));
      const records = () => readFile(internalRecordFile(f.repo), 'utf8');
      const before = await records();
      const complete = await normalSelection(f, false);
      const missing = await normalSelection(f, true);
      expect(complete).toEqual(new Set([weak, precise]));
      expect(missing).toEqual(new Set([weak]));
      for (const mode of ['exact', 'weak', 'broken']) {
        expect(await failedQuality(f, mode)).toEqual([]);
      }
      expect(await probe(f, assurance, 'baseline')).toBe(false);
      await writeFile(path, '3');
      const detected = await failedQuality(f, 'exact');
      expect(detected).toEqual([precise]);
      expect(classify(complete, detected)).toBe('選択内で検出');
      expect(classify(missing, detected)).toBe('選択外だけで検出');
      expect(classify(missing, await failedQuality(f, 'weak'))).toBe('全qualityで見逃し');
      expect(classify(missing, await failedQuality(f, 'broken'))).toBe('実行不能');
      expect(await probe(f, assurance, 'fault')).toBe(true);
      expect(await records()).toBe(before);
    },
  );
});
