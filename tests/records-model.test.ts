import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

const root = join(import.meta.dir, '..');
const invariants = ['sound', 'noWaste', 'noLoss'];
const totalSamples = 20_000;
const batches = 4;

function simulate(step: string, samples = totalSamples) {
  const result = spawnSync(
    'bun',
    [
      '--bun',
      'node_modules/.bin/quint',
      'run',
      'models/records.qnt',
      '--backend=typescript',
      `--step=${step}`,
      '--invariants',
      ...invariants,
      `--max-samples=${samples}`,
      '--max-steps=12',
    ],
    { cwd: root, encoding: 'utf8' },
  );
  return { code: result.status, output: `${result.stdout}${result.stderr}` };
}

for (let batch = 1; batch <= batches; batch++) {
  test(`#364で直した規則は、計20,000通りの実行例で3つの不変条件を破らない（${batch}/${batches}）`, () => {
    const { code, output } = simulate('step', totalSamples / batches);
    expect(code, output).toBe(0);
    expect(output).toContain('[ok] No violation found');
  });
}

test.each([
  ['落ちたテストの記録を通った記録と区別しない規則', 'sound', 'stepFailedAsPassed'],
  ['記録の入力の中身を比べない規則', 'sound', 'stepIgnoreInputs'],
  ['入力の中身と保存時の比較元がともに同じときだけ記録を採る規則', 'noWaste', 'stepDigestAndBase'],
  ['1つでもテストが落ちたらすべての記録を消す規則', 'noLoss', 'stepDropAllOnFailure'],
])('%sは、不変条件のうち%sだけを破る', (_rule, broken, step) => {
  const { code, output } = simulate(step);
  expect(output).toContain(`❌ ${broken}`);
  for (const kept of invariants.filter((name) => name !== broken)) {
    expect(output).not.toContain(`❌ ${kept}`);
  }
  expect(code, output).not.toBe(0);
});
