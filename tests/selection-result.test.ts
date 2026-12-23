import { expect, test } from 'bun:test';
import { outcome, rate, readResult } from '../scripts/selection-result.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

test('選択外だけで検出した故障を分子にし、全件未検出や不確かな結果は母数から除く', () => {
  const selected = { valid: true, files: ['a'], failed: [] };
  const full = { valid: true, files: ['a', 'b'], failed: ['b'] };
  const results = [
    outcome(selected, full),
    outcome({ ...selected, failed: ['a'] }, { ...full, failed: ['a', 'b'] }),
    outcome(selected, { ...full, failed: [] }),
    outcome({ ...selected, valid: false }, full),
    outcome(selected, { ...full, failed: ['a'] }),
  ];
  expect(results).toEqual(['outside', 'inside', 'undetected', 'unknown', 'unstable']);
  expect(rate(results)).toEqual({ missed: 1, detected: 2, ratio: 0.5 });
  expect(rate(['unknown']).ratio).toBeNull();
});

test('全件の欠落・skip・終了状態の不一致を成功に数えない', () => {
  const log = 'RESULT a true\n 1 pass\n 0 fail\n';
  const quality = ['a', 'b'];
  expect(readResult(log, 0, quality, false).valid).toBe(true);
  expect(readResult(log, 0, quality, true).valid).toBe(false);
  expect(readResult(log, 1, quality, false).valid).toBe(false);
  expect(readResult(log + ' 1 skip\n', 0, quality, false)).toMatchObject({
    valid: false,
    skipped: 1,
  });
});

test('Bun の差分選択と補完実行の件数を合わせ、証拠のない0件は判定不能にする', () => {
  const quality = ['a', 'b'];
  const log = 'RESULT a true\n 1 pass\n 0 fail\nRESULT b false\n 0 pass\n 1 fail\n';
  expect(readResult(log, 1, quality, false)).toMatchObject({
    valid: true,
    files: quality,
    failed: ['b'],
  });
  expect(readResult('', 0, quality, false).valid).toBe(false);
});
