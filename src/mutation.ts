import assert from 'node:assert/strict';
import { matchesAny, mutantsRecordFile } from './config.ts';
import type { FeedbackConfig } from './config.ts';
import { comparisonBase } from './changes.ts';
import { changesWithStatus } from './git.ts';

async function changesOutsideImprovement(root: string, config: FeedbackConfig) {
  const changes = await changesWithStatus(root, comparisonBase(root, config));
  return changes.flatMap(({ status, path }) => {
    if (path.startsWith('../')) {
      return [`${path}（package.jsonのディレクトリの外の変更）`];
    }
    if (path.startsWith('.github/')) {
      return [`${path}（.github/の下の変更）`];
    }
    if (status === 'A') {
      return [];
    }
    if (status === 'D') {
      return [`${path}（比較元にあるファイルの削除）`];
    }
    const editable =
      status === 'M' && (path === mutantsRecordFile || matchesAny(path, config.testGlobs));
    return editable ? [] : [`${path}（テストのファイルと${mutantsRecordFile}の外の変更）`];
  });
}

export async function assertNoChangesOutsideImprovement(root: string, config: FeedbackConfig) {
  const outside = await changesOutsideImprovement(root, config);
  assert(
    outside.length === 0,
    `改善の処理が変えてよいファイルの外の変更があります: ${outside.join(', ')}`,
  );
}
