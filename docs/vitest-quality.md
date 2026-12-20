# Vitest の quality 所属判定を実際の到達先照会で比較する

[#550](https://github.com/thkt/rein/issues/550) の検証。5,000件全てに届く場合でも、Node 起動を含む照会時間に安定した短縮は確認できなかった。選択結果と対象外の診断は検証した全例で一致した。

## 時間とメモリ

Mac Studio（M1 Max、macOS 26.7.3）、Node 26.15.1、Bun 1.5.0、Vitest 5.1.2。
A は 5e46051（includes）、B は b51ca4d（Set）。この間の差分は Set 生成と所属判定の2箇所のみ。tack-verify（tack 621464e）で毎回独立して依存を導入し、A → B → B → A の順で実行した。並行作業の本計測・全件検査とは共通ロックで直列化した。

各環境で10件から5,000件へ増やし、各規模で全件に届く共有入力と先頭1件に届く入力を交互に4周した。依存記録は無効。各照会に新しい Node を使い、実運用と同じ Bun.build 済みのグラフ照会を起動して終了まで測った。Vitest の起動、グラフ構築、結果書き込み、終了処理を含む。依存導入、バンドル、テスト本体の実行は含まない。RSS はグラフ照会終了時に Node が報告したプロセスの最大常駐メモリ。

初周を分けた後の各6回の中央値（最小–最大）。時間は ms、RSS は MiB。

| quality | 到達 | A 時間 | B 時間 | A RSS | B RSS |
|---:|---:|---:|---:|---:|---:|
| 10 | 全件 | 176.0 (170.7–179.1) | 175.3 (166.7–178.7) | 128.07 (127.47–128.77) | 127.95 (127.84–128.52) |
| 10 | 1 | 172.95 (163.9–177.5) | 175.05 (168.7–177.5) | 128.03 (127.53–129.25) | 128.15 (127.81–128.42) |
| 5,000 | 全件 | 753.7 (744.6–809.9) | 768.5 (724.7–817.0) | 230.05 (229.42–230.91) | 230.10 (229.97–230.73) |
| 5,000 | 1 | 643.05 (625.2–712.8) | 671.3 (627.7–725.7) | 219.05 (218.44–219.17) | 219.14 (218.92–219.31) |

各規模で最初の共有入力は10件で A 637.9 / 869.6 ms、B 657.7 / 647.2 ms、5,000件で A 1853.0 / 1792.0 ms、B 1749.4 / 1980.4 ms。後続は同じ作業場所の変換キャッシュを利用できる。初周の1件入力は共有入力の後に走るため、キャッシュのない状態の比較には使えない。

5,000件で同じ周の「全件 − 1件」の中央値は A 116.8 ms、B 96.8 ms。1件側も版ごとに揺れており、この差には到達先の列挙と出力の差も含まれる。所属判定だけの短縮量とは断定できない。実プロジェクト、複数変更の連続照会、記録有効時の性能、affected 全体は未計測。

別試行で Set 生成の直前・直後に `process.memoryUsage().heapUsed` を読み、A では同じ位置で連続して読んだ。各規模8回（初周込み）で値は全て同じだった。A は3,240 B、B は10件で3,832 B、5,000件で331,232 B。対照を引いた差は **592 B と327,992 B（約320 KiB）**。生成中の一時割り当ても含み得る。GC 後の保持量や子プロセスを含む総メモリは未測定。

## 判定の対照

[#562](https://github.com/thkt/rein/pull/562) で報告された模擬入力12通りを踏まえ、実際の Vitest で次の境界を両版とも同じ期待値に照合した。結果の4フィールドを配列順まで比較した。以下は拡張子 `.test.ts` を省略する。

- quality を `[b,a,b]` とすると、共通 import にはそのまま `[b,a,b]` が返った。a を quality から外すと終了コード1で「Vitestの到達先がquality集合と一致しません: a.test.ts」になった。
- guard だけが読むファイルと誰も読まないファイルはともに到達配列が空で、前者だけが `reachingOnlyAssurance` に入った。
- ルートの一つ上にある入力を a だけが import する。記録無効時は `alwaysSelected=[a]`、有効で未記録なら `unrecorded=[b,a,b]` と `alwaysSelected=[b,a,b,a]` になった。
- 実際に3テストを走らせて記録すると、式で組み立てた動的 import の到達先が空から `[a]` へ変わり、未記録は空、常時選択は `[a]` に戻った。

## 再現

以下の2つの JavaScript ブロックを順に `query.mjs`、`heap.mjs` として同じ一時ディレクトリに保存する。リポジトリ直下から実行する。`heap.mjs` は計測用に使い捨ての checkout 内のソースを書き換えるので、必ず tack-verify 経由で実行する。

```sh
D=/absolute/path/to/scripts
for ref in 5e46051 b51ca4d b51ca4d 5e46051; do
  ~/.local/bin/tack-verify "$ref" -- bun "$D/query.mjs" bench
done
for ref in 5e46051 b51ca4d; do
  ~/.local/bin/tack-verify "$ref" -- bun "$D/query.mjs" control
  ~/.local/bin/tack-verify "$ref" -- bun "$D/heap.mjs" heap
done
```

`bench` の各行は quality 件数、入力、周回（0始まり）、ms、MiB。`heap` では標準エラーの件数とバイト数だけを集計する。

<details>
<summary>query.mjs</summary>

```js
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync as write } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const build = await Bun.build({
  entrypoints: ["src/vitest-graph.ts"],
  target: "node",
  format: "esm",
  minify: { whitespace: true, syntax: true },
});
assert(build.success);
const graph = await build.outputs[0].text();
const cwd = resolve("probe");
mkdirSync(cwd);
process.chdir(cwd);
const a = "a.test.ts",
  b = "b.test.ts",
  guard = "guard.test.ts";
const config = (records = false) => {
  write(
    ".rein.json",
    JSON.stringify({ runner: "vitest", testGlobs: ["*.test.ts"], assurance: [guard] }),
  );
  write(
    "vitest.config.mjs",
    `export default {test:{experimental:{recordDependencies:${records}}}}`,
  );
};
function query(quality, inside, outside = [], invalid = false) {
  rmSync("result.json", { force: true });
  write("input.json", JSON.stringify({ quality, inside, outside }));
  const start = performance.now();
  const child = spawnSync(
    "node",
    ["--input-type=module", "-e", graph + "\nconsole.log(process.resourceUsage().maxRSS)", cwd],
    { cwd, encoding: "utf8" },
  );
  const ms = performance.now() - start;
  if (process.argv[2] === "heap") console.error(child.stderr.trim());
  if (invalid) {
    assert.equal(child.status, 1);
    assert.match(
      child.stderr,
      /AssertionError \[ERR_ASSERTION\]: Vitestの到達先がquality集合と一致しません: a\.test\.ts\n/,
    );
    return;
  }
  assert.equal(child.status, 0, child.stderr.slice(-1500));
  const rss = Number(child.stdout.trim().split("\n").at(-1)) / 1024;
  assert(rss > 0);
  return { ms, rss, result: JSON.parse(readFileSync("result.json", "utf8")) };
}
config();
if (process.argv[2] === "control") {
  for (const file of ["shared", "guard", "none", "dyn", "../external"])
    write(file + ".ts", "export const x=1");
  const body = "import {test} from 'vitest'; test('ok',()=>{});";
  write(
    a,
    "import './shared.ts'; import '../external.ts'; await import(['.', 'dyn.ts'].join('/'));" +
      body,
  );
  write(b, "import './shared.ts';" + body);
  write(guard, "import './guard.ts';" + body);
  const quality = [b, a, b];
  const run = () =>
    query(quality, ["shared.ts", "guard.ts", "none.ts", "dyn.ts"], ["../external.ts"]).result;
  const initial = run();
  console.log(JSON.stringify(initial));
  assert.deepEqual(initial, {
    reached: { "shared.ts": quality, "guard.ts": [], "none.ts": [], "dyn.ts": [] },
    alwaysSelected: [a],
    unrecorded: [],
    reachingOnlyAssurance: ["guard.ts"],
  });
  query([b], ["shared.ts"], [], true);
  config(true);
  const empty = run();
  console.log(JSON.stringify(empty));
  assert.deepEqual(empty, { ...initial, unrecorded: quality, alwaysSelected: [...quality, a] });
  const seed = spawnSync("node", ["../node_modules/vitest/vitest.mjs", "run"], {
    cwd,
    stdio: "inherit",
  });
  assert.equal(seed.status, 0);
  const saved = run();
  console.log(JSON.stringify(saved));
  assert.deepEqual(saved, { ...initial, reached: { ...initial.reached, "dyn.ts": [a] } });
} else {
  write("shared.ts", "export const x=1");
  write("single.ts", "export const x=1");
  const quality = [];
  for (const n of [10, 5000]) {
    while (quality.length < n) {
      const file = quality.length + ".test.ts";
      write(file, "import './shared.ts';" + (quality.length ? "" : "import './single.ts';"));
      quality.push(file);
    }
    for (let i = 0; i < 4; i++) {
      for (const path of ["shared.ts", "single.ts"]) {
        const { ms, rss, result } = query(quality, [path]);
        assert.deepEqual(result, {
          reached: { [path]: path === "shared.ts" ? quality : [quality[0]] },
          alwaysSelected: [],
          unrecorded: [],
          reachingOnlyAssurance: [],
        });
        console.log(n, path, i, ms.toFixed(1), rss.toFixed(2));
      }
    }
  }
}
```

</details>

<details>
<summary>heap.mjs</summary>

```js
// Only run in the disposable checkout prepared by tack-verify.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
const file = "src/vitest.ts";
const source = readFileSync(file, "utf8");
const match =
  /(?:  const qualitySet = new Set\(quality\);\n)?  const reached = new Map<string, string\[\]>\(\);/;
assert(match.test(source));
const measured = source.replace(
  match,
  (block) =>
    "  const before = process.memoryUsage().heapUsed;\n" +
    block.replace(
      "  const reached",
      "  console.error(quality.length, process.memoryUsage().heapUsed - before);\n  const reached",
    ),
);
writeFileSync(file, measured);
await import("./query.mjs");
```

</details>
