import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classification } from './classification.ts';
import type { Run } from './command.ts';
import { matchesAny, mutantsRecordFile, readConfig } from './config.ts';
import { gitText } from './git.ts';
import { installedDirectory } from './installed.ts';
import { lockfileNames } from './lockfiles.ts';
import { recordedInputs } from './records.ts';
import { assertObject, errorMessage, existingText } from './values.ts';
import { vitestPackage } from './vitest.ts';

const outputLimit = 64 * 1024 * 1024;

const testNameNoTestHas = '^rein-never-matches$';

export async function unreadInputs(root: string, run: Run) {
  const config = readConfig(root);
  const { all } = await classification(root, config, run);
  const settled = new Set([
    ...all,
    'package.json',
    'tsconfig.json',
    '.rein.json',
    mutantsRecordFile,
    ...lockfileNames,
  ]);
  const configured = [
    ...config.globalChanges,
    ...config.ignoredChanges,
    ...config.dependencies.flatMap(({ inputs }) => inputs),
  ];
  const candidates = gitText(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
    .split('\0')
    .filter(
      (path) =>
        path !== '' &&
        !settled.has(path) &&
        !path.startsWith(`${installedDirectory}/`) &&
        !matchesAny(path, configured),
    )
    .sort();
  if (config.runner === 'bun') {
    const read = recordedInputs(root);
    assert(read, '依存記録がありません。先にcheck:affectedで全qualityを成功させてください');
    return candidates.filter((path) => !read.has(path));
  }
  const { cli } = vitestPackage(root);
  const dir = await mkdtemp(join(tmpdir(), 'rein-unread-'));
  try {
    return candidates.filter((path, index) => {
      const report = join(dir, `${index}.json`);
      const args = [
        cli,
        'related',
        path,
        '--run',
        '--passWithNoTests',
        '-t',
        testNameNoTestHas,
        ...config.testArgs,
        '--reporter=json',
        `--outputFile=${report}`,
      ];
      const result = spawnSync('node', args, {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: outputLimit,
      });
      assert(!result.error, `nodeを起動できません: ${errorMessage(result.error)}`);
      const output = `${result.stdout}${result.stderr}`;
      assert(
        result.status === 0,
        `vitest related ${path}が終了${result.status ?? 'シグナル'}で終わりました\n${output}`,
      );
      const written = existingText(report);
      assert(written !== undefined, `vitest related ${path}が結果を書きませんでした\n${output}`);
      const related: unknown = JSON.parse(written);
      assertObject(related);
      assert(
        Array.isArray(related.testResults),
        `vitest related ${path}の結果にファイルの一覧がありません`,
      );
      return related.testResults.length === 0;
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
