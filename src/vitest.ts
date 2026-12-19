import assert from 'node:assert/strict';
import type { parseCLI, Vitest } from 'vitest/node';
import { dirname, join } from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import {
  dependencyManifest,
  readObject,
  assertObject,
  assertStringArray,
  versionAtLeast,
} from './values.ts';
import { isAssurance, readConfig, repoPath, type FeedbackConfig } from './config.ts';
import { runSelection, selectQuality, type QualityRunInput } from './selection.ts';
import type { Run } from './command.ts';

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
  const resolvedExperimental = context.config.experimental;
  const recordsEnabled = Boolean(resolvedExperimental?.recordDependencies);
  const query = async (paths: string[], by: 'records' | 'importGraph') => {
    if (resolvedExperimental !== undefined && recordsEnabled) {
      resolvedExperimental.recordDependencies = by === 'records';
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
  const unrecordedQuality = quality.filter((file) => testsWithoutRecords.has(file));
  const targetsFor = async (paths: string[], insidePath?: string) => {
    const graph = await query(paths, 'importGraph');
    const saved = recordsEnabled
      ? (await query(paths, 'records')).filter((file) => !testsWithoutRecords.has(file))
      : [];
    const evidence = new Set([...graph, ...saved]);
    const targets = quality.filter((file) => evidence.has(file));
    if (
      insidePath !== undefined &&
      !targets.length &&
      evidence.size &&
      !isAssurance(insidePath, config)
    ) {
      assuranceOnly.set(insidePath, saved.length ? 'reachedByRecords' : graph);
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
      .filter(
        ([, evidence]) =>
          evidence === 'reachedByRecords' ||
          evidence.some((file) => !appearingInGraphForAnyInput.has(file)),
      )
      .map(([path]) => path),
  );
  const outsideTargets = outside.length ? await targetsFor(outside) : [];
  return {
    reached: Object.fromEntries(reached),
    alwaysSelected: [...unrecordedQuality, ...outsideTargets],
    unrecorded: unrecordedQuality,
    reachingOnlyAssurance: [...reachingOnlyAssurance],
  };
}

export async function queryVitestGraph(dir: string) {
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

function selectVitest(ctx: QualityRunInput) {
  return selectQuality(ctx, {
    async reach(changes, fullRunKnown) {
      if (fullRunKnown) {
        return undefined;
      }
      const inside = changes.filter(({ traceImports }) => traceImports).map(({ path }) => path);
      const outside = ctx.changes.otherChangedOutsideRoot;
      if (!inside.length && !outside.length) {
        return {};
      }
      const dir = await mkdtemp(join(tmpdir(), 'rein-vitest-graph-'));
      try {
        await writeFile(
          join(dir, 'input.json'),
          JSON.stringify({ inside, outside, quality: ctx.quality }),
        );
        const {
          outputs: [graph],
        } = await Bun.build({
          entrypoints: [join(import.meta.dir, 'vitest-graph.ts')],
          target: 'node',
          format: 'esm',
          minify: { whitespace: true, syntax: true },
        });
        assert(graph);
        await ctx.run(['node', '--input-type=module', '-e', await graph.text(), dir], {
          displayedArgv: ['node', 'vitest-graph', dir],
          cwd: ctx.root,
          stdout: 'ignore',
        });
        const result = readObject(join(dir, 'result.json'));
        assertObject(result.reached);
        const reached = new Map<string, string[]>();
        for (const [path, files] of Object.entries(result.reached)) {
          assertStringArray(files, path);
          reached.set(path, files);
        }
        const { alwaysSelected, unrecorded, reachingOnlyAssurance } = result;
        assertStringArray(alwaysSelected, 'alwaysSelected');
        assertStringArray(unrecorded, 'unrecorded');
        assertStringArray(reachingOnlyAssurance, 'reachingOnlyAssurance');
        return {
          reached,
          alwaysSelected,
          unrecorded,
          reachingOnlyAssurance: new Set(reachingOnlyAssurance),
        };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  });
}

export function excludePattern(root: string, path: string): string {
  const rootEscapedLikeTinyglobby = root.replace(/(?<!\\)([()[\]{}*?|]|^!|[!+@](?=\())/g, '\\$&');
  const pathMatchedLiterally = path.replace(/[\\()[\]{}!*+?@|]/g, '\\$&');
  return `${rootEscapedLikeTinyglobby}/${pathMatchedLiterally}`;
}

export function excludeArgs(root: string, paths: string[]) {
  return paths.flatMap((path) => ['--exclude', excludePattern(root, path)]);
}

export function vitestPackage(root: string) {
  const packagePath = dependencyManifest(root, 'vitest');
  const require = createRequire(packagePath);
  const installed = readObject(packagePath);
  assertObject(installed.bin);
  assert(typeof installed.bin.vitest === 'string', 'Vitestの公開CLIがありません');
  const cli = join(dirname(packagePath), installed.bin.vitest);
  assert(typeof installed.version === 'string', 'Vitestのバージョンがありません');
  return { require, cli, version: installed.version };
}

export async function listVitestTests(root: string, config: FeedbackConfig, run: Run) {
  const { cli } = vitestPackage(root);
  const dir = await mkdtemp(join(tmpdir(), 'rein-vitest-list-'));
  try {
    const listed = join(dir, 'tests.json');
    await run(['node', cli, 'list', '--filesOnly', `--json=${listed}`, ...config.testArgs], {
      cwd: root,
      stdout: 'capture',
    });
    const files: unknown = JSON.parse(await readFile(listed, 'utf8'));
    assert(Array.isArray(files), 'vitest listの結果がテストファイルの配列ではありません');
    return [
      ...new Set(
        files.map((item: unknown) => {
          assertObject(item);
          assert(typeof item.file === 'string', 'vitest listの結果にファイルのパスがありません');
          return repoPath(root, item.file);
        }),
      ),
    ];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function runVitestTests(ctx: QualityRunInput) {
  const { root, config, quality, run } = ctx;
  const { cli, version } = vitestPackage(root);
  const relatedCommand = versionAtLeast(version, '5.1.0')
    ? ['related', '--no-since-last-run']
    : ['related'];
  const exclude = excludeArgs(root, config.assurance);
  const selected = await selectVitest(ctx);
  return runSelection(selected, async (ready) => {
    const selection =
      ready.kind === 'all' ? ['run', ...quality] : [...relatedCommand, ...ready.files, '--run'];
    const dir = await mkdtemp(join(tmpdir(), 'feedback-vitest-'));
    try {
      const report = join(dir, 'results.json');
      await run([
        'node',
        cli,
        ...selection,
        ...config.testArgs,
        ...exclude,
        '--reporter=default',
        '--reporter=json',
        `--outputFile=${report}`,
      ]);
      const result: unknown = JSON.parse(await readFile(report, 'utf8'));
      assertObject(result);
      assert(
        result.success === true &&
          typeof result.numTotalTests === 'number' &&
          result.numTotalTests > 0,
        'Vitestが完了していません。候補0件または結果欠落',
      );
      assert(Array.isArray(result.testResults), 'Vitestのファイル結果がありません');
      assert(
        typeof result.numPassedTests === 'number' && result.numPassedTests > 0,
        '未実行: Vitestで成功したテストがありません',
      );
      if (!config.allowSkipped) {
        assert(
          result.numPassedTests === result.numTotalTests,
          '未実行: Vitestにskipまたはtodoがあります',
        );
      }
      const completed = new Set(
        result.testResults.map((item: unknown) => {
          assertObject(item);
          assert(typeof item.name === 'string', 'Vitest結果のファイル名が不正です');
          return repoPath(root, item.name);
        }),
      );
      assert(
        completed.size > 0 && completed.isSubsetOf(new Set(quality)),
        'Vitestの実行結果がquality集合と一致しません',
      );
      assert(
        ready.files.every((file) => completed.has(file)),
        'Vitestの選択したテストの結果が欠落しています',
      );
      console.log(`quality選択: ${completed.size}件（Vitestの実行結果）`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
