# ![rein](.github/rein.svg)

rein は JavaScript / TypeScript プロジェクト向けの CLI と、Claude Code、Codex、agy 用のプラグインです。

`check:feedback` は静的検査と、Git の差分に関係するテストを実行します。CI では全テストを実行します。

[導入](#導入する) · [使い方](#変更を確かめる) · [更新](#更新する) · [変更履歴](CHANGELOG.md)

## 導入する

導入には Git 2.36 以上と Bun 1.5.0 以上が必要です。対象は npm・pnpm・Bun のいずれかと、Vitest 5.1.2 以上または Bun テストを使うプロジェクトです。パッケージマネージャーは `package.json` の `packageManager` かロックファイルで指定します。

rein の CLI と commit 前後の hook は Bun で動きます。エージェントと CI の PATH にも `bun` を通してください。hook が `bun` を見つけられないときは、標準エラーに理由を出し、検査を行わずに処理を続けます。Vitest の設定の読み込み、テストの実行、Vitest 用の mutator には、プロジェクトの PATH にある `node` を使います。

### CLI を用意する

Rein の CLI と Bun は、対象リポジトリの外に用意して共有できます。手元・エージェント・CI で同じ Rein のコミットと Bun の版を使います。対象の Node.js、パッケージマネージャー、テストや静的検査の依存はそのプロジェクトで管理します。

たとえば、共有用ディレクトリに `rein` を checkout し、`bun/bin` に固定版の Bun を用意します。次の例は共有用ディレクトリで実行します。`<commit>` は合意したコミットの完全な SHA に替えてください。

```sh
git -C rein checkout --detach '<commit>'
git -C rein rev-parse HEAD
export PATH="$PWD/rein/bin:$PWD/bun/bin:$PATH"
cd repos/project-a
rein setup inspect --repo "$PWD"
```

共有版の `node_modules/.bin` は PATH に加えません。CI でも同じ PATH を検査ステップに渡し、エージェントはこの環境で起動します。`inspect` の `runtime` は対象の指定、`reinRuntime` は実際に使う Rein と Bun のパスと Bun の版です。

個別導入も使えます。対象の開発依存に固定する場合は次のようにし、CI でも lockfile から開発依存をインストールします。

```sh
npm install --save-dev 'github:thkt/rein#<commit>'
export PATH="$PWD/node_modules/.bin:$PATH"
```

### 対象の静的検査を使う

同梱の commit hook は対象 package で `check:feedback` を起動します。lint のルール、除外設定、型検査、生成処理は対象側で管理します。例えば pnpm の対象で `lint` と `typecheck` が自動修正を行わないことを確認し、`.rein/config.json` を用意したら、次のように接続します。

```sh
rein setup apply --repo "$PWD" --feedback-command 'pnpm run lint && pnpm run typecheck && pnpm run check:affected'
rein setup verify --repo "$PWD"
```

`apply` が追加する `check:classification` と `check:affected` は PATH 上の `rein` を呼びます。既存の `check:feedback` は上書きしません。静的検査がなければ、対象の管理ツールで `check:affected` だけを呼べます。その場合、静的検査は未実施です。検査対象は `rein setup test-targets` で別途確認し（lint に `bun lint` を使う場合は `--linter bun`）、`outside` に挙がったパスと、`unchecked` で対象を確認できなかった検査を区別します。Oxlint 形式の設定では、除外の指定だけを確かめ、有効な規則があるかは確かめません。

package scripts ではローカルの `node_modules/.bin` が共有版より優先される場合があります。`verify` は分類用 script の `classification` と、関連テスト・feedback 用 script の全件実行の `affected` について、Rein と Bun が setup と一致するか照合します。実行先を記録しない旧版が混在した場合も失敗します。commit hook は実行先を照合しないため、PATH や依存を変更したら `verify` を再実行してください。共有版への移行時は共有 checkout の `bin/rein` を直接指定して検証し、異なる場合は対象と workspace の依存、PATH、既存の scripts を確認してください。元に戻すには移行前の PATH と依存を復元し、同じ手順で検証します。

### Claude Code へ導入する

```bash
claude plugin marketplace add thkt/rein
claude plugin install rein@rein
```

対象プロジェクトで `/rein:setup-rein` を呼びます。[導入手順と動作確認](skills/setup-rein/SKILL.md)

### Codex へ導入する

```bash
codex plugin marketplace add thkt/rein
codex plugin add rein@rein
```

対象プロジェクトで `$setup-rein` を呼び、`rein setup verify --repo "$PWD" --codex` でプロジェクトの検査と hook の状態を確認します。commit 前後の検査には `PreToolUse` と `PostToolUse` の両方が必要です。未承認なら CLI の `/hooks` かアプリの「Review hooks」で内容を確認して承認し、再度検証します。`"commitHook": false` の場合はプロジェクトだけを検査します。

### agy へ導入する

agy（Antigravity CLI）は Claude Code 用のプラグインを変換して取り込みます。動作確認したバージョンは 1.5.26 です。

```bash
git clone https://github.com/thkt/rein.git
agy plugin install ./rein
```

`run_command` の前後に動く hook が入ります。対象プロジェクトで `setup-rein` スキルによる導入を依頼します。

## 変更を確かめる

コードを変えたら、対象の package で次を実行します。npm や pnpm を使う場合は `bun` を読み替えてください。

```sh
bun run check:feedback
```

| コマンド | 役割 |
| --- | --- |
| `check:feedback` | 導入時に選んだ静的検査と `check:affected` を実行。失敗時は非ゼロで終了 |
| `check:affected` | Git の差分と依存関係からテストを選んで実行 |
| `check:classification` | テストの収集範囲と分類を検査。`check:affected` の実行前にも自動で実行 |

新規導入では全テストが選択の候補（quality）です。`.rein/config.json` の `assurance` に指定したファイルは、関連テストの選択と既定の `mutation` の対象から外れます。更新時もこの指定を保ちます。全体 check と CI ではどちらも実行します。

Bun は依存記録、Vitest は import のつながりを使います。Bun では前回失敗した quality テストも通るまで毎回実行します。影響範囲を特定できないときは全 quality を実行し、理由を表示します。

### ミューテーションテスト

`mutation` は指定したファイルの実装を一時的に変更し、テストが検出しなかった変更を報告します。

環境変数や外部入力の同一性を保証できないため、通常実行・`--compare`・`--key`・最終差分の確認では、毎回正常版と変異を再検査します。mutator 0.5.13 の公開 plugin 設定に実行ごとの空の一時 plugin を渡し、判定と中断時のキャッシュ再利用を無効化します。利用者の履歴は削除せず、環境変数の値を識別子に保存しません。再実行でも全対象テストの収集と変異判定の費用がかかります（実行件数と所要時間は mutator の標準エラーで確認できます）。

```sh
bun run mutation src/shipping.ts
```

Bun の `mutation` はプロジェクトの `bunfig.toml` を引き継ぎません。`[install]` と `[lint]`（ルールや例外を含む）以外の設定があると、導入時の `setup apply` と `mutation` は停止します。`[test]` の `preload` は `.rein/config.json` の `bunArgs` に `--preload=./setup.ts` の形で移してください。

Bun の TypeScript からは `verifyMutation` で CLI と同じ quality テストを実行できます。設定と依存は対象の `root` 基準です。呼び出し元のローカルコマンドや Node・Bun の起動オプション、Git の参照先指定は引き継ぎません。Node の版は呼び出し側で選び、preload は対象の `.rein/config.json` の `bunArgs` に指定してください。

```ts
import { verifyMutation } from 'rein';

const target = { root: '../shop', module: 'src/shipping.ts' };
const { survived, uncovered } = await verifyMutation(target);
const candidate = survived[0] ?? uncovered[0];
if (candidate) {
  const result = await verifyMutation({ ...target, key: candidate.key });
  console.log(result.key, result.verdict, result.unobserved);
}
```

一覧は `survived`、`uncovered`、`timedOut`、`errors` に分かれます。再検査で検出を示すのは `verdict === 'killed'` です。時間切れは `timedOut`、子プロセスでの検出を確認できない場合は `unobserved` に理由が入ります。正常版の失敗、鍵の不一致、依存不足などで検査が成立しない場合は Promise が reject されます。対象の `.rein/mutator/report/mutation.json` は実行ごとに更新されるため、同じ対象は順番に検査してください。

テストを改善する場合、Claude Code では `/rein:improve-tests src/shipping.ts`、Codex では `$improve-tests src/shipping.ts` を使います。Bun と Vitest のどちらも `mutation` と `check:feedback` を接続しておきます。作業中の差分を保って手元で検証し、結果を会話に返します。commit や外部投稿は行いません。

Bun で通常の変異にない故障を調べるには、[故障定義](#子プロセス内の実装に固有の故障を比べるとき)に `filter` なしの置換を1件書き、関連テストごとに `rein improve faults faults.json --inspect` を実行します。`CI=true` での実行範囲と失敗理由を確認し、モックや生成物で置換の効果が分からない場合は編集を見送ります。

テストの編集と再検査には次の手順を使います。最初に対象モジュールをすべて指定します。Bun では任意の `--fault` に上記の故障定義を渡せます。`test` には関連する全ファイルの配列、`faults` には同じモジュールの置換を複数指定できます。定義と差分の JSON は checkout の外に置きます。

```sh
rein improve local tests --module src/input.ts --fault /tmp/faults.json
rein improve local tests --session "$session" --items /tmp/edits.json
rein improve local tests --session "$session"
```

初回の出力の `session` を以降の `$session` に使います。差分は `[{path,before,after}]` の全文で、新規ファイルの `before` は `null` です。最後のコマンドは再開時の再検査です。

検出の喪失、改善なし、検査失敗の場合は今回の編集だけを戻して再検査します。競合は上書きしません。復元の確認結果は `confirmed` に入り、復元できても失敗した編集は未完了です。

`complete` は機械検査の成否です。`result` と `delta` で実測と変化、`evidence` と `faultEvidence` で検出元を確認し、`decisions` の判断事項を報告します。詳しい手順は `rein improve local tests` で確認できます。

lint 規則の検証は Claude Code の `/rein:improve-lint`、Codex の `$improve-lint`、または `rein improve local lint` から始めます。異なる PR 2件以上の修正前後と独立した許容例を用意します。指摘の集計には `rein improve count <収集結果> --items <指摘>` を使えます。導入済みの ast-grep の TypeScript 規則を1件ずつ検証し、適用を承認した案だけ `--approve <approval>` を付けて再実行します。

### 導入されるファイルと設定

スキルを実行したエージェントは、既存の検査やテストを外さず、採用した静的検査を全体 check と CI に追加します。テスト改善が不要なら、導入時に `.rein/config.json` で `"mutation": false` を指定すると、`mutation` コマンドとその依存パッケージの追加を省けます。

| 場所 | 内容 |
| --- | --- |
| `.rein/config.json` | テストの収集範囲と選択ルール |
| `package.json` | 3 つの検査コマンドと、有効にした場合は `mutation` を登録 |
| `.rein/.gitignore` | setup apply が作成。設定とこのファイルだけを Git に登録 |
| `.rein/records/` | テストの依存記録、検証結果、保存順の管理。Git の管理対象外 |
| `.rein/mutator/` | mutation の実行設定とレポート。Git の管理対象外 |
| `.mutator/` | `@mizchi/mutator` が対象パッケージの直下に作るプロセス記録。Git の管理対象外 |

`mutation` を使う場合、`apply` は [@mizchi/mutator](https://github.com/mizchi/mutator) を固定バージョンで `devDependencies` に追加します。

`verify` は分類と、`check:affected`・`check:feedback` の両方で全 quality の成功を確認します。独自スクリプトでは環境変数を引き継いでください。静的検査は既知の違反を一時的に入れ、`check:feedback` が失敗することを確認してから、その違反だけを戻します。

### worktree を足して作業する Bun テストの repo

新しい worktree の`check:affected`は、同じ repo のほかの checkout から依存記録を探します。手元の記録が古い実行環境や設定で作られた場合も、今の条件に合う記録があればテストごとに使います。前回失敗したテストや、スキップで手元の記録が消えたテストは再実行します。使える記録がどこにもなければ、全 quality を実行します。

Bun のテストが直接読んだファイルは、Git が無視していてもパスと内容のハッシュを手元の依存記録に残します。次に Git の差分からテストを選ぶとき、内容が違えば読んだテストを再実行します。読み込み時と保存時でファイルの状態が違う場合は、そのテストの記録を残しません。ディレクトリの一覧だけで見つかる除外ファイル、`node_modules` 内、Git のルート外を直接指定したファイル読み取り、Worker 内の読み取り、グローバルの `fetch` 以外（`Bun.fetch`・`undici` など）での `file:` URL の読み取り、`imports` や `paths` の別名を使った `LICENSE` のような拡張子のないファイルの import は対象外です。`file:` URL は `fetch` か、`URL` オブジェクトを渡した `Bun.file` で読んでください。Git 内のリンク経由では外部の内容のハッシュが残り、import では外部の絶対パスも残る場合があります。隣のパッケージ、外部リンクの参照先、Git が無視するファイルだけを変えたときや、Git ルート外の直接読み取り先を変えたときは、`REIN_FULL=1 bun run check:affected` で全 quality を実行してください。

Git ルート外のファイルを `readFileSync('../../ext/value.ts')` のように直接読むと、リンク経由の読み取りや import と違って依存記録に残りません。そのファイルを変えたときは、対象パッケージにも変更があるかどうかにかかわらず、`REIN_FULL=1 bun run check:affected` を実行してください。通常選択が成功しても、このテストが実行されない場合があります。

Bun の`check:affected`は、テストを起動するたびに空の一時ディレクトリを用意し、`TMPDIR`、`TMP`、`TEMP`に指定します。この中に作ったスクリプトは依存記録に残さず、検査後にディレクトリごと片付けます。そこから読み込んだ外部の共有モジュールは引き続き照合します。一時領域のシンボリックリンクを通して Git のルート内のファイルを読む場合は、リンク先を記録します。

テストが自分で作り、読んでから消すファイルは、`os.tmpdir()` の下に置いてください。専用の一時領域の外で読み込み後に削除や上書きをすると、入力の変更と区別できないため、そのテストの依存記録を破棄します。毎回同じ処理をすると、無関係な変更でもそのテストが選ばれ続けます。

### 同じ作業ツリーで検査が重なったとき

Bun の検査は並行して実行できます。並行した検査で新たに記録された失敗は、その失敗を知らずに始めた検査が成功しても残ります。全件成功時に記録したパスが差分から消えたり読めなくなったりすると、その記録による免除を見送ります。

この仕組みは同じ保存手順を使う Rein 同士で有効です。検査中に記録ディレクトリを削除したり、古い版の Rein と同時に書き込んだりしないでください。テスト自身が変更する作業ファイルは共有されるので、互いに干渉するテストには別の worktree を使ってください。

### 選ばれた理由と実行時間を調べる

Bun で時間のかかったテストから調べるには、`--explain` を付けます。実行が複数回に分かれても、通常選択のファイルを所要時間の長い順にまとめて表示します。

```sh
bun run check:affected --explain
```

```text
選択理由: test/b.test.ts ← 設定 src/input.ts（src/**）（1250 ms） 最長: 5行目の2件で600 ms
選択理由: test/a.test.ts ← Bun --changed; 依存記録 src/input.ts（25 ms）
```

b は `.rein/config.json` の `src/**` に `src/input.ts` が一致したため選ばれました。まず5行目の2件で同じ準備を繰り返していないか調べます。子プロセスで使う入力は記録に残らないことがあるため、設定を削る前に、入力を壊したときの失敗を拾えるか確かめてください。a は Bun 自身も実行したので、設定を外しても今回の実行は減りません。

ファイルの時間は Bun の JUnit から取ります。「最長」はテストを定義した行ごとに実行時間を合計し、最も長かった行を示します。スキップを除いて2件未満の場合や、実行したテストの行番号や時間が欠けた場合は省略します。並列で動くため、足しても全体の待ち時間にはなりません。時間が欠けている場合や値が不正な場合は、末尾に「時間不明」と表示します。時間は次回の選択には使いません。

表示するパスは設定や依存記録に一致した変更です。Bun 内部の判断経路は分かりません。記録が古い場合、記録がない場合、前回失敗した場合も区別します。全件に広げた場合は共通の理由を一度だけ表示し、ファイル別の時間は `全件実行:` に並べます。読み込み時の異常などで Bun の `--changed` の結果を確認できない場合、その実行分の理由は表示しません。

`--explain` 単独では通常どおり記録を更新します。`--audit` と併用すると、通常選択の理由と選択外での失敗を、記録を更新せずに確認できます。

### 依存記録のないコピーで実行候補だけを取得する

Bun のテストを合流後に仮検査するときは、対象のルートで `rein selection` に JSON を標準入力で渡します。Git、依存記録、成功記録は使いません。`collect`、`prepare`、テストは実行しません。

```sh
echo '{"tests":["a.test.ts","b.test.ts","new.test.ts"],"changed":["src/a.ts","new.test.ts"]}' | rein selection
```

- `tests` は呼び出し側が把握した実行可能な全テストです。`testGlobs` の外も含めます。`changed` には全変更パスを渡します。双方が追加したテストと削除前のパスも含めます。いずれもルート相対で、区切りは `/` です。
- 標準出力は JSON 1 件です。たとえば `testGlobs` が `["*.test.ts"]` で `src/a.ts` の明示依存先だけが `a.test.ts` なら、結果は `{"kind":"some","tests":["a.test.ts","new.test.ts"]}` です。変更テスト、該当する全 `dependencies` のテスト、`assurance`、`testGlobs` の外のテストを入力順に重複なく返します。
- 全件なら `kind` は `all` で、`tests` は入力の全件です。対応不明、削除、通常ファイル以外、全件対象の変更、対応先の不足、変更なし、設定不備、Bun 以外、`REIN_FULL=1` でも全件です。入力形式が不正なら非ゼロで終了します。
- 依存記録がないため、`ignoredChanges` や `mutator.accepted.json` も明示依存や変更テストに該当しなければ全件です。ルート外の変更（上位のロックファイルなど）は渡せないので、呼び出し側で全件に切り替えてください。
- 一覧の完全性と変更パスの網羅は呼び出し側で確認します。入力や結果を信頼できないときは全件を実行してください。実行時にだけ判明する依存は追跡しないため、最終検査では別途 `REIN_FULL=1 rein affected` で全 quality を実行してください。

### 選択漏れを調べる

Bun で選択漏れを調べるには、正常な状態で全 quality の記録を作り、調べたい変更を加えてから次を実行します。

```sh
bun run check:affected --audit
```

通常の選択分に続けて、選択外の quality も実行します。選択外で失敗したファイルは `選択外で失敗:` に表示します。どちらのグループの失敗でも終了コードは非ゼロです。結果を読み取れない場合や中断時はそこで停止します。

診断は依存記録と全件検査の確認記録を更新しません。`REIN_FULL=1` とは併用できません。通常選択が全件なら比較対象はありません。失敗が出なかった場合も、別の変更での選択や skip されたテストの結果は分かりません。

#### rein の選択方法を比較する

rein のルートで Bun、Node.js、Git を使います。調整中は最初のコマンドだけを実行し、候補を固定してから最終評価を実行します。比較する版ごとに別の保存先を使います。

```sh
dir=$(mktemp -d "${TMPDIR:-/tmp}/rein-selection-XXXXXX")
bun scripts/evaluate-selection.ts > "$dir/tuning.jsonl"
bun scripts/evaluate-selection.ts --holdout > "$dir/holdout.jsonl"
```

各故障を独立した一時 Git リポジトリで2回試します。正常時に全 quality 9件の成功と依存記録を確認し、故障を入れ、通常の `affected --base HEAD --explain` で実行したファイルと失敗を保存します。続いて同じ入力で9件を直接 `bun test` に渡します。assurance 1件は両方から除外します。各テストは1件の判定を出力し、Bun の成功・失敗件数と終了状態を照合します。

- 調整用は [8b202a9](https://github.com/thkt/rein/commit/8b202a91802843ddd732c11ece90962f35ab2c52) の全件確認の誤再利用、Node の子が読む入力、正値しか検査しない価格の変更、Git 管理外の入力が変わった古い記録です。
- 最終評価用は同じ修正の並行保存時の上書き、条件付き import の切り替え、ファイル移動、設定変更、同じ記録を開いた2回の実行で失敗の後に古い成功を保存する競合、削除単独です。過去の故障は判定関数の修正を取り除いて再現します。競合は保存順を固定し、実際のプロセス間で競合が起きる頻度は測りません。
- 対照では子の依存指定を外して選択外だけの失敗を確認し、指定を戻して通常選択での検出を確認します。対照は集計から外します。

JSON Lines の `missed / detected` は、全件で検出できた故障のうち選択外だけで失敗した割合です。選択内で検出した `inside` と選択外だけの `outside` を母数にし、全件未検出の `undetected`、skip や結果欠落による `unknown`、実行間で結果が異なる `unstable` を除きます。母数0の比率は `null` です。価格の変更だけは全件未検出を想定し、期待と違う場合は非ゼロで終了します。

`selected` と `full` に実行ファイル、件数、失敗、skip 数、実時間（ms）を記録します。`reason` は全件に広げた理由、`overheadMs` は一時リポジトリ作成から照合用の全件実行までの時間から通常選択の時間を引いた値です。直接実行には Git の比較や依存記録の費用が含まれません。小規模な固定例のため、実際のプロジェクトでの見逃し率や短縮率は別途測ります。

#### Bunの子プロセスが読む入力を確かめる

Bun 1.5.0 では `Bun.spawn`・`Bun.spawnSync` の `env` を省略するか `undefined` にすると、rein が実行中に設定したテスト名が子に届かず、子の読み取りが依存記録から漏れることがあります。別のテストが同じ入力を読んでいると、`unread-inputs` にも現れず、そのテストだけが選ばれる場合があります。

テストが現在の環境をそのまま Bun の子に渡す設計なら、次のように明示できます。

```ts
const child = Bun.spawnSync([process.execPath, 'scripts/child.ts'], { env: process.env });
```

実行中に追加した秘密情報や変更した `PATH`、並行テストが書き換える変数も子に届きます。共有ヘルパーは全利用元に影響するため調査結果の報告にとどめます。製品コードや、`env: {}` などで環境を限定した呼び出しは変更しません。環境を引き継げない場合や Node・外部コマンドの入力には、`.rein/config.json` の `dependencies` で関連するテストを指定する方法があります。

1. 修正前と `env` だけを変えた修正案を、Git と依存記録を共有しない別々の隔離コピーで比較します。各コピー内だけで正常な状態をコミットし、それぞれの `HEAD` を比較元にします。元の作業ツリーはコミットしません。通常のテストが通ることを確認し、`REIN_FULL=1 bun run check:affected --base HEAD` で全件の記録を作ります。
2. 両方で子が読む入力だけを同じように壊し、`git status --short` でその入力だけが変更されていることを確認します。比較元との差分にテストの編集が残ると、テスト自身の変更で選ばれてしまいます。
3. `bun run check:affected --base HEAD --audit --explain` を先に実行し、続いて `bun run check:affected --base HEAD --explain` を実行します。通常実行は記録を更新するため、この順序で比較します。
4. 修正前に選択外で失敗したテストが、修正後はその入力を理由に通常実行で同じ失敗を検出することを確かめます。一部の依存だけが判明すると全件実行から部分実行に変わるため、他の失敗が選択外に移っていないことも確認します。確認できなければ修正を見送り、未確認の範囲を報告します。

### 全件実行で依存記録を更新する

main checkout で実行すると、ほかの worktree で使える記録を作れます。`REIN_FULL=1`を付けた`check:affected`は、変更が無くても全 quality を実行し、成功すると依存記録を保存します。npm や pnpm の repo では、`bun run`をその package manager の`run`に置き換えます。

```sh
REIN_FULL=1 bun run check:affected
```

次の変更後に新しい worktree で全 quality の実行が続くときは、main checkout で同じコマンドを実行して記録を更新できます。

- `package.json`、`.rein/config.json`、lockfile のどれかを変えた
- `bunfig.toml` を追加・削除した、または `[lint]` 以外の設定値を変えた。既存ファイルの `[lint]` だけを変えた場合は依存記録を再利用し、明示依存やファイルを直接読んだテストを選びます。子プロセスや外部コマンド経由で読むテストは、`.rein/config.json` の `dependencies` に登録してください。関連するテストを特定できない場合は全件を選びます。TOML を解析できない場合は記録を再利用しません。
- Bun か Node の版を変えた

### テストを軽くした後も同じ故障を拾えるか確かめる

Bun で `mutation` を有効にし、`/rein:improve-tests speed` か `rein improve start speed` で始めます。対象を絞るには `/rein:improve-tests speed test/run-history-interface.test.ts` のように指定します。作業中の差分を使えます。commit や PR は作成しません。

#### 変更案を検査して適用する

対象を直接編集せず、checkout 外の JSON を `rein improve speed <計画.json>` に渡します。たとえば次の計画では、既存の入力 0 で期待値を 1 から 2 に変えてしまう故障を選定後に追加します。

```json
{
  "path": "test/a.test.ts",
  "before": "import {test,expect} from 'bun:test'; import {value} from '../src/input.ts'; test('a',()=>expect(value(0)).toBe(1)); Bun.sleepSync(200);\n",
  "after": "import {test,expect} from 'bun:test'; import {value} from '../src/input.ts'; test('a',()=>expect(value(0)).toBe(1));\n",
  "modules": ["src/input.ts"],
  "probes": [],
  "faults": [],
  "heldOut": [{"module":"src/input.ts","from":"n + 1","to":"n + 2"}]
}
```

`before` は未コミット分を含む全文です。まとめる Bun 子プロセスごとに `probes` に `["scripts/child.ts", "引数の先頭"]` を入れます。候補選定時の故障を `faults`、選定に使わなかった故障を `heldOut` に分けます。選定への利用は自己申告です。故障は対象テスト単体で `faults --review` と同じ条件で比較します。標準変異は本体ごとに記録を退避し、全件未到達なら追加故障の検出が必要です。変異が0件、準備失敗、判定不能の場合は採用しません。

`summary` で中央値と故障の検出結果、`events` で全計測を確認できます。新旧3組で短縮が不明確なら、もう3組測ります。統計的な保証はありません。

`lost`、失敗内容の変化、比較不能、通常検査の失敗、短縮不明なら終了1で元に戻します。`previously-missed` は以前からの見逃しです。競合時は他の編集を残し、`reason` に復元失敗を示します。`original` は失敗後に本文が元と一致したかを示します。強制終了や検査中の一時的な変更、外部環境、同じ失敗文面での要求の違いは確認できません。

#### 1ファイルの新旧を交互に測る

計測だけなら、編集前のファイルを checkout 外に退避し、編集後に `measure` を実行します。

```sh
work=$(mktemp -d "${TMPDIR:-/tmp}/rein-speed-XXXXXX")
cp test/example.test.ts "$work/before.ts"
# test/example.test.ts を編集した後
rein improve measure test/example.test.ts --before "$work/before.ts"
```

`runs` は各回のミリ秒、`beforeMs` と `afterMs` は中央値です。実装と共通 fixture は現在の版を使うため、複数ファイルの変更や検出力の維持はこの計測だけでは確認できません。

#### 子プロセスの起動を減らすとき

例えば、履歴の正常な状態と破損後の状態をどちらも `history show` で読み出すテストでは、片方の検査だけが残ってもテストは失敗します。`improve probe` は通常実行で呼び出し元を見つけ、1か所ずつ故障を入れて、どのテストが検出したかを記録します。ソースは書き換えません。

編集前にテストファイルと子スクリプトを指定します。`--filter` でテスト名を、子スクリプトの後の引数でコマンドの先頭部分を絞れます。

```sh
dir=$(mktemp -d "${TMPDIR:-/tmp}/rein-before-XXXXXX")
rein improve probe test/run-history-interface.test.ts \
  --filter '原記録の' -- test/fixtures/history-cli.ts history show > "$dir/before.json"
```

編集後は `--compare` を追加します。行番号が変わっても、呼び出し元を最初に観測した順に照合します。

```sh
rein improve probe test/run-history-interface.test.ts \
  --filter '原記録の' --compare "$dir/before.json" -- test/fixtures/history-cli.ts history show
```

- `repeat` は、同じ呼び出し元から選択範囲全体で2回以上起動するとき、2回目以降を終了コード1で失敗させます。
- `copy` はコピー先を使う起動を終了コード1で失敗させ、落ちたテストを単独でも照合します。Node の `fs.cp`、`copyFile` とその同期版はコピーが正常に完了した場合だけ対象になります。直接起動した `cp` も成功した場合だけ対象です。macOS・Linux では、シェルが `PATH` から探した `cp` も成功時に最後の引数をコピー先として記録します。子の作業ディレクトリ、パス区切りを含む引数、追加・変更した環境変数の絶対パスから判定します。
- `output` は子スクリプトを実行し、標準出力の先頭に `!rein-invalid!` を混ぜます。終了コードは子に委ねます。
- `value` は JSON のキー、配列の長さ、型、`null` を保ち、文字列・数値・真偽値を一度に変えます。値ごとの検出は保証しません。`console.log` の単一引数と `process.stdout.write` の文字列・UTF-8 バイト列が対象です。分割した出力をつなぎ、対話中は改行で区切った JSON を1件ずつ処理します。改行のない数値は子の終了まで待ちます。

`value` で対話型の子を調べるときは、標準出力に1行1件の JSON を出し、ログは標準エラーに分けてください。`[info] ready` のように `[` や `{` で始まるログは、書き込み途中の JSON と区別できません。後続の JSON も保留され、故障を入れられない場合があります。

macOS・Linux でテストが直接 `sh -c` や `sh file.sh` を起動する場合、単純な命令の先頭にある `/bin/cp` と `/usr/bin/cp` も追跡します。例えば `cd "$1" && /bin/cp "$2" copy.txt` では、コピー成功後に実際のコピー先を記録します。外部ファイルは64 KiB未満を対象とし、検査用の命令を `sh -c` で実行します。元ファイルは変更しません。パイプ、リダイレクト、コマンド置換などを含む場合は絶対パスの追跡を行いません。

検査を絞るには `--fault output` などを指定します。さらに `--at 320` などでテストファイル内の行を指定する場合だけ、編集後の行番号に合わせてください。

対象は `process.execPath` で直接起動する Bun スクリプトです。対象を特定できない、故障でテストが落ちない、検査する故障の並びや実行・失敗したテスト名が変わる場合は非ゼロで終了します。故障を入れた回数（`hits`）は参考値です。自動検査は最初に確認できなかった箇所で止まります。例えば JSON を出さない子では `value` を確認できないので、対象の故障を `--fault` で個別に指定してください。

#### 実装を壊して確かめるとき

`--explain` で時間のかかるテストを見つけたら、そのテストが守るモジュールを選びます。`mutation` を導入した repo で、テストを編集する前に次を実行します。

```sh
bun run mutation src/history.ts &&
  cp .rein/mutator/report/mutation.json .rein/history-before.json
```

次の実行で報告が上書きされるので、比較元は `report` の外に残します。テストだけを編集し、同じ環境と同じテスト範囲で比較します。`--with-assurance` を使う場合は両方に付けます。

```sh
bun run mutation src/history.ts --compare .rein/history-before.json
```

変更前にテストが検出した故障（`Killed`）を1件ずつ照合します。`comparison.retained` は再び検出した件数、`lost` は見逃した壊し方、`uncertain` は時間切れや子プロセスの影響などで判定できなかった壊し方です。後者2つのいずれかに項目があれば非ゼロで終了します。実装が違う、同じ故障を作れない、比較元に検出例がない場合も比較は成立しません。

対象モジュールの内容が比較元と違えば、準備や報告の上書きより先に停止します。生成したモジュールを比べる場合は、事前に生成を済ませてください。

比較は mutator の報告に基づきます。通常の一覧で型エラーを理由に省かれる故障も、以前テストが検出していれば比較します。mutator が返す `Timeout` と `RuntimeError` は判定不能です。テスト側の時間切れを mutator が `Killed` と報告した場合は、検査での検出と区別できません。

比較できるのは報告にある故障だけです。子プロセスでしか動かない処理は、`--key` で個別に確認するか、次の手順で導入先が決めた故障を比べます。`--audit` は変更に対するテストの選択漏れを調べるときに使います。

#### 子プロセス内の実装に固有の故障を比べるとき

Bun で子プロセス内の実装が `mutation` で全件未到達の場合、導入先で故障を定義しておけば、`/rein:improve-tests speed` はその定義で検出力を比べられます。たとえば変更行を1行ずらしたときに、比較境界のテストが落ちるかを調べます。

```json
{
  "test": "test/diff-mutation-command.test.ts",
  "module": "scripts/mutate-diff.ts",
  "faults": [
    { "from": "lines.add(line);", "to": "lines.add(line+1);", "filter": "変更行の比較境界" }
  ]
}
```

この例を `faults.json` に保存し、Git のコミットがある package で実行します。`filter` はテスト名に対する正規表現で、省略すると指定ファイル全体を実行します。

```sh
dir=$(mktemp -d "${TMPDIR:-/tmp}/rein-faults-XXXXXX")
rein improve faults faults.json > "$dir/before.json"
# テストの準備を変更した後
rein improve faults faults.json --compare "$dir/before.json"
```

rein は故障ごとに正常版と故障版を別々の一時コピーで準備し、故障版だけで `from` と一致する唯一の箇所を `to` に置き換えます。定義に未知のキーがある場合、正常版の失敗、実行0件、Bun が時間切れ（`TimeoutError`）を報告した場合、故障を入れても失敗0件の場合は停止します。比較時は実装の内容、故障定義と順序、準備・テスト引数、実行したテスト名と失敗したテスト名の一致を求めます。結果は定義順の `results` に入ります。

確認できるのは指定した故障とテストの組だけです。失敗理由までは照合しません。初回は意図した理由で失敗したかログを確認してください。標準検査で未到達だった件数は別に報告します。

### テストや外部入力の変更で見逃すようになった故障を調べる

Bun では上の定義から `filter` を外し、`test` に関連する全ファイルを指定します。1 ファイルなら文字列、複数なら `["test/a.test.ts", "test/b.test.ts"]` と書きます。変更のないファイルも含め、前後で同じ一覧を使います。意図的に変える入力ファイルは定義に `"fixtures": ["input.txt"]` を追加して前後で同じ指定にします。製品の依存先は含めないでください。

```sh
dir=$(mktemp -d "${TMPDIR:-/tmp}/rein-review-XXXXXX")
rein improve faults faults.json --review > "$dir/before.json" 2> "$dir/before.log"
# テストや入力を変更した後
rein improve faults faults.json --review --compare "$dir/before.json" 2> "$dir/after.log"
```

各ファイルを個別に正常版と故障版で実行します。故障を入れてから `prepare` し、テストは `CI=true` で実行します。`request.faults` と同じ順の `results` で、変更前後の `before` と `after` に実行名と失敗名をファイル別に示します。

| status | 読み方 |
| --- | --- |
| `lost` | 以前は検出し、今回は指定範囲の全件が通った。原因は未確認 |
| `detected-again` | 失敗メッセージのハッシュと件数、前後に残るケース名が一致。改名や別ファイルへの移動も含む |
| `changed-failure` | 前後で失敗したがメッセージ、件数、または失敗した既存ケース名が変わった。別の期待値で失敗した可能性がある |
| `previously-missed` | 以前から見逃していた。今回の低下に含めない |
| `incomparable` | 比較条件の不一致、正常版の失敗、skip、起動失敗、例外、期待値の情報不足など。`reason` を確認する |

`conditions` で Bun の版、OS、CPU アーキテクチャ、fixture 一覧と、プロジェクト配下の Git 管理ファイル・無視されていない未追跡ファイルの指紋を照合します。指定したテストと fixture は指紋から除きます。隔離コピーにディレクトリごと入る submodule や未登録の入れ子リポジトリは、内部で無視されたファイルも含めて作業ツリーを再帰的に照合します。親のインデックスの gitlink と子の HEAD も照合します。リンクはリンク先の文字列だけを記録し、外部の内容や `.git` 内の管理ファイルは指紋に含めません。未初期化の submodule など入力を取得できない場合は、採取時から理由付きの `incomparable` になります。

無関係な文書の変更でも比較条件が変わるため、結果とログはプロジェクトの外に保存します。テストファイルの一覧や順序が違う場合や、比較条件や失敗情報が不足している場合は `incomparable` です。変更前の状態で比較元を採り直してください。

`changes` の `added` と `removed` はファイル別の実行名の増減です。同一実行の正常版と故障版で一覧が変わると比較不能です。`failures` はケース名と JUnit の失敗メッセージの SHA-256 を記録します。ファイルをまたいで同名のケースは同じ名前として扱い、片側だけにある名前は改名の可能性があるため照合から外します。

例えば同じ `repeat` 内で、以前は `expect(matches("aaa")).toBe(true)` が失敗し、今回は `expect(matches.toString().includes("1 + shift")).toBe(true)` が失敗しても、どちらも期待値が true、実値が false なら同じ文面になり、区別できません。逆に値やパスだけで文面が変わることもあります。`detected-again` でも同じ要求を検出したかは未確認です。前後の入力、期待値、故障とログを照合してください。ログには実値が含まれ、ハッシュからも候補値を推測できるため、共有前に内容を確認してください。

終了コード 0 でも比較不能や見逃しを含みます。`unchecked` に示す環境変数、別途コピーする node_modules、ルート外やコピー対象外の入力、リンク先、prepare の生成結果、外部サービス、実行中の変更などは追跡できません。依存関係や実行条件を揃えてください。

### `check:feedback`の実行が漏れるとき

プラグインは、`Bash`の前に動く`PreToolUse` hook と、`Bash`の後に動く`PostToolUse`と`PostToolUseFailure`の hook を同梱しています。3 つとも同じスクリプトです。プラグインを有効にし、repo に`.rein/config.json`があれば、hook は既定で動きます。

事前 hook は `git commit`、`git -C repos/app commit`、`cd ../app && git commit` などから対象の worktree を特定し、変更のあるディレクトリで `check:feedback` を実行します。失敗すると commit は止まります。

同じパスにステージ済みと未ステージの変更がある場合や、削除をステージした後に同じパスが未追跡になった場合も止まります。`git diff` と `git diff --cached` で submodule を含めて内容を揃え、commit を単独で実行してください。別ファイルの未ステージ変更は検査に含まれます。

変数での移動、複数の移動先、`GIT_DIR` の指定などで対象が不明な場合は、各対象で手動検査してください。関数・別名・条件分岐やスクリプト内部の移動は追跡できません。

事後 hook は開始位置から解決した対象と、移動前後の作業場所を worktree ごとにまとめ、HEAD の reflog で新しい commit を探します。commit するか事前に分からないスクリプトでも、対象の worktree が分かれば事後に検査できます。commit で変わったファイルを含むディレクトリと、変更が残るディレクトリが対象です。失敗時は SHA と診断を返し、commit は残します。

事前検査の成功は同じホスト、session、worktree、呼び出し ID、コマンドで一度だけ使えます。事前に未走査の履歴がなく、通常の commit が1件だけ増え、実行権限を含む作業ツリーの指紋が一致し、commit の内容が事後の index および作業ツリーと一致した場合に、合格済みのディレクトリの再検査を省きます。呼び出し ID がない場合や amend、事前・事後のどちらかで `REIN_FULL` または `REIN_BASE` が設定されている場合は再検査します。作業ツリーの指紋に環境変数は含まれないため、ほかの環境変数だけが変わっても再検査を省くことがあります。

読み取った位置と直近の成功は session と worktree ごとに OS の一時ディレクトリで管理します。位置の記録が壊れている場合は、事前の成功を使わず、hook が有効な全パッケージの作業ツリーを検査します。復旧後は記録し直した位置から走査を再開します。並行する呼び出しや、未ステージの変更、改行変換などで追跡ファイルが commit と異なる場合は再検査が増えることがあります。再検査はその時点の作業ツリーで実行します。

初期化済みの submodule でも、親が記録した参照先と子の HEAD が一致し、子に未コミットの変更や未追跡ファイルがなく、検査前後で内容が一致すれば成功を再利用できます。子では Git が無視するファイルも含めて走査するため、大きな依存ディレクトリがあると照合に時間がかかります。子にシンボリックリンクや入れ子のリポジトリがある場合、または状態を確認できない場合は再検査します。

単独利用では同梱の hook を使います。tack などで固定版を使う場合はこの動作を確認した SHA に更新し、各イベントで一度だけ `bun --no-env-file "$REIN_ROOT/src/commit-hook.ts"` を起動します。ホストの JSON をそのまま標準入力に渡し、標準出力をそのまま返してください。事前・事後で同じ一時ディレクトリを使い、`session_id` と `tool_use_id`（agy では `conversationId` と `toolCall.id`）を保持します。事後の `cwd` は開始位置に書き換えません。単独版と固定版の重複登録も避けてください。

`cd repos/app && ./release.sh` では事前に子の比較元を用意できます。`cd repos/app; ./release.sh` や改行区切りでは移動の成否が分かりません。事後の `cwd` で初めて子を観測した場合は、commit の有無を判定できない旨と対象を通知します。対象のパッケージで `bun run check:feedback` などを手動実行してください。比較できて commit がなければ通知しません。reflog が読めない状態が続く間は、同じ session・worktree・HEAD での案内を一度に抑えます。事前に空と確認できた reflog には、その後の最初の commit から検査を適用します。保存した位置が削除され、新規の commit を識別できない場合は、比較不能を通知して現在の末尾から追跡を再開します。判定不能の通知は移動だけでも出ることがあります。検査対象は事後の作業ツリーであり、commit 自体の内容を保証しません。

session はあっても呼び出し ID や開始記録がない場合、事後の `cwd` とコマンドから判断します。`cd repos/app && ./release.sh` なら、事後の場所が Home で子を解決できれば子を確認します。すでに `repos/app` にいる場合はその場所を確認し、同名の孫には移動しません。どちらの解釈も可能な場合や移動先を解決できない場合は、事後の場所を確認し、ほかに未検査の対象がないか手動確認を案内します。移動だけの事後イベントはこの補完から除きます。移動を伴わない `git -C` は指定先を確認します。開始位置の復元は保証できないため、ホストが返さなかった場所では必要に応じて `check:feedback` を手動実行してください。

別 repo への移動はツールや呼び出し方によって確認範囲が異なります。Claude Code では `git -C` の事前検査で commit が止まることを確認済みです。Codex の別 repo での commit 後の入力は未確認で、agy は模擬入力での確認です。

事後 hook が検査できないものは次のとおりです。

- hook 入力から特定した worktree の外で作った commit
- reflog の action が`commit`で始まらない commit。衝突なしの`cherry-pick`、`revert`、`merge`、`rebase`が当たる
- `GIT_REFLOG_ACTION`を変えて作った commit と、`git commit-tree`と`git update-ref`で作った commit
- reflog を持たない repo の commit。`core.logAllRefUpdates`が`false`の repo が当たる
- session の最後の`Bash`の後に着地した、背景で走らせたコマンドの commit。その後に`Bash`の呼び出しが無いので、検査されない
- 読んだ位置がまだ無い session と worktree で、最初に`Bash`の後の hook が動いた呼び出しの commit
- hook の入力に`session_id`が無いときの commit

別の端末で作った commit も、同じ worktree に対する次の事後 hook が検出することがあります。

`Bash`の前の hook で`check:feedback`が 600 秒で終わらないときも、commit は止まります。`Bash`の前の hook が異常終了したときも、`Bash`の実行は止まります。`Bash`の後の hook では、時間切れでも異常終了でも、`Bash`は止まらず、そのことがエージェントへ伝わるだけです。どれも、hook の`"onFailure": "block"`の指定によるものです。Claude Code では 2.1.295 以降が必要です。Codex でも`Bash`の前の hook が時間切れになるか異常終了すると、`Bash`は止まります。これは codex-cli 0.173.0 で実行して確かめた結果です。Codex の文書は`onFailure`を説明していません。`check:feedback`に 600 秒を超えて時間がかかる repo では、`check:feedback`を速くするか、`.rein/config.json`に`"commitHook": false`を書きます。

agy では、同じスクリプトが`run_command`の前の`PreToolUse`と後の`PostToolUse`で動きます。session は入力の`conversationId`で見分けます。agy 1.5.26 で確かめた、Claude Code と Codex との違いは次のとおりです。

- `PostToolUseFailure`の hook はありません。agy は失敗したコマンドの後にも`PostToolUse`を起動するので、後ろの層は`PostToolUse`だけで動きます
- `run_command`の前の hook の通知は、エージェントへ伝わりません。`check:feedback`を実行しない理由の通知が当たります
- `run_command`の後の hook の失敗と通知は、コマンドの結果の文の末尾に、空行を挟んで足されます。入力に結果の文字列がない場合は、失敗の文だけを返します。通知だけなら空のオブジェクトを返します
- hook が時間切れになるか異常終了すると、agy はコマンドを通します。agy には`onFailure`の指定がありません。そのため、`check:feedback`が 600 秒で終わらない commit は、前の層でも後ろの層でも止まらず、報告もされません
- `run_command`の後の hook より後に、コマンドの結果を置き換える別の hook が走ると、rein の失敗の文は消えます
- `run_command`のほかの道具が作った commit は検査しません

hook を切るには、`.rein/config.json`に`"commitHook": false`を書きます。repo に commit されるので、チームの全員で揃います。

## 更新する

**プラグインを更新する前に、設定の移行手順を確認してください。** 更新後の commit hook は、`.rein.json` だけがあるパッケージでは通知なしに検査を省きます。CLI とプラグインの両方を更新し、設定を `.rein/config.json` に移してから、次のコミットの前に対象パッケージで `check:feedback` を実行してください。

バージョンごとの変更と、更新のときに確認する点は[変更履歴](CHANGELOG.md)にあります。

プラグインを新しいバージョンにします。Claude Code では次の 2 つを実行して、Claude Code を再起動します。

```bash
claude plugin marketplace update rein
claude plugin update rein@rein
```

Codex では次の 2 つを実行します。

```bash
codex plugin marketplace upgrade rein
codex plugin add rein@rein
```

agy では、clone を新しくしてから、導入のときと同じコマンドを実行します。取り込み済みのプラグインは置き換わります。

```bash
git -C ./rein pull
agy plugin install ./rein
```

更新で hook の定義か同梱のスクリプトが変わると、Codex はその hook の承認を求めます。hook を使う場合は、起動時に`/hooks`を開くよう警告が出たら、導入のときと同じ操作で承認し直します。承認し直すまで、hook は動きません。

[CLI の導入方法](#cli-を用意する)に合わせて、開発依存のコミット指定と lockfile、または共有 checkout を更新します。プラグインの更新は別に行います。

旧形式を使っている場合は、対象 package で `.rein/` を作り、`.rein.json` を `.rein/config.json` に移します。旧版の `.rein-records/` はそのまま残せます。依存記録は次の検査で再生成されます。過去の mutation レポートを比較する場合は、`--compare` に旧レポートのパスを指定します。

対象 package で `rein setup apply --update --repo "$PWD"` を実行すると、ファイルを変更せずに package scripts と `.rein/.gitignore` の差分を確認できます。必要な変更を反映し、`rein setup verify --repo "$PWD"` で実行先を確認してください。手元と CI では同じコミットと lockfile を使います。

## 開発

開発用の Bun は 1.5.0 です。次の手順で、現在のシェルとそこから起動する子プロセスに固定版を使えます。

```sh
version=$(node -p "require('./package.json').packageManager")
bun_path=$(npm exec --package="$version" -- sh -c 'command -v bun')
export PATH="$(dirname "$bun_path"):$PATH"
bun --revision
bun install --frozen-lockfile --ignore-scripts
git config core.hooksPath .githooks
bun run check
```

rein 自身を開発するときは、編集したファイルを先に整形し、差分を確認してからステージします。たとえば `src/runtime.ts` を変更した場合は、`bun fmt --no-script src/runtime.ts`、`git diff -- src/runtime.ts`、`git add -- src/runtime.ts` の順に進めます。ステージした内容を確認して `git commit` を単独で実行すると、rein の事前 hook が有効なエージェントでは `check:feedback` が整形後の作業ツリーを検査します。同じファイルにステージ済みと未ステージの変更が残っている場合、事前 hook は commit を止めます。

このリポジトリの Git pre-commit hook は、手動 commit や整形忘れに備えるものです。`core.hooksPath` を設定すると、対象ディレクトリのステージ済みファイルを `bun fmt --staged` で整形して再ステージします。同じファイルに未ステージの変更があれば commit を止めます。`git commit <パス>` では対象ディレクトリ全体の整形を検査し、未整形のファイルがあれば止めます。CI では `bun run check` が整形を検査します。rein を導入する他のリポジトリでは、整形の方法とタイミングを各プロジェクトで決められます。

子プロセスも PATH 上の Bun を使います。CI の検査は[ワークフロー](.github/workflows/ci.yml)、個別のコマンドは[package.json](package.json)を参照してください。

CI では固定版と最新版の両方で依存関係をインストールします。`bun --revision` が一致するときは、固定版の `checks` で型検査・分類・全テストを実行し、`checks-latest` での重複実行を省きます。バージョン番号が同じでもリビジョンが異なれば両方で実行します。

[Lean と Z3](proofs/) で確かめる性質は、モデルが置いた前提のもとで成り立ちます。[有限モデル](models/)と[実装テスト](tests/)では、テストの選択漏れや並行保存による失敗記録の消失などを検査します。外部ツールの挙動、Git が列挙しない入力、観測の間に変更して元に戻したファイル、検査していない操作の組み合わせまでは保証しません。

thkt/dotagents の`5d572fc36408`から移しました。それ以前の履歴は thkt/dotagents にあります。

## ライセンス

[MIT](LICENSE)
