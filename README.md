# ![rein](docs/rein.svg)

rein は JavaScript / TypeScript プロジェクト向けの CLI と、Claude Code、Codex、agy 用のプラグインです。

`check:feedback` は静的検査と、Git の差分に関係するテストを実行します。CI では全テストを実行します。

[導入](#導入する) · [使い方](#変更を確かめる) · [移行](#旧版からの移行) · [更新](#更新する) · [変更履歴](CHANGELOG.md)

## 導入する

導入には Git 2.36 以上と Bun 1.5.0 以上が必要です。対象は npm・pnpm・Bun のいずれかと、Vitest または Bun テストを使うプロジェクトです。パッケージマネージャーは `package.json` の `packageManager` かロックファイルで指定します。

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

同梱の commit hook は対象 package で `check:feedback` を起動します。lint のルール、除外設定、型検査、生成処理は対象側で管理します。例えば pnpm の対象で `lint` と `typecheck` が自動修正を行わないことを確認し、`.rein.json` を用意したら、次のように接続します。

```sh
rein setup apply --repo "$PWD" --feedback-command 'pnpm run lint && pnpm run typecheck && pnpm run check:affected'
rein setup verify --repo "$PWD"
```

`apply` が追加する `check:classification` と `check:affected` は PATH 上の `rein` を呼びます。既存の `check:feedback` は上書きしません。静的検査がなければ、対象の管理ツールで `check:affected` だけを呼べます。その場合、静的検査は未実施です。検査対象は `rein setup test-targets` で別途確認し、`outside` に挙がったパスと、`unchecked` で対象を確認できなかった検査を区別します。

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

導入・更新時に `$setup-rein` は `verify --codex` でプロジェクトの検査と hook の状態を別々に報告します。`PreToolUse` が未承認なら commit 前、`PostToolUse` が未承認なら commit 後の検査が動きません。CLI の `/hooks` かデスクトップアプリの「Review hooks」で内容を確認して承認し、同じコマンドで両方が有効かつ承認済みか再確認します。`.rein.json` で `"commitHook": false` を指定した場合はプロジェクトだけを検査します。

`verify --codex` は対象プロジェクトの `hooks/list` から、`rein@rein` のプラグインが定義した commit 前後の hook を照合します。定義ファイルの場所を基準にコマンドを確認し、前後それぞれで対象が一つに定まり、有効かつ承認済みのときだけ hook の導入を完了とします。定義の読み取りエラーや識別情報の不足・矛盾は「取得不能」と表示します。対象が見つからない場合は `plugin/list` で未導入・無効・hook 未検出を区別します。

対象プロジェクトで `$setup-rein` を呼びます。[導入後の動作確認](skills/setup-rein/SKILL.md#導入したブランチで動作を確かめる)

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

新規導入では全テストが選択の候補（quality）です。`.rein.json` の `assurance` に指定したファイルは、関連テストの選択と既定の `mutation` の対象から外れます。更新時もこの指定を保ちます。全体 check と CI ではどちらも実行します。

Bun は依存記録、Vitest は import のつながりを使います。Bun では前回失敗した quality テストも通るまで毎回実行します。影響範囲を特定できないときは全 quality を実行し、理由を表示します。

### ミューテーションテスト

`mutation` は指定したファイルの実装を一時的に変更し、テストが検出しなかった変更を報告します。

```sh
bun run mutation src/shipping.ts
```

Bun で TypeScript から呼び出す場合は、`rein` の公開関数 `verifyMutation` を使えます。CLI と同じ quality テストで判定します。設定は対象の `root` から読み、mutator と Vitest はそこから Git ルートまでの `node_modules` で探します。

API は対象から Git ルートまでの `node_modules/.bin` を近い順に探し、その後にシステムの `PATH` を使います。呼び出し元の `node_modules/.bin`、`BUN_OPTIONS`、`NODE_OPTIONS`、`NODE_PATH`、`INIT_CWD`、`GIT_DIR` などの Git の参照先指定は引き継ぎません。`PWD` は対象の実ディレクトリに合わせます。mise などで使う Node のバージョンは呼び出し側で選んでください。rein はバージョンを切り替えません。対象のテストに必要な preload は `.rein.json` の `bunArgs` に指定してください。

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

一覧は `survived`、`uncovered`、`timedOut`、`errors` に分かれます。再検査で検出を示すのは `verdict === 'killed'` です。時間切れは `timedOut`、子プロセスでの検出を確認できない場合は `unobserved` に理由が入ります。正常版の失敗、鍵の不一致、依存不足などで検査が成立しない場合は Promise が reject されます。対象の `.rein-records/mutator/report/mutation.json` は実行ごとに更新されるため、同じ対象は順番に検査してください。

テストを改善する場合、Claude Code では `/rein:improve-tests src/shipping.ts`、Codex では `$improve-tests src/shipping.ts` を使います。Bun と Vitest のどちらも `mutation` と `check:feedback` を接続しておきます。作業中の差分があっても、担当エージェントが手元で検証し、結果を会話に返します。tack、`gh`、子エージェントは不要です。commit や外部投稿は行いません。

Bun では通常の変異をすべて検出しても、指定モジュールの関連テストを読みます。たとえば取得成功を検証するテストが例外時に検証を飛ばすなら、取得処理が例外を投げる故障を試します。[故障定義](#子プロセス内の実装に固有の故障を比べるとき)に `filter` なしの置換を1件だけ書き、関連ファイルごとに `test` を替えて `rein improve faults faults.json --inspect` を実行します。

`--inspect` では置換後に `prepare` を実行し、テストに `CI=true` を渡して `.only` による絞り込みを防ぎます。モックや生成物のために置換が効いたか分からない場合や、CI 設定で検査対象が変わる場合は未確認として変更を見送ります。

正常版の成功後、故障版の失敗が0件でも実行名と失敗名を返します。エージェントは範囲と失敗理由を確認し、別のテストが検出済みならその名前を、確認が不完全なら理由を報告します。全範囲で見逃した場合だけテストを直し、同じ置換で改善前後を確認して報告します。編集の影響を受ける通常変異は最終版で `verify` を再実行します。追加故障に変異の鍵や受容記録は作りません。

テストの編集と再検査には次の手順を使います。最初に対象モジュールをすべて指定します。Bun では任意の `--fault` に上記の故障定義を渡せます。`test` には関連する全ファイルの配列、`faults` には同じモジュールの置換を複数指定できます。定義と差分の JSON は checkout の外に置きます。

```sh
rein improve local tests --module src/input.ts --fault /tmp/faults.json
rein improve local tests --session "$session" --items /tmp/edits.json
rein improve local tests --session "$session"
```

2 行目以降の `$session` は 1 行目の出力にある `session` です。差分は `[{path,before,after}]` の全文で、新規ファイルの `before` は `null` です。編集後は指定した全モジュールの変異と登録した追加故障を再検査し、`check:feedback` を実行します。検出を失った場合、改善がない場合、検査が失敗した場合は今回の編集だけを戻し、再検査します。通常変異の検出元は `evidence`、追加故障の検出元は `faultEvidence` に残ります。既存の検出を別のファイルに移し、追加故障だけを新たに検出することもできます。履歴で寄与が分からない場合は一時コピーで編集を戻して比較します。HEAD の検出が復活しただけのものは改善に数えません。単独の検出元を残して追記する場合はそのファイルだけで同じ鍵を再検査するため、1 ファイルずつ編集してください。内容や権限が並行して変更されたファイルは上書きしません。3 行目は再開時や以前の版に戻したときの再検査です。

復元や全取消でテスト差分がなくなった場合、再検査では `REIN_FULL=1` を付けて `check:feedback` を実行します。標準の `rein affected` は全 quality を検査します。全 quality の実行記録がない場合は終了 0 でも未確認です。この再検査では `--audit` を併用できません。失敗した編集は復元後の検査が通っても未完了で、復元の確認結果は `confirmed` に入ります。全取消後の再検査が通ると、取り消した編集の根拠は `evidence` から外れます。

`complete` は編集に対する機械検査の成否です。`result` に実測、`delta` に変化、`evidence` に通常変異の根拠が入ります。追加故障の番号は 1 始まりです。`decisions` にある仕様や範囲、失敗理由を確認して報告します。対象未指定の `rein improve local tests` で手順を確認できます。個別調査用の `verify` と `body tests` は別の記録を使います。[CLI が確認する条件と担当者の判断](docs/improve.md)を参照してください。

規則の検証には Claude Code で `/rein:improve-lint`、Codex で `$improve-lint` を使います。`rein improve local lint` の手順に沿って、採用された指摘の集計（`count` の出力）と、根拠となる各 PR の修正前後を読める資料を渡してください。収集結果と指摘があれば `rein improve count <収集結果> --items <指摘> --local` で集計できます。異なる PR が 2 件に満たない場合や、修正前後と独立した許容例を検証できない場合は保留します。見逃しや誤検出があれば適用しません。自動検証は導入済みの ast-grep の単一 TypeScript 規則に対応します。`sgconfig.yml` に `languageGlobs` があると、例と既存ファイルの解析言語が異なる可能性があるため、提案と適用を保留します。`local lint --count <集計> --items <例> --edits <差分>` で検証し、利用者が適用を希望した案だけに `--approve <approval>` を付けて再実行します。規則の検査や `check:feedback` に失敗したらその編集だけを戻します。競合は上書きしません。

Bun テストで `mutation` を有効にしている場合、`/rein:improve-tests speed` はローカルでテストの実行時間を短縮できる箇所を調べます。commit や PR は作成しません。対象を絞るには `/rein:improve-tests speed test/run-history-interface.test.ts` のように指定します。

### 導入されるファイルと設定

スキルを実行したエージェントは、既存の検査やテストを外さず、採用した静的検査を全体 check と CI に追加します。テスト改善が不要なら、導入時に `.rein.json` で `"mutation": false` を指定すると、`mutation` コマンドとその依存パッケージの追加を省けます。

| 場所 | 内容 |
| --- | --- |
| `.rein.json` | テストの収集範囲と選択ルール |
| `package.json` | 3 つの検査コマンドと、有効にした場合は `mutation` を登録 |
| `.rein-records/` | Bun テストの依存記録など。Git の管理対象外 |

`mutation` を使う場合、`apply` は [@mizchi/mutator](https://github.com/mizchi/mutator) を固定バージョンで `devDependencies` に追加します。

導入時の`verify`は、対象の package で分類が完了し、`check:affected`と`check:feedback`の両方で全 quality が成功したことを確認します。たとえば`check:feedback`が`git diff --check`だけだと、終了コードが 0 でも検証に失敗します。独自のスクリプトから呼ぶ場合は、環境変数を引き継いでください。静的検査の抜けや、失敗が正しく伝わるかは、[導入手順](skills/setup-rein/SKILL.md#導入したブランチで動作を確かめる)のとおり、実際に違反を入れて確認します。

### worktree を足して作業する Bun テストの repo

新しい worktree の`check:affected`は、同じ repo のほかの checkout から依存記録を探します。手元の記録が古い実行環境や設定で作られた場合も、今の条件に合う記録があればテストごとに使います。前回失敗したテストや、スキップで手元の記録が消えたテストは再実行します。使える記録がどこにもなければ、全 quality を実行します。

Bun のテストが直接読んだファイルは、Git が無視していてもパスと内容のハッシュを手元の依存記録に残します。次に Git の差分からテストを選ぶとき、内容が違えば読んだテストを再実行します。読み込み時と保存時でファイルの状態が違う場合は、そのテストの記録を残しません。ディレクトリの一覧だけで見つかる除外ファイル、`node_modules` 内、Git のルート外を直接指定したファイル読み取りは対象外です。Git 内のリンク経由では外部の内容のハッシュが残り、import では外部の絶対パスも残る場合があります。[隣のパッケージ、外部リンクの参照先、Git が無視するファイル](docs/bun-dependencies.md)だけを変えたときは、`REIN_FULL=1 bun run check:affected` で全 quality を実行してください。

Git ルート外のファイルを `readFileSync('../../ext/value.ts')` のように直接読むと、リンク経由の読み取りや import と違って依存記録に残りません。そのファイルを変えたときは、対象パッケージにも変更があるかどうかにかかわらず、`REIN_FULL=1 bun run check:affected` を実行してください。通常選択が成功しても、このテストが実行されない場合があります。

Bun の`check:affected`は、テストを起動するたびに空の一時ディレクトリを用意し、`TMPDIR`、`TMP`、`TEMP`に指定します。この中に作ったスクリプトは依存記録に残さず、検査後にディレクトリごと片付けます。そこから読み込んだ外部の共有モジュールは引き続き照合します。一時領域のシンボリックリンクを通して Git のルート内のファイルを読む場合は、リンク先を記録します。

テストが自分で作り、読んでから消すファイルは、`os.tmpdir()` の下に置いてください。専用の一時領域の外で読み込み後に削除や上書きをすると、入力の変更と区別できないため、そのテストの依存記録を破棄します。毎回同じ処理をすると、無関係な変更でもそのテストが選ばれ続けます。

### 同じ作業ツリーで検査が重なったとき

テストは並行して実行できます。Rein は Bun 内蔵の SQLite を使い、`.rein-records/writers.sqlite` で記録の保存順を管理します。依存記録を保存するときは、排他中に最新の記録を読み直します。別の実行が記録した失敗は、その失敗を知らずに始まった実行の成功では消しません。読み込み中の例外で結果が分からなかった場合も、並行した成功で記録を復活させず、次に変更を検査するときにそのテストを選び直します。

全件成功時に記録したパスが1つでも差分から消えたり、読めなくなったりした場合は、その記録による免除を見送ります。パスがすべて残っていれば、内容が同じものを個別に照合します。

全件成功の記録は、入力の確認を開始した順で管理します。新しい実行が全件成功の保存に進むと、それより古い実行は上書きできません。記録ファイルはそれぞれ一時ファイルを書き終えてから置き換えます。強制終了で残った一時ファイルは次回その記録を保存するときに片付けます。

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

b は `.rein.json` の `src/**` に `src/input.ts` が一致したため選ばれました。まず5行目の2件で同じ準備を繰り返していないか調べます。子プロセスで使う入力は記録に残らないことがあるため、設定を削る前に、入力を壊したときの失敗を拾えるか確かめてください。a は Bun 自身も実行したので、設定を外しても今回の実行は減りません。

ファイルの時間は Bun の JUnit から取ります。「最長」はテストを定義した行ごとに実行時間を合計し、最も長かった行を示します。スキップを除いて2件未満の場合や、実行したテストの行番号や時間が欠けた場合は省略します。並列で動くため、足しても全体の待ち時間にはなりません。時間が欠けている場合や値が不正な場合は、末尾に「時間不明」と表示します。時間は次回の選択には使いません。

表示するパスは設定や依存記録に一致した変更です。Bun 内部の判断経路は分かりません。記録が古い場合、記録がない場合、前回失敗した場合も区別します。全件に広げた場合は共通の理由を一度だけ表示し、ファイル別の時間は `全件実行:` に並べます。読み込み時の異常などで Bun の `--changed` の結果を確認できない場合、その実行分の理由は表示しません。

`--explain` 単独では通常どおり記録を更新します。`--audit` と併用すると、通常選択の理由と選択外での失敗を、記録を更新せずに確認できます。

### 選択漏れを調べる

Bun で選択漏れを調べるには、正常な状態で全 quality の記録を作り、調べたい変更を加えてから次を実行します。

```sh
bun run check:affected --audit
```

通常の選択分に続けて、選択外の quality も実行します。選択外で失敗したファイルは `選択外で失敗:` に表示します。たとえば子プロセスで読む入力が依存記録にないときは、変更と失敗の関係を確認してから `.rein.json` の `dependencies` に対応を足してください。どちらのグループの失敗でも終了コードは非ゼロです。結果を読み取れない場合や中断時はそこで停止します。

診断は依存記録と全件検査の確認記録を更新しません。`REIN_FULL=1` とは併用できません。通常選択が全件なら比較対象はありません。失敗が出なかった場合も、別の変更での選択や skip されたテストの結果は分かりません。

### 全件実行で依存記録を更新する

main checkout で実行すると、ほかの worktree で使える記録を作れます。`REIN_FULL=1`を付けた`check:affected`は、変更が無くても全 quality を実行し、成功すると依存記録を保存します。npm や pnpm の repo では、`bun run`をその package manager の`run`に置き換えます。

```sh
REIN_FULL=1 bun run check:affected
```

次の変更後に新しい worktree で全 quality の実行が続くときは、main checkout で同じコマンドを実行して記録を更新できます。

- `package.json`、`.rein.json`、`bunfig.toml`、lockfileのどれかを変えた
- Bun か Node の版を変えた

### テストを軽くした後も同じ故障を拾えるか確かめる

`/rein:improve-tests speed` では、エージェントが時間のかかる1ファイルを調べ、繰り返す準備を共通化するか、独立したケースを並列に実行します。編集前後の所要時間を各3回測り、テスト名と結果、選択外の失敗、以前検出できた故障を確認します。確かめられない場合や短縮が明確でない場合は、今回の編集を戻す手順です。作業中の差分を使えます。PR は作成しません。

`rein improve start speed` はこの手順を表示します。エージェントが変更案と故障を用意し、rein が編集、検査、必要な取り消しを行います。複数のテストで同じ CLI の起動が遅ければ、起動だけを測ります。本体側に原因があれば、実装を変更する前に根拠と改善案を報告して止めます。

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

`summary` で各回の中央値、本体別の変異の比較件数、追加・選定外故障の判定を確認できます。故障番号は `faults`、`heldOut` の順に1から数えます。`events` の `samples` は交互計測の全回、`round` は各3組の中央値と実行名を含みます。各組の旧−新を短縮幅とし、最小の短縮幅が正で幅のばらつき（最大−最小）より大きいことを求めます。不明確なら一度だけ再計測し、全6組のうち最小の代わりに2番目を使います。全組の合計でも短縮が必要です。統計的な保証はありません。

`lost`、失敗内容の変化、比較不能、通常検査の失敗、短縮不明なら終了1で元に戻します。`previously-missed` は以前からの見逃しです。競合時は他の編集を残し、`reason` に復元失敗を示します。`original` は失敗後に本文が元と一致したかを示します。強制終了や検査中の一時的な変更、外部環境、同じ失敗文面での要求の違いは確認できません。

#### 1ファイルの新旧を交互に測る

未コミットの変更も含め、編集直前のテストを checkout の外に退避します。

```sh
work=$(mktemp -d "${TMPDIR:-/tmp}/rein-speed-XXXXXX")
cp test/example.test.ts "$work/before.ts"
```

そのファイルだけを編集してから、次を実行します。

```sh
rein improve measure test/example.test.ts --before "$work/before.ts"
```

並列数を増やす場合は、同時に動くプロセスの負荷と上限を利用者に確認します。たとえば Git の状態を変える検査なら、最初は別々の一時リポジトリで2組を実行します。片方が失敗しても、両方の後片付けが終わってから失敗を返します。

毎回、現在の作業ツリーの一時コピーに対象テストを置き、旧→新、新→旧、旧→新の順で単独実行します。コピー作成と設定の `prepare` は計測外です。起動とテスト内の準備を含む経過時間をミリ秒で `runs` に、中央値を `beforeMs` と `afterMs` に、全回で一致したテスト名を `tests` に出します。失敗、skip、実行0件、名前の重複や不一致があれば停止します。

中央値と各組の差を確認します。短縮が明確でなければ同じ条件でもう一度だけ計測し、最初の3組も含めた全6組で判断します。それでも負荷のばらつきと区別できなければ、変更を戻します。

実装や共通 fixture は全回で現在の版を使います。複数ファイルを変更した効果はこの方法では比較できません。計測の成功だけで高速化や検出力の維持は判定できないため、各回のばらつきと故障の検出結果も確認します。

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
  cp .rein-records/mutator/report/mutation.json .rein-records/history-before.json
```

次の実行で報告が上書きされるので、比較元は `report` の外に残します。テストだけを編集し、同じ環境と同じテスト範囲で比較します。`--with-assurance` を使う場合は両方に付けます。

```sh
bun run mutation src/history.ts --compare .rein-records/history-before.json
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

依存グラフで対象を絞らないため、無関係な文書の変更でも比較不能になるため、結果とログは上の例のように外部へ保存します。テストファイル一覧（順序を含む）が違う場合や、旧形式で条件や失敗情報がない場合は `incomparable` です。変更前に戻して採り直してください。旧 `retained` は前後に失敗があったことだけを示します。

`changes` の `added` と `removed` はファイル別の実行名の増減です。同一実行の正常版と故障版で一覧が変わると比較不能です。`failures` はケース名と JUnit の失敗メッセージの SHA-256 を記録します。ファイルをまたいで同名のケースは同じ名前として扱い、片側だけにある名前は改名の可能性があるため照合から外します。

例えば同じ `repeat` 内で、以前は `expect(matches("aaa")).toBe(true)` が失敗し、今回は `expect(matches.toString().includes("1 + shift")).toBe(true)` が失敗しても、どちらも期待値が true、実値が false なら同じ文面になり、区別できません。逆に値やパスだけで文面が変わることもあります。`detected-again` でも同じ要求を検出したかは未確認です。前後の入力、期待値、故障とログを照合してください。ログには実値が含まれ、ハッシュからも候補値を推測できるため、共有前に内容を確認してください。

終了コード 0 でも比較不能や見逃しを含みます。`unchecked` に示す環境変数、別途コピーする node_modules、ルート外やコピー対象外の入力、リンク先、prepare の生成結果、外部サービス、実行中の変更などは追跡できません。依存関係や実行条件を揃えてください。

### `check:feedback`の実行が漏れるとき

プラグインは、`Bash`の前に動く`PreToolUse` hook と、`Bash`の後に動く`PostToolUse`と`PostToolUseFailure`の hook を同梱しています。3 つとも同じスクリプトです。プラグインを有効にし、repo に`.rein.json`があれば、hook は既定で動きます。

次の表で Git を直接呼び出す例では、commit の直前に対象の Git worktree を特定し、変更のあるディレクトリで `check:feedback` を実行します。失敗すると commit を止め、診断をエージェントへ返します。

事前 hook は、検査対象の同じファイルにステージ済みと未ステージの変更がある場合や、削除をステージしたパスに Git が未追跡として表示するファイルが残っている場合、パスを示して commit を止めます。コマンド実行前に判定するため、`git commit -a` や `git add … && git commit` でも止まります。`git diff` と `git diff --cached` で差分を確認し、ステージと作業ツリーの内容を揃えてから commit を単独で実行してください。submodule の参照をステージした場合は、その中の未追跡ファイルなども Git が同じパスの変更として報告するため、submodule 内の差分も確認してください。別ファイルの未ステージ変更は検査に含まれるため、検査した内容と commit の内容が異なる場合があります。

| Home Repo で実行するコマンド | 検査する worktree |
| --- | --- |
| `git commit -m x` | hook 入力の `cwd` を含む worktree |
| `git -C repos/app commit -m x` | `repos/app` を含む worktree |
| `env git -C repos/app commit -m x` | `repos/app` を含む worktree |
| `command git -C repos/app commit -m x` | `repos/app` を含む worktree |
| `/usr/bin/git -C repos/app commit -m x` | `repos/app` を含む worktree |
| `cd ../app && git commit -m x` | `../app` を含む worktree |
| `cd "../my app" && ./release.sh` | 移動先で commit があれば事後に検査 |

`env FOO=1 git -C repos/app commit -m x` のような変数代入や `env -u FOO git -C repos/app commit -m x` にも対応します。`GIT_DIR` や `GIT_WORK_TREE` の指定、`env -S` や `eval` の文字列内での `git -C` による commit を検出した場合は手動検査を案内します。その他の `env` オプションでは対象を推定せず、Git の commit を検出した場合に手動検査を案内します。

移動先は hook の `cwd` からの相対パスか絶対パスで指定します。空白を含むパスは引用符で囲んでください。hook はコマンドを実行して移動先を調べることはありません。変数で指定した移動先や、複数の異なるディレクトリでの commit を検出した場合は、自動検査を見送り、対象で `check:feedback` を手動実行するよう案内します。サブシェルや `pushd` での移動を検出した場合も手動検査を案内します。シェルの関数・別名・条件分岐や、スクリプト内部の移動は追跡できません。確実に検査するには、対象ごとに上表のコマンドを分けて実行してください。

事後 hook は開始位置から解決した対象と、移動前後の作業場所を worktree ごとにまとめ、HEAD の reflog で新しい commit を探します。commit するか事前に分からないスクリプトでも、対象の worktree が分かれば事後に検査できます。commit で変わったファイルを含むディレクトリと、変更が残るディレクトリが対象です。同じ session で事前検査に通った内容と一致すれば、二重に検査しません。失敗時は SHA と診断を返し、commit は残します。読み取った位置と検査済みの内容の指紋は session と worktree ごとに OS の一時ディレクトリで管理します。

単独利用では同梱の hook を使います。tack などで固定版を使う場合はこの動作を確認した SHA に更新し、各イベントで一度だけ `bun --no-env-file "$REIN_ROOT/src/commit-hook.ts"` を起動します。ホストの JSON をそのまま標準入力に渡し、標準出力をそのまま返してください。事前・事後で同じ一時ディレクトリを使い、`session_id` と `tool_use_id`（agy では `conversationId` と `toolCall.id`）を保持します。事後の `cwd` は開始位置に書き換えません。成功・失敗の事後イベントまで確認してから、呼び出し側の開始位置の保存、二度目の起動、通知の合成を外します。単独版と固定版の重複登録も避けてください。

`cd repos/app && ./release.sh` では事前に子の比較元を用意できます。`cd repos/app; ./release.sh` や改行区切りでは移動の成否が分かりません。事後の `cwd` で初めて子を観測した場合は、commit の有無を判定できない旨と対象を通知します。対象のパッケージで `bun run check:feedback` などを手動実行してください。比較できて commit がなければ通知しません。reflog が読めない状態が続く間は、同じ session・worktree・HEAD での案内を一度に抑えます。事前に空と確認できた reflog には、その後の最初の commit から検査を適用します。保存した位置が削除され、新規の commit を識別できない場合は、比較不能を通知して現在の末尾から追跡を再開します。判定不能の通知は移動だけでも出ることがあります。検査対象は事後の作業ツリーであり、commit 自体の内容を保証しません。

session はあっても呼び出し ID や開始記録がない場合、事後の `cwd` とコマンドから判断します。`cd repos/app && ./release.sh` なら、事後の場所が Home で子を解決できれば子を確認します。すでに `repos/app` にいる場合はその場所を確認し、同名の孫には移動しません。どちらの解釈も可能な場合や移動先を解決できない場合は、事後の場所を確認し、ほかに未検査の対象がないか手動確認を案内します。移動だけの事後イベントはこの補完から除きます。移動を伴わない `git -C` は指定先を確認します。開始位置の復元は保証できないため、ホストが返さなかった場所では必要に応じて `check:feedback` を手動実行してください。

Claude Code 2.1.352 では、`command git -C ../app` と `/usr/bin/git -C ../app` のどちらでも、移動先だけで検査が実行され、失敗すると commit が止まることを確認しました。この 2 形式の事後検査は模擬入力で確認しました。Codex と agy での実入力は未確認です。

Claude Code 2.1.351 では、`env git -C` の事前・事後入力に移動前の `cwd`、`tool_input.command`、`session_id` があり、移動先の検査が失敗すると commit が止まることを確認しました。Codex と agy での `env git -C` の実入力は未確認です。

Claude Code 2.1.346 と Codex CLI 0.177.4 では、`env` なしの `git -C` と `cd … && git commit` の事前入力に、移動前の `cwd`、`tool_input.command`、`session_id` があることを確認しました。Claude Code では移動先の検査が失敗すると `git -C` の commit が止まることも確認しました。事後にも同じ情報が届くことを Claude Code では `git -C` の commit、Codex では両形式の `git status` で確認しました。Claude Code の `cd` を伴う commit と Codex の両形式の commit は実行許可が下りず、事後入力は未確認です。agy の別 repo 操作は `toolCall.args.CommandLine` と `conversationId` を使った模擬入力で確認しています。

事後 hook が検査できないものは次のとおりです。

- hook 入力から特定した worktree の外で作った commit
- reflog の action が`commit`で始まらない commit。衝突なしの`cherry-pick`、`revert`、`merge`、`rebase`が当たる
- `GIT_REFLOG_ACTION`を変えて作った commit と、`git commit-tree`と`git update-ref`で作った commit
- reflog を持たない repo の commit。`core.logAllRefUpdates`が`false`の repo が当たる
- session の最後の`Bash`の後に着地した、背景で走らせたコマンドの commit。その後に`Bash`の呼び出しが無いので、検査されない
- 読んだ位置がまだ無い session と worktree で、最初に`Bash`の後の hook が動いた呼び出しの commit
- hook の入力に`session_id`が無いときの commit

別の端末で作った commit も、同じ worktree に対する次の事後 hook が検出することがあります。

`Bash`の前の hook で`check:feedback`が 600 秒で終わらないときも、commit は止まります。`Bash`の前の hook が異常終了したときも、`Bash`の実行は止まります。`Bash`の後の hook では、時間切れでも異常終了でも、`Bash`は止まらず、そのことがエージェントへ伝わるだけです。どれも、hook の`"onFailure": "block"`の指定によるものです。Claude Code では 2.1.295 以降が必要です。Codex でも`Bash`の前の hook が時間切れになるか異常終了すると、`Bash`は止まります。これは codex-cli 0.173.0 で実行して確かめた結果です。Codex の文書は`onFailure`を説明していません。`check:feedback`に 600 秒を超えて時間がかかる repo では、`check:feedback`を速くするか、`.rein.json`に`"commitHook": false`を書きます。

agy では、同じスクリプトが`run_command`の前の`PreToolUse`と後の`PostToolUse`で動きます。session は入力の`conversationId`で見分けます。agy 1.5.26 で確かめた、Claude Code と Codex との違いは次のとおりです。

- `PostToolUseFailure`の hook はありません。agy は失敗したコマンドの後にも`PostToolUse`を起動するので、後ろの層は`PostToolUse`だけで動きます
- `run_command`の前の hook の通知は、エージェントへ伝わりません。`check:feedback`を実行しない理由の通知が当たります
- `run_command`の後の hook の失敗と通知は、コマンドの結果の文の末尾に、空行を挟んで足されます。入力に結果の文字列がない場合は、失敗の文だけを返します。通知だけなら空のオブジェクトを返します
- hook が時間切れになるか異常終了すると、agy はコマンドを通します。agy には`onFailure`の指定がありません。そのため、`check:feedback`が 600 秒で終わらない commit は、前の層でも後ろの層でも止まらず、報告もされません
- `run_command`の後の hook より後に、コマンドの結果を置き換える別の hook が走ると、rein の失敗の文は消えます
- `run_command`のほかの道具が作った commit は検査しません

以前の版の`apply`は、Git のルートの`AGENTS.md`へ`check:feedback`を実行する指示を書きました。今の`apply`と`apply --update`は、その指示の行を見つけると、パスと行番号を表示します。`AGENTS.md`は変えません。要らなければ、その行を消します。

hook を切るには、`.rein.json`に`"commitHook": false`を書きます。repo に commit されるので、チームの全員で揃います。手で置いた hook があれば外します。手動hookからの移行は[エージェントへの指示と引き継ぎ](skills/setup-rein/SKILL.md#エージェントへの指示と引き継ぎ)に従います。

## 旧版からの移行

rein は手元で検証します。担当の起動、GitHub の履歴収集、Issue と Draft PR の公開は [tack の implement](https://github.com/thkt/tack/blob/d984ff1431b5db8a0837fa127412a68dfb97af1d/skills/implement/SKILL.md) が担当します。廃止したコマンドは終了 1 で止まり、投稿や記録の削除は行いません。

### 切り替える前に

1. 定期実行の新規起動を止めます。実行中のジョブは中断せず、使っている rein・tack の完全なコミット SHA、Bun の版、コマンドと作業場所を控えます。旧版を別の場所に固定し、既存の実装や公開が終わるまで残します。
2. CI の専用 checkout を含め、各リポジトリで `git worktree list` を確認し、各作業場所で次を実行します。記録が空でも、未コミットの差分、ジョブのログ、公開先の Issue・PR と照合します。

```sh
git status --short --branch
git branch -a --list '*rein/improve-*'
dir=$(git rev-parse --absolute-git-dir)
ls -la "$dir/rein" "$dir/agent-gate"
```

3. ディレクトリがあれば保護された checkout 外にコピーし、元と照合します。特に `agent-gate/launch.json`、`rein/pending-pr.json`、`improve-result.json`、`improve-{tests,lint}.jsonl`、`local-*`、外部の本文・計画・差分・未追跡ファイルを保管します。Git の clone だけでは残りません。保存済みの受容記録や作業中の worktree は消しません。
4. 未完了なら更新を待ちます。tack は開始した版の `bun <implementの場所>/scripts/launch.ts resume <元のworktree> --inspect local` で確認し、同じ版で案内に従います。旧 rein の担当が実行中ならその担当が元の手順で検証し、旧版の `improve finish tests --exit <0か1>` または `improve finish lint --exit <0か1> --body-file <報告>` で終了します。結果だけを作ったり、ログを初期化する start や run をやり直したりしません。
5. `pending-pr.json` がある場合は branch、commit、差分、送信先と、閉じたものを含む既存 PR の head・base・SHA を確認します。応答消失時は再投稿しません。一致する Draft があれば URL を照合し、開始時の版に既存 Draft の再利用機能があると確認できた場合だけ、同じ checkout で同じ `improve pr`（種類、題、本文、パスも同一）を再開します。未作成と確定した場合も元の公開許可の範囲で同じ旧版から再開します。検索失敗、不一致、重複の疑いは人が確認するまで止めます。
6. 完了結果と URL を退避し、必要な検証資料を移したら切り替えます。旧ログは元の版で参照します。新しい session への流用や一括変換は行いません。

### コマンドと CI の移行表

| 以前の手順 | 切り替え後 |
| --- | --- |
| `improve start tests`、`run tests` | 担当に `rein improve local tests --module src/input.ts` を依頼。単独の CLI は担当を起動しません |
| `improve start lint`、`run lint`、`findings`、`review` | `rein improve local lint` に手元の資料を用意。履歴収集と再発の確認は [tack の実装完了時の手順](https://github.com/thkt/tack/blob/d984ff1431b5db8a0837fa127412a68dfb97af1d/skills/implement/recurrence.md) に従います |
| `improve finish tests`、`finish lint`、末尾の exit 行や結果ファイルを読む CI | 定期ジョブを外し、CI は対象の `bun run check` などで全件検査。改善結果は担当が報告し、計画表示や `complete: false` を成功に数えません |
| `improve pr tests`、`pr lint` | 公開が必要なら対象と権限を確認して tack に依頼。新規は `launch.ts start <Issue番号>`、中断時は同じ worktree で resume。重複確認前に新しく起動しません |
| 暗黙の改善ログ | `rein improve local tests` が返す ID を個別検証の `verify` と `body tests` に `--session` で指定。指定なしでは記録しません。`count` は `--local` の有無によらず集計だけを返します |

`start speed`、`measure`、`speed`、`probe`、`faults`、`scan`、`accept`、`diagnose`、`apply lint` とローカルの報告用雛形も引き続き使えます。

### 再インストールと版の固定

[CLI の導入](#cli-を用意する)に従い、別の共有 checkout または開発依存に新しい完全な SHA を指定します。開発依存では lockfile を更新し、CI では同じ lockfile から再インストールします。tack も確認した SHA に固定し、`git submodule update --init --recursive` でその版が指定する rein を使います。単独版を更新しても tack 同梱版は変わりません。

例えば tack の `d984ff1431b5db8a0837fa127412a68dfb97af1d` は rein の `0cb96d2587f5140f589a93358322e7018d480e68` を指定しています。この同梱版には `improve local` がありません。tack では `git rev-parse :rein` と `git -C rein rev-parse HEAD` の一致を確認し、単独の改善には別途固定した新しい CLI を使います。同梱版だけを手で置き換えると tack の `bin/rein` は停止します。

プラグインは旧版を無効化してから[導入手順](#導入する)で追加し直すか、[更新手順](#更新する)で置き換えます。対象 package で `command -v rein`、`rein setup inspect --repo "$PWD"` と `rein setup verify --repo "$PWD"` を確認します。CI でも同じ版を確認し、旧コピーや古いジョブへの参照、hook の二重登録がないことを確かめます。

## 更新する

バージョンごとの変更と、更新のときに確認する点は[変更履歴](CHANGELOG.md)にあります。

旧名の `setup-rein` を使っている場合は、hook が二重に動かないよう旧プラグインを無効化または削除し、マーケットプレイスや clone を更新してから [導入手順](#導入する) に沿って `rein` を追加します。導入用スキルの名前は `setup-rein` のままです。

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

旧版から移行するときは、対象 package で `rein setup apply --update --repo "$PWD"` を実行し、表示された差分に従って scripts を変更します。`apply --update` はファイルを変更しません。`bun scripts/rein/runtime.mjs affected` などは `rein affected` に替えます。CI・定期実行も確認し、プロジェクトの Node.js 指定は維持します。旧 `scripts/rein/` は手編集の有無と参照が残っていないことを確認してから削除してください。

## 開発

開発用の Bun は 1.5.0 です。次の手順で、現在のシェルとそこから起動する子プロセスに固定版を使えます。

```sh
version=$(node -p "require('./package.json').packageManager")
bun_path=$(npm exec --package="$version" -- sh -c 'command -v bun')
export PATH="$(dirname "$bun_path"):$PATH"
bun --revision
bun install --frozen-lockfile --ignore-scripts
bun run check
```

このリポジトリの commit hook を使う場合は、上のシェルからエージェントを起動してください。Bun 1.5 をフルパスで起動しても、hook や子プロセスは `PATH` から Bun を探します。1.5.0 未満の Bun が先に見つかると `bun lint` が失敗します。

`bun run lint` と `bun run typecheck` は Bun 組み込みの型情報付き lint と型検査を使います。Bun 1.5 の型検査は前回の結果を再利用します。全ファイルを検査し直すには `bun run typecheck --force` を実行します。`tsconfig.json` の `target` と `lib` は ESNext です。固定版の Bun は Oxlint の `typescript/no-unsafe-class-instance-assignment` に未対応です。

導入先の検査対象を調べるテストでは、Oxlint と tsc の代わりに `bun lint` と `bun check` を使います。`tsc --showConfig` の出力はテスト用の tsconfig の内容で代用するため、実際の tsc による設定の展開は検証しません。

組み込みの `bun lint` には Bun 1.5 が必要です。CI では固定版で全検査を実行し、最新安定版でも型検査、テストの分類と実行を確認します。

### 検証の分担

| 検証方法 | 担当する範囲 | 手元で実行するコマンド |
| --- | --- | --- |
| Lean | 任意の集合や履歴に対する定理。テスト選択64通りと検出履歴160通りは Lean が出した期待値と実装を照合する | `bun run check:proofs`（elan が必要） |
| Z3 | 依存記録の統合と変更検出の論理式を検査し、[契約の索引](docs/invariants.md) と実装ファイルの対応も照合する | `sh scripts/check-contracts.sh`（Z3 が必要） |
| TLA-ts | 本番の判定関数を有限の入力で探索する。テストの選択と補完、失敗後の再試行、worktree 間の記録再利用、実行中の変更など | `bun run check:tla` |
| TLA-ts の故障検出 | 全25モデルで実装に計67通りの故障を入れ、指定した不変条件がそれぞれの誤りを検出するか確認する | `bun run check:tla:mutation` |
| Quint | 依存記録の規則を最大12ステップ、計20,000例で検査する。固定の履歴は Git と Bun で再生する | `bun run check:quint` |
| fast-check | 変更ファイル、依存関係、全件成功の記録を組み合わせて実装の性質を調べる | `bun test ./tests/selection-properties.test.ts` |
| Bun Test | 実ファイル、Git、子プロセスを使い、判定関数の呼び出し方や CLI の結果を確認する | `bun run test` |
| ミューテーションテスト | 指定した実装に故障を入れ、テストが検出できるか調べる | `bun run mutation <モジュール>` |

固定版の CI と同じ検査を手元で行うには、`bun run check`、`bun run check:tla`、`bun run check:tla:mutation`、`bun run check:proofs`、`sh scripts/check-contracts.sh` を実行します。`check` は静的検査、分類と全テストを実行し、Quint と fast-check も含みます。通常の `bun run mutation` は必要なときに個別に実行します。[モデルの仮定・保証と検査の分担](docs/proofs.md)も参照してください。

| 置き場所 | 内容 |
| --- | --- |
| `src/` | CLI と実行部の正本 |
| `proofs/` | Lean の証明と実装照合用の期待値の生成 |
| `models/` | Quint の依存記録モデルと、実装の判定関数を呼び出す TLA-ts のモデル。[検査範囲](docs/proofs.md) |
| `tests/` | テスト。直下に`<対象>.test.ts`を置く |
| `bin/rein` | Home Repo と単独利用で共通の CLI |
| `hooks/` と `skills/` | プラグインの hook 定義とスキル |

`bun run check` で検査します。リリース時は同じ PR で `package.json` と `.claude-plugin/plugin.json` の `version` と[変更履歴](CHANGELOG.md)を更新します。

テストを個別に実行するには `bun test ./tests/<ファイル名>` を使います。

`bun run mutation <モジュール>` の一覧は直接 import したテストで判定します。`childProcess: true` の項目は `bun run mutation <モジュール> --key '<鍵>'` で 1 件ずつ確かめます。各回に全テスト 1 回分の時間がかかります。

Bun のバージョンは`package.json`の`packageManager`で固定しています。Node.js は`.node-version`で`latest`を指定しています。CI も同じファイルを読みますが、更新のタイミングによってはローカルと CI で Node.js のメジャーバージョンが異なることがあります。`~/.bun`へ書き込めないサンドボックスでは、`bun install --frozen-lockfile --ignore-scripts --cache-dir=<書ける場所>`で依存を導入します。

thkt/dotagents の`5d572fc36408`から移しました。それ以前の履歴は thkt/dotagents にあります。

## ライセンス

[MIT](LICENSE)
