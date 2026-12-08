import assert from 'node:assert/strict';
import type { parseCLI, Vitest } from 'vitest/node';
import { dirname, join } from 'node:path';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readObject, assertObject, versionAtLeast } from './values.ts';
import { isAssurance, repoPath } from './config.ts';
import { runtimePath } from './installed.ts';
import { runSelection, isFullRunInput, selectQuality, type QualityRunInput } from './selection.ts';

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

// 変更ごとの届くテストを、importのつながりと依存記録で照会します。
async function reachByVitest(
  context: Vitest,
  { root, config, quality, changes: { otherChangedOutsideRoot: outside } }: QualityRunInput,
  inside: string[],
) {
  const reached = new Map<string, string[]>();
  const assuranceOnly = new Map<string, true | string[]>();
  // experimental.recordDependenciesが有効だと、Vitestは手元の依存記録だけで到達先を決めます（vitest 5.1.2のRecordedModulesResolver）。
  // 記録はテストを実行した時点のimportで、取り込んだ変更でimportが増えても古いままです。
  // importのつながりは、実行時に組み立てたパスのimportを追えません。両方で照会し、どちらかで届くテストを届く先にします。
  // sinceLastRunは設定の解決でこの値を有効へ戻すため、作成時の指定ではなく解決後の値を切り替えます。
  const experimental = context.config.experimental;
  const records = Boolean(experimental?.recordDependencies);
  // assuranceにしか届かない変更を見分けるため、照会ではassuranceを除外しません。実行では除外します。
  const query = async (paths: string[], recorded: boolean) => {
    if (experimental !== undefined && records) {
      experimental.recordDependencies = recorded;
    }
    context.config.related = paths.map((path) => join(root, path));
    const specs = await context.getRelevantTestSpecifications();
    const files = specs.map((spec) => repoPath(root, spec.moduleId));
    // qualityでもassuranceでもない到達先は、collectとVitestの収集のずれである。黙って捨てると未実行を成功にしてしまう。
    const unknown = files.filter((file) => !quality.includes(file) && !isAssurance(file, config));
    assert(
      unknown.length === 0,
      `Vitestの到達先がquality集合と一致しません: ${unknown.join(', ')}`,
    );
    return files;
  };
  // 実在し、テストがimportしないruntime自身の照会に現れるテストは、変更が届いた根拠にしません。
  // テストがruntimeをimportしていれば、選ぶテストが増える側に倒れます。
  // 依存記録の照会は、記録のないテストをどの変更にも届くテストとして返します。
  // 記録のないqualityは、変更に届いた先とせず、変更によらず選びます。届く先のない変更を全件へ広げる判定を残すためです。
  const unrecorded = new Set(records ? await query([runtimePath], true) : []);
  const unrecordedQuality = quality.filter((file) => unrecorded.has(file));
  const targetsFor = async (paths: string[], insidePath?: string) => {
    const graph = await query(paths, false);
    const saved = records ? (await query(paths, true)).filter((file) => !unrecorded.has(file)) : [];
    const evidence = new Set([...graph, ...saved]);
    const targets = quality.filter((file) => evidence.has(file));
    if (
      insidePath !== undefined &&
      !targets.length &&
      evidence.size &&
      !isAssurance(insidePath, config)
    ) {
      // 記録で届けば十分。graphだけで届く場合は、どの入力でも現れるテストを除く。
      assuranceOnly.set(insidePath, saved.length ? true : graph);
    }
    return targets;
  };
  for (const path of inside) {
    // relatedとrecordDependenciesは照会ごとに変わるため、同じcontextで並行に照会しない。
    // oxlint-disable-next-line no-await-in-loop
    reached.set(path, await targetsFor([path], path));
  }
  const unloadable = new Set(assuranceOnly.size ? await query([runtimePath], false) : []);
  const reachingOnlyAssurance = new Set(
    [...assuranceOnly]
      .filter(([, evidence]) => evidence === true || evidence.some((file) => !unloadable.has(file)))
      .map(([path]) => path),
  );
  // 外の変更はまとめて照会し、どこにも届かなくても全件へ広げない。
  const outsideTargets = outside.length ? await targetsFor(outside) : [];
  return {
    reached,
    alwaysSelected: [...unrecordedQuality, ...outsideTargets],
    unrecorded: unrecordedQuality,
    reachingOnlyAssurance,
  };
}

async function selectVitest(ctx: QualityRunInput, apiPath: string) {
  const { config, quality } = ctx;
  return selectQuality(ctx, {
    async reach(changes, fullRunKnown) {
      if (fullRunKnown) {
        return undefined;
      }
      const inside = changes
        .map(({ path }) => path)
        .filter((path) => !quality.includes(path) && !isFullRunInput(path, ctx.changes, config));
      const pending = [...inside, ...ctx.changes.otherChangedOutsideRoot];
      if (pending.length === 0) {
        return {};
      }
      const api: unknown = await import(pathToFileURL(apiPath).href);
      vitestAPI(api);
      const parsed = api.parseCLI(['vitest', 'related', ...pending, ...config.testArgs, '--run']);
      // VitestのCLIは--excludeをcliExcludeへ移し、設定ファイルのexcludeへ足します（vitest 5.1.2のnormalizeCliOptions）。
      // parseCLIの結果はexcludeのままで、そのまま渡すと設定ファイルのexcludeを置き換えます。
      const { exclude: parsedExclude, related: _relatedSetPerQuery, ...options } = parsed.options;
      const context = await api.createVitest('test', {
        ...options,
        ...(parsedExclude === undefined ? {} : { cliExclude: [parsedExclude].flat() }),
        watch: false,
      });
      try {
        return await reachByVitest(context, ctx, inside);
      } finally {
        await context.close();
      }
    },
  });
}

/**
 * assuranceのファイル1つだけに当たる、--excludeのパターン。Vitestは--excludeをglobとして読みます。
 * Vitestが使うtinyglobby 0.2.17は、絶対パスのパターンの先頭を、記号を打ち消したcwdと突き合わせて外します。
 * rootの打ち消しがtinyglobbyのescapePath（POSIX）とずれると一致しないため、rootには同じ置換を使います。
 * 残りの相対パスは、記号とバックスラッシュをすべて打ち消して、文字どおりに当てます。
 */
export function excludePattern(root: string, path: string): string {
  const escapedRoot = root.replace(/(?<!\\)([()[\]{}*?|]|^!|[!+@](?=\())/g, '\\$&');
  return `${escapedRoot}/${path.replace(/[\\()[\]{}!*+?@|]/g, '\\$&')}`;
}

export async function runVitestTests(ctx: QualityRunInput) {
  const { root, config, quality, run } = ctx;
  const require = createRequire(join(root, 'package.json'));
  const packagePath = require.resolve('vitest/package.json');
  const installed = readObject(packagePath);
  assertObject(installed.bin);
  assert(typeof installed.bin.vitest === 'string', 'Vitestの公開CLIがありません');
  const cli = join(dirname(packagePath), installed.bin.vitest);
  assert(typeof installed.version === 'string', 'Vitestのバージョンがありません');
  const relatedCommand = versionAtLeast(installed.version, '5.1.0')
    ? ['related', '--no-since-last-run']
    : ['related'];
  const exclude = config.assurance.flatMap((path) => ['--exclude', excludePattern(root, path)]);
  // 到達先の照会でVitestがprocess.envへNODE_ENV=developmentなどを書き込むため、照会の前の環境を実行へ渡します。
  const env = { ...process.env };
  const selected = await selectVitest(ctx, require.resolve('vitest/node'));
  // テストが失敗しても表示が残るよう、実行の前に出します。
  return runSelection(selected, async (ready) => {
    const selection =
      ready.kind === 'all' ? ['run', ...quality] : [...relatedCommand, ...ready.files, '--run'];
    const dir = await mkdtemp(join(tmpdir(), 'feedback-vitest-'));
    try {
      const report = join(dir, 'results.json');
      await run(
        [
          process.execPath,
          cli,
          ...selection,
          ...config.testArgs,
          ...exclude,
          '--reporter=default',
          '--reporter=json',
          `--outputFile=${report}`,
        ],
        { env },
      );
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
        completed.size > 0 && [...completed].every((file) => quality.includes(file)),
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
