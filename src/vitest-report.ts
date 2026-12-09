import assert from 'node:assert/strict';
import { relativeInside } from './config.ts';
import { assertObject, isRecord, tryRead } from './values.ts';

function readFailedFiles(text: string, root: string) {
  const report: unknown = JSON.parse(text);
  assertObject(report);
  assert(Array.isArray(report.testResults), 'VitestのtestResultsが配列ではありません');
  const failed: string[] = [];
  for (const file of report.testResults) {
    assertObject(file);
    assert(typeof file.name === 'string', 'Vitestの結果のファイル名がありません');
    const path = relativeInside(root, file.name);
    assert(path !== undefined && path !== '', `写しの外のテストファイルです: ${file.name}`);
    assert(Array.isArray(file.assertionResults), 'VitestのassertionResultsが配列ではありません');
    const failedAssertion = file.assertionResults.some(
      (result) => isRecord(result) && result.status === 'failed',
    );
    if (failedAssertion || (typeof file.message === 'string' && file.message !== '')) {
      failed.push(path);
    }
  }
  return failed;
}

export function failedVitestFiles(text: string, root: string) {
  return tryRead(() => readFailedFiles(text, root));
}
