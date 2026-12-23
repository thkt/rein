import { completedRun, passStatus, fileStatus } from './vitest-policy.ts';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { readObject, assertObject, assertStringArray } from './values.ts';
import { repoPath, type FeedbackConfig } from './config.ts';
import { runSelection, selectQuality, type QualityRunInput } from './selection.ts';
import type { Run } from './command.ts';
import { vitestPackage } from './vitest-package.ts';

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
  const { cli } = vitestPackage(root);
  const exclude = excludeArgs(root, config.assurance);
  const selected = await selectVitest(ctx);
  return runSelection(selected, async (ready) => {
    const selection =
      ready.kind === 'all'
        ? ['run', ...quality]
        : ['related', '--no-since-last-run', ...ready.files, '--run'];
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
        completedRun(result.success, result.numTotalTests),
        'Vitestが完了していません。候補0件または結果欠落',
      );
      assert(Array.isArray(result.testResults), 'Vitestのファイル結果がありません');
      const passed = passStatus(result.numPassedTests, result.numTotalTests, config.allowSkipped);
      assert(passed !== 'empty', '未実行: Vitestで成功したテストがありません');
      assert(passed !== 'skipped', '未実行: Vitestにskipまたはtodoがあります');
      const completed = new Set(
        result.testResults.map((item: unknown) => {
          assertObject(item);
          assert(typeof item.name === 'string', 'Vitest結果のファイル名が不正です');
          return repoPath(root, item.name);
        }),
      );
      const status = fileStatus(quality, ready.files, completed);
      assert(status !== 'outside', 'Vitestの実行結果がquality集合と一致しません');
      assert(status !== 'missing', 'Vitestの選択したテストの結果が欠落しています');
      console.log(`quality選択: ${completed.size}件（Vitestの実行結果）`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
