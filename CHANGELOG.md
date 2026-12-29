# Changelog

[更新手順](README.md#更新する) · [リリース日と関連PR](https://github.com/thkt/rein/releases) · [過去の検証条件と詳細](https://github.com/thkt/feedback-loop/blob/b10493236f1932f00203186eccad25c50c53d45f/CHANGELOG.md)

## 未リリース

- Bun の `mutation` を使うプロジェクトで、`bunfig.toml` に `[install]` と `[lint]` を併記できるようになりました。

- 必要な Bun の版を 1.4.5 以上から 1.5.0 以上に上げました。それより古い版では `rein setup` が停止します。更新前に、手元と CI の Bun を上げてください。エージェントや hook が使うシェルでも `bun --version` で確認してください。

- **0.9.0 から更新する場合**は、進行中の作業を終え、[切り替え手順](https://github.com/thkt/rein/blob/a088b0c4313f59cbba106c52557755821ca71188/README.md#旧版からの移行)を確認してください。package scripts と CI は手動で変更します。プラグインも更新し、Codex で hook の再承認を求められたら承認してください。

- Vitest を使う対象プロジェクトでは Vitest 5.1.2 以上が必要になりました。それより古い版では検査を始めずに終了します。更新前に対象の Vitest を上げてください。

- Bun のテストが次の方法で読んだファイルを依存記録に残すようにしました。別のテストが同じファイルを読んでいると、そのファイルだけを変えたときに選択から漏れていました。
  - `fetch` に渡した `file:` URL、`toMatchFileSnapshot` の比較先
  - `?raw` などのクエリを付けた import、実行時に決まるパスでのテキストなどの import

- `rein setup test-targets` で、`bun lint` の対象から外れるテストを確認できるようにしました。`--linter bun` を指定してください。

- テストと lint の改善は `rein improve local tests` と `rein improve local lint` で手元で検証できます。個別の検証記録は `rein improve body tests --session <ID>` で確認できます。

- `apply` が導入する `@mizchi/mutator` を 0.5.13 に更新しました。既に別のバージョンを使っている場合は、`apply` の再実行前に 0.5.13 にそろえてください。

- CLI を共有 checkout または Git のコミットに固定した開発依存から実行できます。手元と CI の設定は[更新手順](README.md#更新する)を確認してください。

### .rein/config.json

設定を `.rein/config.json` に、依存記録を `.rein/records/` に、mutation の実行設定とレポートを `.rein/mutator/` に移しました。`@mizchi/mutator` のプロセス記録は引き続き `.mutator/` に残ります。

更新後の commit hook は旧設定を読みません。`.rein.json` だけがあるパッケージでは、`.rein/config.json` に移行するまで通知なしに検査を省きます。

対象 package に `.rein/` を作り、`.rein.json` または `.feedback-loop.json` を `.rein/config.json` に移してください。旧名の設定で `assurance` がオブジェクトの配列なら、パスの配列に直します。[更新手順](README.md#更新する)に従って `.rein/.gitignore` と scripts を確認してください。依存記録は再生成されます。以前のレポートは元の場所に残ります。

## 0.9.0

### 更新のときに確認する点

- プラグイン名を `setup-rein` から `rein` に変更しました。hook の二重実行を防ぐため、旧プラグインを無効化または削除してから、[更新手順](README.md#更新する)に沿って新しいプラグインを追加してください。Claude Code と Codex でのインストール名は `rein@rein` です。
- Git 2.36 以上が必要です。導入用スキルの名前は `setup-rein` のままです。Claude Code では `/rein:setup-rein`、Codex では `$setup-rein` を使い、導入先ごとに実行部を更新してください。

### 修正

- 作業ツリーのパスの末尾に空白がある場合も正しいディレクトリを参照します。改行を含むパスの worktree からも依存記録を補えるようになりました。
- `apply --update` は、配置先に Git が無視する未追跡ファイルがある場合、上書きせずに停止します。
- macOS で子プロセスの終了処理を検査の失敗と誤判定する問題を修正しました。

## 0.8.0

### 更新のときに確認する点

- プラグインの更新後に、各 repo の[導入済みの実行部を更新](README.md#更新する)してください。導入時の `verify` は、分類に加えて `check:affected` と `check:feedback` の両方で全 quality テストの成功を確認します。独自のスクリプトを挟む場合は、環境変数を引き継いでください。
- Bun のテスト実行ごとに専用の一時領域を用意し、終了時に削除します。テスト間で永続的に使う入力は、この領域の外に置いてください。読み込んだ後で削除する一時ファイルには `os.tmpdir()` を使うと、次回の不要な再実行を避けられます。

### 関連テストと高速化

- Bun の `check:affected --explain` で選択理由と所要時間を確認できます。`--audit` を付けると選択外のテストも実行し、依存記録を更新せずに選択漏れを調べられます。
- Git が無視する入力や、一時領域のリンクを通して読んだ repo 内の入力の変更を検知します。読み込み前に再生成した入力は検査した内容で記録し、実行中に状態が変わった入力の依存記録を破棄します。別の worktree に実行条件の合う記録がある場合は、テストごとに再利用します。
- Bun の `/improve-tests speed` でテストの準備や並列実行を見直せます。`improve measure` で新旧を交互に測り、`mutation --compare` で以前検出した故障の見逃しを確認します。子プロセスの検査には `improve probe` と、導入先で故障を定義する `improve faults` を使えます。

## 0.7.1

- 同じテスト変更で複数の変異を検出したとき、`improve body tests` が再検証した変異を一律に「既存テストで検出済み」とする問題を修正しました。変更後に差分なしで初めて検証した変異は「変更前の検出状況は未確認」と表示します。（[#480](https://github.com/thkt/rein/pull/480)）

## 0.7.0

### 更新のときに確認する点

- 定期実行の CI で `improve-tests: exit` や `improve-lint: exit` を出力の末尾から読んでいる場合は、当時の定期実行手順の `improve run` に切り替えてください。エージェントが `improve finish` で渡した結果を、CLI の終了コードで受け取れます。従来の方法では成功時も CI が失敗します。（[#457](https://github.com/thkt/rein/pull/457)）
- Bun で `.rein.json` の `bunArgs` または `testArgs` に `--timeout` を指定している場合、更新前にその指定を外してください。テストファイルで `setDefaultTimeout` を呼ぶか、テストごとに時間を指定します。従来の指定が残っていると設定の読み込みで止まります。（[#443](https://github.com/thkt/rein/pull/443)）
- プラグインの更新後、各対象 repo で [導入済みの実行部を更新](README.md#更新する)してください。Codex で hook の再承認を求められたら、`/hooks` で承認するまで commit の検査は動きません。旧版の `scripts/rein/improve-tests.md` と `improve-lint.md` は更新後も残りますが、新しい実行部は読みません。（[#453](https://github.com/thkt/rein/pull/453)、[#478](https://github.com/thkt/rein/pull/478)）

### 導入と関連テスト

- 新規導入では全テストを関連選択の候補にします。更新時は既存の `assurance` の指定を維持します。Vitest では `collect` を省略すると `vitest list` で対象を集めます。（[#476](https://github.com/thkt/rein/pull/476)、[#450](https://github.com/thkt/rein/pull/450)）
- Bun で壊し方の記録ファイルだけを変更したときも、依存記録のない候補を実行します。テストに届かない変更に対する `ignoredChanges` の見直し案内を廃止しました。（[#441](https://github.com/thkt/rein/pull/441)）
- Antigravity CLI（agy）からの commit 検査に対応しました。`core.logAllRefUpdates=false` の repo で reflog がない場合の通知を廃止しました。（[#437](https://github.com/thkt/rein/pull/437)、[#453](https://github.com/thkt/rein/pull/453)）

### テストと lint の改善

- 改善 PR が開いていれば、定期実行はエージェントを起動せず正常終了します。検証結果から既存テストでの検出と新たな検出を分け、lint の候補には重複を除いた PR 数を表示します。（[#478](https://github.com/thkt/rein/pull/478)）
- 子プロセスで動く変異を Vitest でも作業ツリーの写しで再検査します。Bun では preload が対象を先に読み込むと全件が未到達になる問題と、preload がテスト用 hook を呼ぶと検査が止まる問題を修正しました。（[#430](https://github.com/thkt/rein/pull/430)、[#445](https://github.com/thkt/rein/pull/445)、[#447](https://github.com/thkt/rein/pull/447)）
- 検査に失敗したときに今回の差分を戻し、ドラフト PR 作成が中断した場合は同じ checkout で同じ本文とコマンドを使って再開できるようにしました。（[bcc47c8](https://github.com/thkt/rein/commit/bcc47c8)、[#475](https://github.com/thkt/rein/pull/475)）

## 0.6.4

- lint の規則の提案の手順 `improve-lint.md` で、以前に足した規則の見直し方を変えました。規則を維持する理由は、規則の元になった指摘と同じ指摘が残ったかで書きます。規則が対象とするファイルを変えた PR の数、そのうち同じ指摘が出た PR の数、抑える指示を足した PR の数を並べ、件数の増減は書きません。（[#416](https://github.com/thkt/rein/pull/416)）
- 同じ手順で、見直しが読む PR の起点を決めました。起点は、規則を足した PR と、その規則の対象を限定したか書き方を直した見直しの PR のうち、最後に merge した PR です。この手順が作っていない PR は、規則のファイルを変えていても起点にしません。（[#416](https://github.com/thkt/rein/pull/416)）
- 同じ手順で、見直しの判断の呼び方を「維持、対象の限定、書き方の修正、撤回、保留」にそろえました。書き方の修正を提案するときも、限定と撤回と同じ手順で draft PR を作ります。（[#417](https://github.com/thkt/rein/pull/417)）
- エージェント向けの文書 `SKILL.md`、`improve-tests.md`、`improve-lint.md` を短くしました。番号付きの手順を 1 文か 2 文にまとめ、`SKILL.md` からは旧名 `test:affected` を移す段落と、`REIN_BASE` と `REIN_FULL` の使い方の段落を外しました。（[#407](https://github.com/thkt/rein/pull/407)、[#415](https://github.com/thkt/rein/pull/415)）
- `mutation` がディレクトリを読めないときのエラーで、パスの末尾に `/` が付くようになりました。（[#410](https://github.com/thkt/rein/pull/410)）

### 更新のときに確認する点

- 導入済みの手順 `scripts/rein/improve-lint.md` と `scripts/rein/improve-tests.md` には `apply --update` で反映します。

## 0.6.3

- `ignoredChanges` に当たる導入版のファイル（`scripts/rein/` の下）を、どのテストにも届かないのに「ignoredChangesの指定を見直してください」と案内しなくなりました。
- `mutation` の一覧で、テストが子プロセスで動かすために mutator が観測できない壊し方に `childProcess: true` を付けます。テストの改善の手順では、エージェントがその壊し方に向けて、モジュールを import して呼ぶテストを足します。導入済みの手順には `apply --update` で反映します。

## 0.6.2

- commit の前の hook が時間切れか異常終了になったときは、commit を止めます。0.6.0 までは時間切れでは commit を止めませんでした。（[#352](https://github.com/thkt/rein/pull/352)）
- commit の前の hook が読めない書き方の commit は、commit の後に reflog から見つけて検査します。（[#357](https://github.com/thkt/rein/pull/357)）
- `apply` は AGENTS.md に `check:feedback` の指示を書かなくなりました。検査は commit の前の hook が行います。以前の版が書いた行があれば、`apply` と `apply --update` がその場所を表示します。`apply` の `--check-command` は廃止しました。（[#358](https://github.com/thkt/rein/pull/358)）
- `REIN_FULL=1` を付けると、`check:affected` が変更によらず全 quality を実行します。（[#362](https://github.com/thkt/rein/pull/362)）
- Bun で落ちたテストは、それを壊した変更が比較元に入った後も、成功するまで毎回選びます。変更をすべて元に戻した場合も、`check:feedback` が落ちたテストだけを再実行します。（[#366](https://github.com/thkt/rein/pull/366)、[#401](https://github.com/thkt/rein/pull/401)）
- submodule の repo の worktree が main checkout の Bun の依存記録を使えるようにしました。（[#361](https://github.com/thkt/rein/pull/361)）
- Vitest 5.1.2 以降で `sinceLastRun` を設定した導入先で、`check:affected` が例外で止まる問題を修正しました。（[#394](https://github.com/thkt/rein/pull/394)）
- Bun のテストが別のディレクトリで子 Bun を起動しても、`mutation` が最後まで動くようにしました。（[#401](https://github.com/thkt/rein/pull/401)）
- `changed --git-root` で、コマンドを Git のルートで実行し、Git のルートからのパスを渡せるようにしました。（[#351](https://github.com/thkt/rein/pull/351)）
- `apply` が、繰り返すレビューの指摘と revert を lint の規則にする draft PR の手順 `scripts/rein/improve-lint.md` を置きます。手順は以前に足した規則の誤検知と残った指摘から、限定か撤回も提案します。呼び出し方は [mutation.md](https://github.com/thkt/rein/blob/v0.6.2/plugins/setup-rein/skills/setup-rein/references/mutation.md#lintの規則の提案の手順の呼び出し) にあります。（[#375](https://github.com/thkt/rein/pull/375)、[#382](https://github.com/thkt/rein/pull/382)、[#387](https://github.com/thkt/rein/pull/387)、[#400](https://github.com/thkt/rein/pull/400)）
- `apply` が入れる `@mizchi/mutator` を 0.5.7 にしました。（[#395](https://github.com/thkt/rein/pull/395)）
- 旧名の `.feedback-loop.json` だけがある repo では、`inspect` が診断に移行の手順への案内を出し、`apply` は何も変えずにその案内を表示して止まります。（[#403](https://github.com/thkt/rein/pull/403)）

### 更新のときに確認する点

- hook の定義が変わったので、Codex では `/hooks` で承認し直します。
- `apply --update` が AGENTS.md の以前の版の行を表示したら、その行を消します。
- `--check-command` を付けて `apply` を呼ぶスクリプトからは、その引数を外します。
- `@mizchi/mutator` 0.5.5 を入れた repo で `apply` を再実行すると、バージョンをそろえるよう案内して止まります。devDependencies を 0.5.7 に上げてから実行します。

## 0.6.0

- 名前を feedback-loop から rein へ変えました。マーケットプレイスは `rein`、プラグインとスキルは `setup-rein`、設定ファイルは `.rein.json`、導入版は `scripts/rein/`、依存記録は `.rein-records/`、環境変数は `REIN_*` です。旧名は読みません。（[#347](https://github.com/thkt/rein/pull/347)）
- `.rein.json` の `assurance` は、テストファイルのパスの配列だけを受け付けます。`path` と `reason` を持つオブジェクトの形は使えません。（[#345](https://github.com/thkt/rein/pull/345)）
- `check:affected` が全 quality を実行した理由を、Bun と Vitest で同じ種類に分けて表示します。未追跡のファイルには扱い方を添えます。（[#317](https://github.com/thkt/rein/pull/317)、[#322](https://github.com/thkt/rein/pull/322)）
- 全 quality の実行で確かめた中身のままの変更は、次の実行から全件を選ぶ理由にしません。（[#320](https://github.com/thkt/rein/pull/320)、[#332](https://github.com/thkt/rein/pull/332)）
- `ignoredChanges` に当たるのに選択に使った変更のパスを表示します。`verified.json` を書けないときは、警告して終了 0 で終えます。（[#324](https://github.com/thkt/rein/pull/324)、[#325](https://github.com/thkt/rein/pull/325)）
- 導入の手順で、どのテストにも届かないファイルを `ignoredChanges` の候補に、テストの実行系が読むファイルを `globalChanges` の候補に挙げます。`testGlobs` に当たるファイルが型検査と lint の対象に入っているかも確かめます。（[#333](https://github.com/thkt/rein/pull/333)、[#335](https://github.com/thkt/rein/pull/335)、[#337](https://github.com/thkt/rein/pull/337)）
- 実行部の更新後、最初の `check:affected` は旧版の依存記録を使わずにテストを再実行します。

### 更新のときに確認する点

旧名の setup-feedback-loop から移るときは、次の順に行います。`apply --update` は旧名の設定を自動では移しません。

1. 旧名を外します。Claude Code では `claude plugin uninstall setup-feedback-loop@feedback-loop` と `claude plugin marketplace remove feedback-loop`、Codex では `codex plugin remove` と `codex plugin marketplace remove` を使います。
2. [README の導入の手順](README.md)で、`rein` のマーケットプレイスと `setup-rein` を入れます。
3. 対象 repo で `.feedback-loop.json` を `.rein.json` へ `git mv` します。
4. `assurance` がオブジェクトの形なら、パスの配列へ書き換えます。
5. `scripts/feedback-loop/` と `.feedback-loop-records/` を消し、ここまでを commit します。
6. `setup-rein` スキルを呼び、`apply --update` を頼みます。`scripts/rein/` に実行部が置かれ、`package.json` の scripts の差分が表示されます。表示された差分を適用します。初回の `apply` は、旧名の scripts と衝突して止まります。
7. `FEEDBACK_LOOP_BASE` を設定している場合は、`REIN_BASE` へ書き換えます。

- 移していない repo では、新しいプラグインの commit の前の hook は何もしません。旧名の導入版の `check:feedback` はそのまま動きます。
- improve-tests の branch の接頭辞が `rein/improve-tests-` になりました。旧い接頭辞の開いた PR は、件数の上限に数えません。
- 実行部の SHA-256 を照合する導入先では、期待値も変更してください。

## 0.5.6

- Bun はテストが読んだ入力の内容で依存記録を照合します。commit、amend、rebase の後も有効な記録を使い、新しい worktree では同じリポジトリの記録を引き継げます。更新直後は記録形式が変わるため、全 quality を一度実行します。（[#307](https://github.com/thkt/feedback-loop/pull/307)、[#310](https://github.com/thkt/feedback-loop/pull/310)）
- Bun が `node:fs`、`node:fs/promises`、`Bun.file` で読んだパスを記録し、入力ファイルだけを変更したときも関連テストを選べるようにしました。Bun 以外の子プロセスや `Bun.Glob` などによる読み込みは、引き続き設定で補ってください。（[#310](https://github.com/thkt/feedback-loop/pull/310)）
- Bun テストが失敗しても、成功したテストと未実行のテストの依存記録を保持します。取り消した場合や終了コードと JUnit の結果が食い違う場合は記録を破棄します。（[#305](https://github.com/thkt/feedback-loop/pull/305)）
- commit hook が失敗し、あるディレクトリの検査出力が1万文字を超えた場合は、先頭2,000文字と末尾8,000文字を表示し、全体を見るコマンドを案内します。Codex では更新後に `/hooks` で再承認してください。（[#303](https://github.com/thkt/feedback-loop/pull/303)）

## 0.5.5

- 導入CLIに必要な Bun を 1.4.5 以上に引き上げました。Bun 1.4.4 を使っている場合は、先に Bun を更新してください。（[#294](https://github.com/thkt/feedback-loop/pull/294)）
- `check:affected` が `bun test` に `--no-orphans` を渡さなくなり、テストが切り離して起動したプロセスの扱いが通常の実行と揃いました。（[#293](https://github.com/thkt/feedback-loop/pull/293)）
- `git commit` の直前に変更のある package の `check:feedback` を実行する hook を同梱しました。検査に失敗すると commit を止めます。600秒で時間切れになった場合は commit を止めません。（[#288](https://github.com/thkt/feedback-loop/pull/288)）
- 旧手順で設置した hook は二重実行を避けるため外し、Codex では同梱版を `/hooks` で承認してください。無効にする場合は `apply --update` の後に `"commitHook": false` を設定します。
- package manager を特定・起動できず hook が検査を飛ばした場合に理由を表示します。ディレクトリ名に含まれる `*`、`?`、`[` を glob と解釈して別の package を検査する問題も修正しました。（[#290](https://github.com/thkt/feedback-loop/pull/290)）

## 0.5.4

- `mutation` と鍵を指定した再検査に `--with-assurance` を追加しました。指定すると assurance も変異の判定に使います。子プロセス内でしか実行されないコードは対象外です。（[#284](https://github.com/thkt/feedback-loop/pull/284)、[#285](https://github.com/thkt/feedback-loop/pull/285)）
- テスト改善手順に、変異後のほうが正しく見える場合は不具合の疑いとして報告し、2回試しても変異を検出できないテストは変更を戻す、という判断基準を追加しました。導入済みの手順には `apply --update` で反映します。（[#283](https://github.com/thkt/feedback-loop/pull/283)、[#285](https://github.com/thkt/feedback-loop/pull/285)）

## 0.5.3

- 後始末や取り消しの際、プロセスグループへのシグナルと確認用の `ps` がともに `EPERM` で拒まれた場合は警告を出して続行します。この場合、子孫プロセスの終了は確認できません。（[#278](https://github.com/thkt/feedback-loop/pull/278)）
- `apply` が新しく作る AGENTS.md に、commit 前にも `check:feedback` を実行する指示を追加しました。既存の節は手動で更新してください。（[#281](https://github.com/thkt/feedback-loop/pull/281)）
- 推奨する hook を `Stop` から `PreToolUse` に変更しました。旧手順を使う場合は hook スクリプトと Claude Code・Codex の hook 設定を差し替え、Codex で再承認してください。（[#281](https://github.com/thkt/feedback-loop/pull/281)、[#282](https://github.com/thkt/feedback-loop/pull/282)）

## 0.5.2

- `@mizchi/mutator` を 0.5.5 に更新しました。既定の変異に `MissingAwait` と `RegexFlag` が加わり、Vitest では型検査と変異の実行が並行します。（[#270](https://github.com/thkt/feedback-loop/pull/270)）
- Vitest が実行中に読んだファイルや環境変数の変更でも、該当する変異を再判定するようになりました。（[#270](https://github.com/thkt/feedback-loop/pull/270)）
- `apply --update` は mutator の依存バージョンを更新しません。導入済みの repo では devDependencies と lockfile を更新してください。更新後の初回は 0.5.3 の判定結果を再利用できません。（[#270](https://github.com/thkt/feedback-loop/pull/270)）

## 0.5.1

- `mutation` を導入した repo で、Claude Code の `/improve-tests <モジュール>` または Codex の `$improve-tests <モジュール>` からテスト改善を始められるようにしました。（[#266](https://github.com/thkt/feedback-loop/issues/266)、[#267](https://github.com/thkt/feedback-loop/pull/267)）
- 改善手順にモジュール単位の制限時間を追加しました。上限に達したモジュールを記録し、次に進みます。導入先の手順は `apply --update` で更新してください。（[#265](https://github.com/thkt/feedback-loop/pull/265)）

## 0.5.0

- Bun と Vitest に `mutation <モジュール>` を追加しました。quality テストが見逃した変異をJSONで取得し、`--key '<鍵>'` で1件ずつ再検査できます。Vitest 用の mutator は Vitest 5 以上と Node.js 24 以上を要求します。（[#194](https://github.com/thkt/feedback-loop/pull/194)、[#206](https://github.com/thkt/feedback-loop/pull/206)、[#256](https://github.com/thkt/feedback-loop/pull/256)、[#263](https://github.com/thkt/feedback-loop/pull/263)）
- 理由を添えて `mutator.accepted.json` に登録した変異を一覧から除外します。このファイルだけを変更しても `check:affected` はテストを実行しません。（[#206](https://github.com/thkt/feedback-loop/pull/206)、[#256](https://github.com/thkt/feedback-loop/pull/256)）
- 改善エージェントがテストを追加し、`mutation --check-changes` で変更範囲を確認して draft PR を作る手順を追加しました。（[#217](https://github.com/thkt/feedback-loop/pull/217)、[#241](https://github.com/thkt/feedback-loop/pull/241)、[#246](https://github.com/thkt/feedback-loop/pull/246)）
- 新規導入時は `apply` が mutator を固定バージョンで追加します。既存環境では `apply --update` で手順を更新し、接続する場合は現在の `check:feedback` を `--feedback-command` に渡して `apply` を再実行してください。接続しない場合は実行部を更新してから `"mutation": false` を設定します。（[#216](https://github.com/thkt/feedback-loop/pull/216)、[#217](https://github.com/thkt/feedback-loop/pull/217)、[#256](https://github.com/thkt/feedback-loop/pull/256)）
- Bun の `mutation` は空白やスクリプトパスを含む `bunArgs` と、`[install]` 以外を含む package の bunfig.toml に対応しません。環境変数を設定するスクリプトは `check:affected` と `mutation` の呼び出しを包む形に移してください。（[#256](https://github.com/thkt/feedback-loop/pull/256)）
- SIGHUP でも検査を取り消すようにしました。出力先のパイプが閉じたり、孫プロセスがパイプを開いたままになったりしても後始末を終えられるようにしました。（[#244](https://github.com/thkt/feedback-loop/pull/244)、[#198](https://github.com/thkt/feedback-loop/pull/198)、[#222](https://github.com/thkt/feedback-loop/pull/222)）
- macOS で取り消し時にシグナル送信が拒まれた場合、`ps` で対象プロセスを確認するようにしました。（[#219](https://github.com/thkt/feedback-loop/pull/219)）
- `compare-tests` は JUnit レポートがない場合に原因を表示します。pnpm workspace のルートでの `install` にも対応しました。（[#246](https://github.com/thkt/feedback-loop/pull/246)、[#216](https://github.com/thkt/feedback-loop/pull/216)）

## 0.4.6

- Bun の既定のテスト収集で、名前が `.` で始まるテストファイルを拾うようにしました。（[#184](https://github.com/thkt/feedback-loop/pull/184)）
- Claude Code の `Stop` hook の例を修正しました。旧手順で作成したスクリプトは手動で差し替え、Codex では再承認してください。（[#182](https://github.com/thkt/feedback-loop/pull/182)）

## 0.4.5

- 設定の文字列配列が不正な場合、`collect` や `dependencies.inputs` など、直すべき項目が診断で分かるようにしました。（[#179](https://github.com/thkt/feedback-loop/pull/179)）
- macOS でエージェントが手順書をリポジトリの指示と取り違えないよう、`references/agents.md` を `references/agent-instructions.md` に改名しました。（[#178](https://github.com/thkt/feedback-loop/pull/178)）

## 0.4.4

- `FEEDBACK_LOOP_BASE` で `check:affected` と `changed` に同じ比較元を指定できるようにしました。`--base` が最優先で、環境変数、設定の `base`、既定値の順に使います。環境変数はコマンドごとに指定してください。空の値はエラーになります。（[#172](https://github.com/thkt/feedback-loop/pull/172)）
- `changed` の対象が0件でも比較元を表示します。指定した `FEEDBACK_LOOP_BASE` は子コマンドへ引き継ぎません。（[#172](https://github.com/thkt/feedback-loop/pull/172)）

## 0.4.3

- `changed` に `--base <参照>` を追加しました。比較元の指定は子コマンドとの区切り `--` より前に置いてください。（[#163](https://github.com/thkt/feedback-loop/pull/163)、[#164](https://github.com/thkt/feedback-loop/issues/164)）
- `check:classification` の通常出力を件数に変更しました。パスの一覧をJSONで読むCIやスクリプトでは `--json` を付けてください。npm では `npm run check:classification -- --json` で渡せます。（[#169](https://github.com/thkt/feedback-loop/pull/169)）
- 生成物にバージョンを記録し、古いプラグインの `apply --update` が新しい生成物を上書きするのを防ぎます。この保護は 0.4.3 以降のプラグインで有効です。（[#165](https://github.com/thkt/feedback-loop/pull/165)）
- 失敗・取り消しの診断が二重に出る問題を修正し、再実行の案内に実際の script 名と引数を反映しました。（[#163](https://github.com/thkt/feedback-loop/pull/163)、[#168](https://github.com/thkt/feedback-loop/pull/168)、[#169](https://github.com/thkt/feedback-loop/pull/169)）
- 通常の収集に含まれていて `testGlobs` に一致しないファイルがある場合に、修正方法を表示します。（[#170](https://github.com/thkt/feedback-loop/pull/170)）

## 0.4.2

- workspace ルートにだけ lockfile があるサブパッケージにも導入できるようにしました。`inspect` は判定に使った祖先の lockfile を `packageManagerFrom` に返します。その lockfile を変更すると全 quality を実行します。（[#148](https://github.com/thkt/feedback-loop/pull/148)）
- `check:affected --base <参照>` で実行ごとに比較元を上書きできます。無効な参照はテストの収集前に検出します。（[#149](https://github.com/thkt/feedback-loop/pull/149)）
- `changed` を追加し、変更したファイルだけを lint や formatter に渡せるようにしました。（[#152](https://github.com/thkt/feedback-loop/pull/152)）
- `collect` の標準出力を読めない場合に、原因と出力の先頭・末尾を表示します。（[#150](https://github.com/thkt/feedback-loop/pull/150)）
- Bun の記録器を読み込めない場合や依存記録の保存に失敗した場合に、一時ディレクトリが残る問題を修正しました。（[#155](https://github.com/thkt/feedback-loop/pull/155)）

## 0.4.1

- Vitest の `experimental.recordDependencies` または `sinceLastRun` を使う場合に、古い依存記録が原因で関連する quality を見逃す問題を修正しました。import のつながりと依存記録の両方を調べます。（[#140](https://github.com/thkt/feedback-loop/pull/140)）
- 依存記録のない quality は変更によらず選び、どのテストにも届かない変更では全 quality を実行します。（[#140](https://github.com/thkt/feedback-loop/pull/140)）

## 0.4.0

- Vitest で assurance だけが import するファイルを変更したとき、ほかに quality を選ぶ理由がなければテストを実行せず、全体 check とCIで確かめるよう案内します。（[#135](https://github.com/thkt/feedback-loop/pull/135)）
- quality が同じファイルを import 以外の方法で読む場合は、テストの実行漏れを防ぐため `dependencies` に対応を指定してください。
- 導入済みの repo の更新手順と、この変更履歴を追加しました。（[#137](https://github.com/thkt/feedback-loop/pull/137)）

## 0.3.0

- `test:affected` を `check:affected` に改名し、`test:*` の一括実行に含まれないようにしました。既存の名前でも実行できます。`check:*` を一括実行する場合は `check:affected` と `check:feedback` を除いてください。（[#131](https://github.com/thkt/feedback-loop/pull/131)）
- assurance のテストファイルだけを変更した場合は関連テストを実行せず、全体 check とCIで確認するよう案内します。（[#121](https://github.com/thkt/feedback-loop/pull/121)）
- `check:classification` の収集差分に、片側だけにあるパスと正しい再実行コマンドを表示するようにしました。（[#118](https://github.com/thkt/feedback-loop/pull/118)、[#126](https://github.com/thkt/feedback-loop/pull/126)、[#131](https://github.com/thkt/feedback-loop/pull/131)）
- Bun でテストが別のテストファイルを import すると関連検査が失敗する問題を修正しました。独自の命名規則を使うテストの依存も記録します。（[#127](https://github.com/thkt/feedback-loop/pull/127)）
- Vitest で設定の `exclude` が外れる問題と、パスに glob の記号を含む repo で assurance の除外に失敗する問題を修正しました。（[#128](https://github.com/thkt/feedback-loop/pull/128)、[#130](https://github.com/thkt/feedback-loop/pull/130)）

## 0.2.1

- Vitest の絞り込み実行だけ `NODE_ENV=development` になる問題を修正し、全 quality の実行と同じ環境でテストするようにしました。未設定時は `test` になります。（[#109](https://github.com/thkt/feedback-loop/pull/109)）

## 0.2.0

- `inspect`、`install`、`apply`、`test:affected` が package manager や比較元を判定できない場合に、候補の競合や指定の不足など、原因ごとに診断を表示します。（[#105](https://github.com/thkt/feedback-loop/pull/105)）
- 全 quality を実行する理由に変更パスを先に表示し、依存記録に関する同じ理由を一度だけ表示するようにしました。（[#106](https://github.com/thkt/feedback-loop/pull/106)）

## 0.1.1

- Bun 1.4.4 以上、pnpm、Git ルートより下の package への導入に対応しました。（[#71](https://github.com/thkt/feedback-loop/pull/71)、[#77](https://github.com/thkt/feedback-loop/pull/77)、[#79](https://github.com/thkt/feedback-loop/pull/79)）
- `ignoredChanges` を追加し、テストが読まないファイルを glob で指定できるようにしました。依存記録の形式変更により、更新後の初回は全 quality を実行します。（[#86](https://github.com/thkt/feedback-loop/pull/86)、[#67](https://github.com/thkt/feedback-loop/pull/67)、[#77](https://github.com/thkt/feedback-loop/pull/77)）
- `inspect` が Git ルートの設定とCIを調べるようになり、Oxlint と Oxfmt の設定も検出します。（[#63](https://github.com/thkt/feedback-loop/pull/63)、[#79](https://github.com/thkt/feedback-loop/pull/79)）
- Bun の `describe` を使うテストが失敗する問題と、Vitest が package の外にある共有コードの変更を見逃す問題を修正しました。（[#81](https://github.com/thkt/feedback-loop/pull/81)、[#84](https://github.com/thkt/feedback-loop/pull/84)）
- 環境変数を読み込むラッパーを使う repo での再実行コマンドと、テスト探索先が存在しない場合の診断を修正しました。（[#85](https://github.com/thkt/feedback-loop/pull/85)、[#69](https://github.com/thkt/feedback-loop/pull/69)）

## 0.1.0

- プラグインのバージョン管理を開始しました。0.1.0 のタグと GitHub Release はありません。
