import assert from 'node:assert/strict';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { probeCases, probeCommand } from './bun-report.ts';
import { commandRunner } from './command.ts';
import { matchesAny, readConfig, repoPath } from './config.ts';
import { bunTestCopies } from './mutation-copy.ts';
import { assertRepoRelativePath } from './values.ts';

function sampler(root: string, file: string, before: string) {
  const config = readConfig(root);
  assert(config.runner === 'bun' && process.versions.bun, 'measureはBun専用です');
  assertRepoRelativePath(file);
  assert(
    !file.split('/').some((part) => part === '.git' || part === 'node_modules') &&
      repoPath(root, file) === file &&
      matchesAny(file, config.testGlobs),
    '対象テストの実ファイルを指定してください',
  );
  const source = {
    before: readFileSync(resolve(root, before)),
    after: readFileSync(join(root, file)),
  };
  const run = commandRunner('improve measure');
  const withCopy = bunTestCopies(root);

  return (version: 'before' | 'after') =>
    withCopy(async (copy) => {
      const path = join(copy.root, file);
      assert(
        realpathSync(path) === path && readFileSync(path).equals(source.after),
        '計測中に対象テストが変わりました',
      );
      writeFileSync(path, source[version]);
      const options = { cwd: copy.root, env: copy.env, stdout: 'capture' as const };
      if (config.prepare.length) {
        await run(config.prepare, options);
        assert(readFileSync(path).equals(source[version]), 'prepareで対象テストが変わりました');
      }
      const argv = probeCommand(config, file, copy.report);
      const start = performance.now();
      await run(argv, options);
      const ms = performance.now() - start;
      const xml = readFileSync(copy.report, 'utf8');
      return { ms, tests: probeCases(xml, copy.root, file, 'measure').tests };
    });
}

export function speedBaseline(root: string, file: string, before: string) {
  return sampler(root, file, before)('before');
}

export type Sample = { version: 'before' | 'after'; ms: number };

export async function measure(
  root: string,
  file: string,
  before: string,
  samples?: Sample[],
  expected?: string[],
) {
  const sample = sampler(root, file, before);
  let tests = expected;
  const order = ['before', 'after', 'after', 'before', 'before', 'after'] as const;
  const runs = await Array.fromAsync(order, async (version) => {
    const result = await sample(version);
    samples?.push({ version, ms: result.ms });
    tests ??= result.tests;
    assert(isDeepStrictEqual(tests, result.tests), '実行したテスト名が一致しません');
    return { version, ms: result.ms };
  });
  const median = (version: 'before' | 'after') =>
    runs
      .filter((r) => r.version === version)
      .map((r) => r.ms)
      .toSorted((a, b) => a - b)[1];
  return { file, tests, runs, beforeMs: median('before'), afterMs: median('after') };
}
