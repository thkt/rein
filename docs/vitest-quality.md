# Vitest の quality 所属判定を実際の到達先照会で比較する

[#550](https://github.com/thkt/rein/issues/550) の検証。5,000件全てに届く照会で、当初の `tests/unit/N.test.ts` 配置では後続6回の中央値が902.4 msから776.25 msへ約14%短縮した。ルート直下の `N.test.ts` では試行範囲が重なり、安定した短縮を確認できなかった。選択結果と対象外の診断は検証した全例で一致した。

## 時間とメモリ

Mac Studio（M1 Max、macOS 26.7.3）、Node 26.15.1、Bun 1.5.0、Vitest 5.1.2。
A は 5e46051（includes）、B は b51ca4d（Set）。この間の差分は Set 生成と所属判定の2箇所のみ。tack-verify（tack 621464e）で毎回独立して依存を導入し、A → B → B → A の順で実行した。並行作業の本計測・全件検査とは共通ロックで直列化した。

各環境で10件から5,000件へ増やし、各規模で全件に届く共有入力と先頭1件に届く入力を交互に4周した。依存記録は無効。各照会に新しい Node を使い、実運用と同じ Bun.build 済みのグラフ照会を起動して終了まで測った。Vitest の起動、グラフ構築、結果書き込み、終了処理を含む。依存導入、バンドル、テスト本体の実行は含まない。RSS はグラフ照会終了時に Node が報告したプロセスの最大常駐メモリ。

両配置で全周の結果4フィールドを検査した。共有入力なら quality 全件を元の順序で、単独入力なら先頭1件だけを返し、他の3配列は空になることを両版で確認した。

初周を分けた後の各6回の中央値（最小–最大）。時間は ms、RSS は MiB。

### 対照 `N.test.ts`（初回の調査）

| quality | 到達 | A 時間 | B 時間 | A RSS | B RSS |
|---:|---:|---:|---:|---:|---:|
| 10 | 全件 | 176.0 (170.7–179.1) | 175.3 (166.7–178.7) | 128.07 (127.47–128.77) | 127.95 (127.84–128.52) |
| 10 | 1 | 172.95 (163.9–177.5) | 175.05 (168.7–177.5) | 128.03 (127.53–129.25) | 128.15 (127.81–128.42) |
| 5,000 | 全件 | 753.7 (744.6–809.9) | 768.5 (724.7–817.0) | 230.05 (229.42–230.91) | 230.10 (229.97–230.73) |
| 5,000 | 1 | 643.05 (625.2–712.8) | 671.3 (627.7–725.7) | 219.05 (218.44–219.17) | 219.14 (218.92–219.31) |

各規模で最初の共有入力は10件で A 637.9 / 869.6 ms、B 657.7 / 647.2 ms、5,000件で A 1853.0 / 1792.0 ms、B 1749.4 / 1980.4 ms。後続は同じ作業場所の変換キャッシュを利用できる。初周の1件入力は共有入力の後に走るため、キャッシュのない状態の比較には使えない。

5,000件で同じ周の「全件 − 1件」の中央値は A 116.8 ms、B 96.8 ms。1件側も版ごとに揺れており、この差には到達先の列挙と出力の差も含まれる。所属判定だけの短縮量とは断定できない。実プロジェクト、複数変更の連続照会、記録有効時の性能、affected 全体は未計測。

別試行で Set 生成の直前・直後に `process.memoryUsage().heapUsed` を読み、A では同じ位置で連続して読んだ。この短いパスでの初回調査に限り、各規模8回（初周込み）の値が各版内で一致した。A は3,240 B、B は10件で3,832 B、5,000件で331,232 B。対照を引いた差は **592 B と327,992 B（約320 KiB）**。生成中の一時割り当ても含み得る。GC 後の保持量や子プロセスを含む総メモリは未測定。

### #550 の配置 `tests/unit/N.test.ts`（追加調査）

ファイルを実際に2階層下に置き、testGlobs を `tests/unit/*.test.ts`、共有入力と単独入力への import を `../../shared.ts` と `../../single.ts` に変更した。同じ Mac Studio で前回と別の時間帯に ABBA を実施した。以下は後続各6回。

| quality | 到達 | A 時間 | B 時間 | A RSS | B RSS |
|---:|---:|---:|---:|---:|---:|
| 10 | 全件 | 165.85 (162.6–167.2) | 167.15 (164.9–167.7) | 128.055 (127.91–128.13) | 128.35 (127.34–128.58) |
| 10 | 1 | 166.3 (163–173.3) | 167.75 (165.3–172) | 128.225 (127.88–128.5) | 128.1 (127.83–128.23) |
| 5,000 | 全件 | 902.4 (892.8–957.3) | 776.25 (773.8–784.8) | 229.535 (229.02–230) | 230.205 (229.03–231.03) |
| 5,000 | 1 | 668.3 (665.7–723.5) | 669.45 (664–731.4) | 223.205 (218.81–225.39) | 219.41 (218.83–226.17) |

初周のみの各2回。単独入力はこの周でも共有入力の後に走る。

| quality | 到達 | A 時間 | B 時間 | A RSS | B RSS |
|---:|---:|---:|---:|---:|---:|
| 10 | 全件 | 698.95 (692.8–705.1) | 706.15 (699.4–712.9) | 130.725 (130.72–130.73) | 130.63 (130.63–130.63) |
| 10 | 1 | 164.3 (162.1–166.5) | 165.55 (165–166.1) | 128.185 (128.09–128.28) | 127.875 (127.59–128.16) |
| 5,000 | 全件 | 1940.65 (1939–1942.3) | 1834.95 (1796.3–1873.6) | 271.56 (270.78–272.34) | 272.025 (271.67–272.38) |
| 5,000 | 1 | 671.1 (664.6–677.6) | 676.75 (675.4–678.1) | 222.475 (219.17–225.78) | 221.535 (219.63–223.44) |

5,000件全件の後続試行では最も遅い B も最も速い A より短かった。1件到達や quality 10件では範囲が重なった。最大 RSS も両版の範囲が重なり、Set の追加分をこの指標から切り分けることはできない。

### 所属判定の区間とヒープの再測定

別の checkout で各配置（short はルート直下、long は tests/unit 配下）を A → B の順に1回ずつ実行し、実 Vitest の到達先を検査する `files.filter` の前後を `process.hrtime.bigint()` で測った。パス変換、Set 生成、結果の組み立ては区間外。後続各3回の中央値（最小–最大、ms）。微小な値には時計の読み取りコストも含まれる。

| 配置 | quality | 到達 | A 判定 | B 判定 |
|---|---:|---:|---:|---:|
| short | 10 | 10 | 0.00979 (0.00921–0.00992) | 0.01183 (0.01025–0.01292) |
| short | 10 | 1 | 0.00721 (0.00675–0.00733) | 0.00688 (0.00679–0.00721) |
| short | 5,000 | 5,000 | 22.60842 (22.60296–22.75163) | 0.69667 (0.68812–0.71921) |
| short | 5,000 | 1 | 0.0085 (0.00846–0.00854) | 0.00846 (0.00821–0.00879) |
| long | 10 | 10 | 0.01083 (0.01021–0.01096) | 0.01013 (0.01004–0.01046) |
| long | 10 | 1 | 0.00733 (0.007–0.00912) | 0.00696 (0.00692–0.007) |
| long | 5,000 | 5,000 | 122.20021 (121.58004–124.6615) | 0.80479 (0.79704–0.80725) |
| long | 5,000 | 1 | 0.00883 (0.00883–0.00892) | 0.00875 (0.00854–0.00883) |

全件到達で A の判定時間はパスの配置によって大きく変わった。長いパスでは判定の差約121 msが照会全体の差約126 msに近い。短いパスでは約22 msの差が照会全体のばらつきより小さい。#562 の模擬応答での選択関数全体（250 → 73 ms）とは測定区間も入力も異なる。パスの長さと共通接頭辞の影響は分離できず、別の環境やプロジェクトへの効果は推定していない。

同じ別試行でヒープも測った。長いパスの5,000件では A が3,240 B、B が中央値331,232 B（331,232–410,576 B）で、中央値の差は約320 KiB。長いパスの10件と短いパスの両規模では初回調査の対応する規模と同じ値を観測した。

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
for layout in short long; do
  for ref in 5e46051 b51ca4d b51ca4d 5e46051; do
    ~/.local/bin/tack-verify "$ref" -- bun "$D/query.mjs" bench "$layout"
  done
done
for ref in 5e46051 b51ca4d; do
  ~/.local/bin/tack-verify "$ref" -- bun "$D/query.mjs" control
done
for layout in short long; do
  for ref in 5e46051 b51ca4d; do
    ~/.local/bin/tack-verify "$ref" -- bun "$D/heap.mjs" heap "$layout"
  done
done
```

`bench` の各行は quality 件数、入力、周回（0始まり）、ms、MiB。`heap` の標準エラーは「quality 件数、ヒープ増分（B）」と「filter、quality 件数、到達件数、経過時間（ns）」を出力する。各条件の filter は先頭を除く3回、ヒープは各規模8回を集計する。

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
const nested = process.argv[3] === "long";
const prefix = nested ? "tests/unit/" : "";
const relative = nested ? "../../" : "./";
const config = (records = false) => {
  write(
    ".rein.json",
    JSON.stringify({ runner: "vitest", testGlobs: [prefix + "*.test.ts"], assurance: [guard] }),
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
  if (nested) mkdirSync(prefix, { recursive: true });
  const quality = [];
  for (const n of [10, 5000]) {
    while (quality.length < n) {
      const file = prefix + quality.length + ".test.ts";
      write(file, `import '${relative}shared.ts';` + (quality.length ? "" : `import '${relative}single.ts';`));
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
const filter = /    const neitherQualityNorAssurance = files\.filter\([\s\S]*?\n    \);/;
assert(filter.test(measured));
writeFileSync(file, measured.replace(filter, (block) =>
  "    const start = process.hrtime.bigint();\n" + block +
  "\n    const elapsed = process.hrtime.bigint() - start;" +
  "\n    console.error('filter', quality.length, files.length, Number(elapsed));"
));
await import("./query.mjs");
```

</details>
