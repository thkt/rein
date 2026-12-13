# rein

JavaScript／TypeScript の repo へ、静的検査と関連 quality テストの反復コマンド（`check:feedback`、`check:affected`、`check:classification`）を導入する CLI と、Claude Code、Codex、agy（Antigravity CLI）のプラグインです。

導入には Bun 1.4.5 以上が必要です。対象は、パッケージマネージャーに npm、pnpm、Bun のいずれかを使い、テストランナーに Vitest または Bun テストを使う repo です。

## Claude Code へ導入する

```bash
claude plugin marketplace add thkt/rein
```

```bash
claude plugin install setup-rein@rein
```

導入後は、対象 repo の Claude Code で`setup-rein`スキルを呼びます。導入手順は[スキル本体](plugins/setup-rein/skills/setup-rein/SKILL.md)にあります。

テストが遅いときは、Bun テストと `mutation` を使う repo で `/improve-tests speed` を実行します。対象を絞るなら `/improve-tests speed test/run-history-interface.test.ts` のように指定します。

プラグインを入れると、`improve-tests`スキルも使えます。`mutation`を接続した対象 repo の Claude Code で`/improve-tests src/x.ts`のように改善するモジュールを渡して呼ぶと、導入済みの実行部が改善手順を返します。merge せずに閉じた PR の壊し方は、次の実行でまた出ます。出さないようにするには、その壊し方を理由を付けて`mutator.accepted.json`へ足します。

## Codex へ導入する

```bash
codex plugin marketplace add thkt/rein
```

```bash
codex plugin add setup-rein@rein
```

プラグインを入れたら、同梱の hook を Codex で承認します。CLI では`/hooks`を開きます。デスクトップアプリでは入力欄の「Review hooks」を選ぶか、「Settings > Hooks」を開きます。承認するまで hook は動かないので、エージェントの commit は`check:feedback`で検査されません。

導入後は、対象 repo の Codex で`$setup-rein`を呼びます。動作確認は[導入手順](plugins/setup-rein/skills/setup-rein/SKILL.md#導入したブランチで動作を確かめる)に従います。

`improve-tests`スキルも、対象 repo の Codex で`$improve-tests`として呼べます。

## agy へ導入する

agy は、Claude Code 向けのプラグインのディレクトリを変換して取り込みます。rein の repo を clone し、clone した場所の`plugins/setup-rein`を渡します。確かめた agy の版は 1.5.26 です。

```bash
git clone https://github.com/thkt/rein.git
```

```bash
agy plugin install <clone した場所>/plugins/setup-rein
```

取り込むと、`run_command`の前と後に動く hook が入ります。

## 更新する

バージョンごとの変更と、更新のときに確認する点は[変更履歴](CHANGELOG.md)にあります。

プラグインを新しいバージョンにします。Claude Code では次の 2 つを実行して、Claude Code を再起動します。

```bash
claude plugin marketplace update rein
```

```bash
claude plugin update setup-rein@rein
```

Codex では次の 2 つを実行します。

```bash
codex plugin marketplace upgrade rein
```

```bash
codex plugin add setup-rein@rein
```

agy では、clone を新しくしてから、導入のときと同じコマンドを実行します。取り込み済みのプラグインは置き換わります。

```bash
git -C <clone した場所> pull
```

```bash
agy plugin install <clone した場所>/plugins/setup-rein
```

更新で hook の定義か同梱のスクリプトが変わると、Codex はその hook の承認を求めます。起動時に`/hooks`を開くよう警告が出たら、導入のときと同じ操作で承認し直します。承認し直すまで、hook は動きません。

プラグインを更新しても、対象 repo の`scripts/rein/`は古いバージョンのままです。対象 repo で`setup-rein`スキルを呼び、導入済みの実行部の更新を頼みます。スキルは[`apply --update`](plugins/setup-rein/skills/setup-rein/SKILL.md#導入済みのファイルを更新する)を実行し、`package.json`の scripts との差分を表示します。

0.6.4 以前の`mutation.md`の例に沿って、エージェントの出力の`improve-tests: exit`か`improve-lint: exit`の行を読む shell で CI を組んだ対象 repo は、更新の後、その CI が常に非ゼロで終わります。改善の手順は、終わり方を最後の行に書かず、`improve finish`で渡すようになったためです。CI のコマンドを、[定期実行の手順](#改善を定期実行する)の`improve run`の形へ替えます。

## 導入後の対象 repo

全体 check と CI は全テストを実行します。新規導入では、全テストが関連選択の候補（quality）になります。

`.rein.json`の`assurance`に指定したテストファイルは、`check:affected`と既定の`mutation`の対象から外れます。更新時は既存の指定を保ちます。

スキルを実行したエージェントは、既存の検査やテストを外さず、採用した静的検査を全体 check と CI に追加します。そのうえで、対象 repo へ次のものを置きます。

| 置かれるもの | 役割 |
| --- | --- |
| `.rein.json` | テストの収集範囲と関連選択の設定 |
| `scripts/rein/` | `check:affected`、`check:classification`、`mutation`の実行部。Bun テストの repo では依存の記録器も置く。Bun で`mutation`を接続すると`mutation-preload.ts`も置く。`mutation`は[@mizchi/mutator](https://github.com/mizchi/mutator)を起こし、`apply`がそれを`devDependencies`へ固定バージョンで入れる |
| `package.json`の scripts | 反復コマンド（`check:feedback`、`check:affected`、`check:classification`）と、改善のコマンド（`mutation`）の登録 |
| `.rein-records/` | Bun テストの repo で`check:affected`が保存する依存記録。Git の変更には現れない |

対象 repo へ追加される3つのコマンドの役割は次のとおりです。

| コマンド | 役割 |
| --- | --- |
| `check:feedback` | 導入時に選んだ静的検査と`check:affected`をまとめた診断用コマンド。失敗時は非ゼロで終了する |
| `check:affected` | Git の変更と依存関係（Bun では依存記録、Vitest では import のつながり）から、影響を受ける quality テストを選んで実行する。Bun では前の実行で落ちた quality テストも通るまで毎回実行する。影響範囲を特定できない変更では全 quality を実行し、理由を表示する |
| `check:classification` | テストの収集範囲と assurance の指定を検査する。`check:affected`の実行前にも同じ検査を行う |

導入時の`verify`は、対象の package で分類が完了し、`check:affected`と`check:feedback`の両方で全 quality が成功したことを確認します。たとえば`check:feedback`が`git diff --check`だけだと、終了コードが 0 でも検証に失敗します。独自のスクリプトから呼ぶ場合は、環境変数を引き継いでください。静的検査の抜けや、失敗が正しく伝わるかは、[導入手順](plugins/setup-rein/skills/setup-rein/SKILL.md#導入したブランチで動作を確かめる)のとおり、実際に違反を入れて確認します。

### worktree を足して作業する Bun テストの repo

新しい worktree の`check:affected`は、同じ repo のほかの checkout から依存記録を探します。手元の記録が古い実行環境や設定で作られた場合も、今の条件に合う記録があればテストごとに使います。前回失敗したテストや、スキップで手元の記録が消えたテストは再実行します。使える記録がどこにもなければ、全 quality を実行します。

Bun のテストが直接読んだファイルは、Git が無視していてもパスと内容のハッシュを手元の依存記録に残します。次に Git の差分からテストを選ぶとき、内容が違えば読んだテストを再実行します。読み込み時と保存時でファイルの状態が違う場合は、そのテストの記録を残しません。ディレクトリの一覧だけで見つかる除外ファイル、`node_modules` 内、Git のルート外のファイルは対象外です。Git が無視するファイルだけを変えたときは、`REIN_FULL=1 bun run check:affected` で全 quality を実行してください。

Bun の`check:affected`は、テストを起動するたびに空の一時ディレクトリを用意し、`TMPDIR`、`TMP`、`TEMP`に指定します。この中に作ったスクリプトは依存記録に残さず、検査後にディレクトリごと片付けます。そこから読み込んだ外部の共有モジュールは引き続き照合します。一時領域のシンボリックリンクを通して Git のルート内のファイルを読む場合は、リンク先を記録します。

テストが自分で作り、読んでから消すファイルは、`os.tmpdir()` の下に置いてください。専用の一時領域の外で読み込み後に削除や上書きをすると、入力の変更と区別できないため、そのテストの依存記録を破棄します。毎回同じ処理をすると、無関係な変更でもそのテストが選ばれ続けます。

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

Bun で選択漏れを調べるには、正常な状態で全 quality の記録を作り、調べたい変更を加えてから次を実行します。

```sh
bun run check:affected --audit
```

通常の選択分に続けて、選択外の quality も実行します。選択外で失敗したファイルは `選択外で失敗:` に表示します。たとえば子プロセスで読む入力が依存記録にないときは、変更と失敗の関係を確認してから `.rein.json` の `dependencies` に対応を足してください。どちらのグループの失敗でも終了コードは非ゼロです。結果を読み取れない場合や中断時はそこで停止します。

診断は依存記録と全件検査の確認記録を更新しません。`REIN_FULL=1` とは併用できません。通常選択が全件なら比較対象はありません。失敗が出なかった場合も、別の変更での選択や skip されたテストの結果は分かりません。

main checkout で実行すると、ほかの worktree で使える記録を作れます。`REIN_FULL=1`を付けた`check:affected`は、変更が無くても全 quality を実行し、成功すると依存記録を保存します。npm や pnpm の repo では、`bun run`をその package manager の`run`に置き換えます。

```sh
REIN_FULL=1 bun run check:affected
```

次の変更後に新しい worktree で全 quality の実行が続くときは、main checkout で同じコマンドを実行して記録を更新できます。

- `package.json`、`.rein.json`、`bunfig.toml`、lockfile、`scripts/rein/`のどれかを変えた
- Bun か Node の版を変えた

### テストを軽くした後も同じ故障を拾えるか確かめる

`/improve-tests speed` では、エージェントが時間のかかる1ファイルを調べ、繰り返す準備を共通化するか、独立したケースを並列に実行します。編集前後の所要時間を各3回測り、テスト名と結果、選択外の失敗、以前検出できた故障を確認します。確かめられない場合や短縮が明確でない場合は、今回の編集を戻す手順です。作業中の差分を使えます。PR は作成しません。

`bun scripts/rein/runtime.mjs improve start speed` はこの手順を表示します。エージェントは編集と取り消しを担当します。複数のテストで同じ CLI の起動が遅ければ、起動だけを測ります。本体側に原因があれば、実装を変更する前に根拠と改善案を報告して止めます。

#### 1ファイルの新旧を交互に測る

未コミットの変更も含め、編集直前のテストを退避します。

```sh
work=$(mktemp -d "${TMPDIR:-/tmp}/rein-speed-XXXXXX")
cp test/example.test.ts "$work/before.ts"
```

そのファイルだけを編集してから、次を実行します。

```sh
bun scripts/rein/runtime.mjs improve measure test/example.test.ts --before "$work/before.ts"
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
bun scripts/rein/runtime.mjs improve probe test/run-history-interface.test.ts \
  --filter '原記録の' -- test/fixtures/history-cli.ts history show > "$dir/before.json"
```

編集後は `--compare` を追加します。行番号が変わっても、呼び出し元を最初に観測した順に照合します。

```sh
bun scripts/rein/runtime.mjs improve probe test/run-history-interface.test.ts \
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

Bun で子プロセス内の実装が `mutation` で全件未到達の場合、導入先で故障を定義しておけば、`/improve-tests speed` はその定義で検出力を比べられます。たとえば変更行を1行ずらしたときに、比較境界のテストが落ちるかを調べます。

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
bun scripts/rein/runtime.mjs improve faults faults.json > "$dir/before.json"
# テストの準備を変更した後
bun scripts/rein/runtime.mjs improve faults faults.json --compare "$dir/before.json"
```

rein は故障ごとに正常版と故障版を別々の一時コピーで準備し、故障版だけで `from` と一致する唯一の箇所を `to` に置き換えます。定義に未知のキーがある場合、正常版の失敗、実行0件、Bun が時間切れ（`TimeoutError`）を報告した場合、故障を入れても失敗0件の場合は停止します。比較時は実装の内容、故障定義と順序、準備・テスト引数、実行したテスト名と失敗したテスト名の一致を求めます。結果は定義順の `results` に入ります。

確認できるのは指定した故障とテストの組だけです。失敗理由までは照合しません。初回は意図した理由で失敗したかログを確認してください。標準検査で未到達だった件数は別に報告します。

### `check:feedback`の実行が漏れるとき

プラグインは、`Bash`の前に動く`PreToolUse` hook と、`Bash`の後に動く`PostToolUse`と`PostToolUseFailure`の hook を同梱しています。3 つとも同じスクリプトです。プラグインを有効にし、repo に`.rein.json`があれば、hook は既定で動きます。

エージェントが`git commit`で始まるコマンドを実行する直前に、変更のあるディレクトリで`check:feedback`が実行されます。失敗したときは commit が止まり、エージェントは`check:feedback`の診断を受け取ります。

`git -C <サブディレクトリ> commit`、`bash -c 'git commit …'`、スクリプトの中の commit のように、コマンドが`git commit`で始まらない commit もあります。`Bash`の後の hook は、`Bash`の入力の`cwd`を含む worktree の HEAD の reflog を読み、前回読んだ位置より後に足された commit を見つけます。commit があると、その commit が変えたファイルを含むディレクトリと、変更の残るディレクトリで、`Bash`の後の作業ディレクトリに`check:feedback`を実行します。同じ session の`Bash`の前の hook が、そのディレクトリで最後に`check:feedback`を通したときの内容と、今の作業ディレクトリが同じなら、もう一度は実行しません。その内容は、後の`Bash`の呼び出しをまたいで残ります。失敗したときは、エージェントが commit の SHA と`check:feedback`の診断を受け取ります。commit は取り消されません。読んだ位置は session と worktree の組ごとに OS の一時ディレクトリへ置きます。

`Bash`の後の hook は、次の commit を検査しません。

- 入力の`cwd`の worktree の外で作った commit。`git -C <別の worktree> commit`と`cd <別の repo> && git commit`が当たる
- reflog の action が`commit`で始まらない commit。衝突なしの`cherry-pick`、`revert`、`merge`、`rebase`が当たる
- `GIT_REFLOG_ACTION`を変えて作った commit と、`git commit-tree`と`git update-ref`で作った commit
- reflog を持たない repo の commit。`core.logAllRefUpdates`が`false`の repo が当たる
- session の最後の`Bash`の後に着地した、背景で走らせたコマンドの commit。その後に`Bash`の呼び出しが無いので、検査されない
- 読んだ位置がまだ無い session と worktree で、最初に`Bash`の後の hook が動いた呼び出しの commit
- hook の入力に`session_id`が無いときの commit

質問に答えるだけの応答や、commit を含まないコマンドでは、`check:feedback`は実行されません。

`Bash`の前の hook で`check:feedback`が 600 秒で終わらないときも、commit は止まります。`Bash`の前の hook が異常終了したときも、`Bash`の実行は止まります。`Bash`の後の hook では、時間切れでも異常終了でも、`Bash`は止まらず、そのことがエージェントへ伝わるだけです。どれも、hook の`"onFailure": "block"`の指定によるものです。Claude Code では 2.1.295 以降が必要です。Codex でも`Bash`の前の hook が時間切れになるか異常終了すると、`Bash`は止まります。これは codex-cli 0.173.0 で実行して確かめた結果です。Codex の文書は`onFailure`を説明していません。`check:feedback`に 600 秒を超えて時間がかかる repo では、`check:feedback`を速くするか、`.rein.json`に`"commitHook": false`を書きます。

agy では、同じスクリプトが`run_command`の前の`PreToolUse`と後の`PostToolUse`で動きます。session は入力の`conversationId`で見分けます。agy 1.5.26 で確かめた、Claude Code と Codex との違いは次のとおりです。

- `PostToolUseFailure`の hook はありません。agy は失敗したコマンドの後にも`PostToolUse`を起動するので、後ろの層は`PostToolUse`だけで動きます
- `run_command`の前の hook の通知は、エージェントへ伝わりません。`check:feedback`を実行しない理由の通知が当たります
- `run_command`の後の hook の失敗と通知は、コマンドの結果の文の末尾に、空行を挟んで足されます。入力に結果の文字列がない場合は、失敗の文だけを返します。通知だけなら空のオブジェクトを返します
- hook が時間切れになるか異常終了すると、agy はコマンドを通します。agy には`onFailure`の指定がありません。そのため、`check:feedback`が 600 秒で終わらない commit は、前の層でも後ろの層でも止まらず、報告もされません
- `run_command`の後の hook より後に、コマンドの結果を置き換える別の hook が走ると、rein の失敗の文は消えます
- `run_command`のほかの道具が作った commit は検査しません

以前の版の`apply`は、Git のルートの`AGENTS.md`へ`check:feedback`を実行する指示を書きました。今の`apply`と`apply --update`は、その指示の行を見つけると、パスと行番号を表示します。`AGENTS.md`は変えません。要らなければ、その行を消します。

hook を切るには、`.rein.json`に`"commitHook": false`を書きます。repo に commit されるので、チームの全員で揃います。手で置いた hook があれば外します。手動hookからの移行は[エージェントへの指示と引き継ぎ](plugins/setup-rein/skills/setup-rein/SKILL.md#エージェントへの指示と引き継ぎ)に従います。

## 改善を定期実行する

以下の例はエージェントが確認なしで既定ブランチに切り替え、commit、push、draft PR の作成まで行える設定です。全履歴を取得した専用の checkout で、同時に 1 件だけ実行してください。エージェントと `gh` の認証を済ませ、Git と PR への書き込み権限を用意します。作成した PR で CI を起動するには GitHub App などのトークンを使います。

対象の package 直下で、目的とエージェントに合わせて次のうち 1 行を実行します。Bun runner では先頭の `node` を `bun` に替えます。`tests` は mutation を接続してから、対象と除外を Git の pathspec で指定します。`lint` は単独で使えます。

```sh
node scripts/rein/runtime.mjs improve run tests --module 'src/*.ts' --module ':!*.test.ts' -- claude -p --permission-mode bypassPermissions
node scripts/rein/runtime.mjs improve run tests --module 'src/*.ts' --module ':!*.test.ts' -- codex exec --sandbox danger-full-access
node scripts/rein/runtime.mjs improve run lint -- claude -p --permission-mode bypassPermissions
```

## 開発

CIは `proofs/*.lean` のモデルを検証します。`bun run check`は`models/records.qnt`の Quint のモデルを実行し、依存記録の規則が 3 つの不変条件を破らないことを確かめます。どちらのモデルも TypeScript 実装との対応は手作業で確認します。

| 置き場所 | 内容 |
| --- | --- |
| `src/` | CLI と実行部の正本 |
| `models/` | Quint のモデル。依存記録の規則を、`check:affected`の複数回の実行と、その間の編集と commit で試す |
| `tests/` | テスト。直下に`<対象>.test.ts`を置く |
| `scripts/` | 生成（`build.ts`）や lint のスクリプト。`rein/`はこの repo へ`apply`で配置した導入版 |
| `plugins/setup-rein/` | プラグイン。スキルの`scripts/`は生成物 |

正本やプラグインの版を変えたら `bun run build:rein` で同梱版と導入版を再生成し、`bun run check` で検査します。リリース時は同じ PR で `plugins/setup-rein/.claude-plugin/plugin.json` の `version` と[変更履歴](CHANGELOG.md)を更新します。

テストを個別に実行するには `bun test ./tests/<ファイル名>` を使います。

`bun run mutation <モジュール>` の一覧は直接 import したテストで判定します。`childProcess: true` の項目は `bun run mutation <モジュール> --key '<鍵>'` で 1 件ずつ確かめます。各回に全テスト 1 回分の時間がかかります。

Bun のバージョンは`package.json`の`packageManager`、Node.js のバージョンは`.node-version`で固定しています。CI も同じファイルを読みます。`~/.bun`へ書き込めないサンドボックスでは、`bun install --frozen-lockfile --ignore-scripts --cache-dir=<書ける場所>`で依存を導入します。

thkt/dotagents の`5d572fc36408`から移しました。それ以前の履歴は thkt/dotagents にあります。

## ライセンス

[MIT](LICENSE)
