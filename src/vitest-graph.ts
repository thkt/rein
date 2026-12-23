import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { parseCLI, Vitest } from 'vitest/node';
import { isAssurance, readConfig, repoPath, type FeedbackConfig } from './config.ts';
import { assertObject, assertStringArray, readObject } from './values.ts';
import { vitestPackage } from './vitest-package.ts';
import { alwaysRun, assuranceReached, mergeTargets } from './vitest-reach.ts';

type VitestAPI = {
  parseCLI: typeof parseCLI;
  createVitest: (mode: 'test', options: Record<string, unknown>) => Promise<Vitest>;
};

function vitestAPI(value: unknown): asserts value is VitestAPI {
  assertObject(value);
  assert(
    typeof value.parseCLI === 'function' && typeof value.createVitest === 'function',
    '導入版Vitestの公開収集APIを利用できません',
  );
}

async function reachByImportGraphAndRecords(
  context: Vitest,
  root: string,
  config: FeedbackConfig,
  quality: string[],
  outside: string[],
  inside: string[],
) {
  const qualitySet = new Set(quality);
  const reached = new Map<string, string[]>();
  const assuranceOnly = new Map<string, 'reachedByRecords' | string[]>();
  const { experimental } = context.config;
  const recordsEnabled = experimental.recordDependencies === true;
  const query = async (paths: string[], by: 'records' | 'importGraph') => {
    if (recordsEnabled) {
      experimental.recordDependencies = by === 'records';
    }
    context.config.related = paths.map((path) => join(root, path));
    const specs = await context.getRelevantTestSpecifications();
    const files = specs.map((spec) => repoPath(root, spec.moduleId));
    const neitherQualityNorAssurance = files.filter(
      (file) => !qualitySet.has(file) && !isAssurance(file, config),
    );
    assert(
      neitherQualityNorAssurance.length === 0,
      `Vitestの到達先がquality集合と一致しません: ${neitherQualityNorAssurance.join(', ')}`,
    );
    return files;
  };
  const fileNoTestImports = '.rein-records/no-test-imports';
  const testsWithoutRecords = new Set(
    recordsEnabled ? await query([fileNoTestImports], 'records') : [],
  );
  const targetsFor = async (paths: string[], insidePath?: string) => {
    const graph = await query(paths, 'importGraph');
    const records = recordsEnabled ? await query(paths, 'records') : [];
    const { targets, hasEvidence, fromRecords } = mergeTargets(
      quality,
      graph,
      records,
      testsWithoutRecords,
    );
    if (
      insidePath !== undefined &&
      !targets.length &&
      hasEvidence &&
      !isAssurance(insidePath, config)
    ) {
      assuranceOnly.set(insidePath, fromRecords ? 'reachedByRecords' : graph);
    }
    return targets;
  };
  for (const path of inside) {
    // oxlint-disable-next-line no-await-in-loop
    reached.set(path, await targetsFor([path], path));
  }
  const appearingInGraphForAnyInput = new Set(
    assuranceOnly.size ? await query([fileNoTestImports], 'importGraph') : [],
  );
  const reachingOnlyAssurance = new Set(
    [...assuranceOnly]
      .filter(([, evidence]) => assuranceReached(evidence, appearingInGraphForAnyInput))
      .map(([path]) => path),
  );
  const outsideTargets = outside.length ? await targetsFor(outside) : [];
  return {
    reached: Object.fromEntries(reached),
    ...alwaysRun(quality, testsWithoutRecords, outsideTargets),
    reachingOnlyAssurance: [...reachingOnlyAssurance],
  };
}

async function queryVitestGraph(dir: string) {
  const root = process.cwd();
  const config = readConfig(root);
  const { quality, inside, outside } = readObject(join(dir, 'input.json'));
  assertStringArray(quality, 'quality');
  assertStringArray(inside, 'inside');
  assertStringArray(outside, 'outside');
  const pending = [...inside, ...outside];
  const apiPath = vitestPackage(root).require.resolve('vitest/node');
  const api: unknown = await import(pathToFileURL(apiPath).href);
  vitestAPI(api);
  const parsed = api.parseCLI(['vitest', 'related', ...pending, ...config.testArgs, '--run']);
  const { exclude: excludeThatWouldReplaceConfigExclude, ...parsedOptions } = parsed.options;
  const options = Object.fromEntries(
    Object.entries(parsedOptions).filter(([key]) => key !== 'related'),
  );
  const context = await api.createVitest('test', {
    ...options,
    ...(excludeThatWouldReplaceConfigExclude === undefined
      ? {}
      : { cliExclude: [excludeThatWouldReplaceConfigExclude].flat() }),
    watch: false,
  });
  try {
    const result = await reachByImportGraphAndRecords(
      context,
      root,
      config,
      quality,
      outside,
      inside,
    );
    await writeFile(join(dir, 'result.json'), JSON.stringify(result), { flag: 'wx' });
  } finally {
    await context.close();
  }
}

const dir = process.argv[1];
assert(dir !== undefined && dir !== '');
await queryVitestGraph(dir);
