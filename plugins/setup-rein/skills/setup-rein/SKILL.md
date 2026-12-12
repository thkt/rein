---
name: setup-rein
description: JavaScript／TypeScriptのrepoへ静的検査と関連qualityテストの反復コマンド（check:feedback・check:affected・check:classification）を導入・設定する。通常の修正や、テスト分類だけの依頼には使わない。
---

# 検査と修正の反復を導入する

対象packageの通常の検査とCIを保ち、変更のたびに静的検査と関連するqualityテストを実行できるようにする。

## 導入先を調べる

複数packageに導入する場合は、調査・設定・動作確認を対象packageごとに行う。対象repoの指示と作業中の差分を読み、次を実行する。`--repo` は対象packageの絶対パス。変数が展開されない環境では、このスキルの絶対パスを使う。以降のCLI操作も同じ `setup.mjs` で実行する。引数は `--help` で確認できる。

```sh
bun ${CLAUDE_SKILL_DIR}/scripts/setup.mjs inspect --repo /absolute/project
```

`inspect` の結果を通常check・CIと照らし、既存のテスト収集、型検査、lint、準備処理の範囲を確認する。祖先のlockfileを使う場合はworkspaceへの所属を確かめる。取り込み先が不明なら利用者に確認し、既定と異なる場合は `base` に指定する。[ツール選定](references/tools.md)に従い、不足分だけ固定バージョンで `install` する。

## 分類と設定

通常checkと同じrunner・収集範囲・引数で`.rein.json`を作る。[分類基準](references/runners.md#全テストの分類)に従い、assuranceは独立評価を受ける。

- 独自収集だけ`collect`を指定する。Bunでは`compare-tests`に通常の`bun test`引数を渡し、余分なファイルは設定を直す。JUnitにないファイルは本文で取りこぼしを確かめる。
- codegenなど準備は`prepare`、静的検査は`check:feedback`へ置く。`allowSkipped`は既存方針に合わせる。テスト改善が不要なら`mutation: false`。Vitestで接続する場合はVitest 5系とNode.js 24以上を確かめる。
- Bunのタイムアウトは各テストかファイル本体の`setDefaultTimeout`で指定する。scriptやpreloadには置かない。`bunfig.toml`の診断でpreloadを移す場合、直接`bun test`を呼ぶ各scriptにも同じ`--preload`を足す。script外の直接実行では読まれなくなる点を伝える。

## ファイルの配置と接続

1. テストに環境変数が必要なら、`apply`の前に`check:affected`と`check:classification`、導入する場合は`mutation`も環境を読み込むコマンドで包む。例は`dotenv -e .env.sample -- node scripts/rein/runtime.mjs affected`。Bunのテストには同じ呼び出しで`bun`を使う。`bunArgs`で環境を設定するスクリプトもこの位置へ移す。
2. `apply --repo /absolute/project --feedback-command 'bun run lint:feedback && bun run check:affected'`の例を対象のpackage managerと採用した検査に合わせて実行する。
3. 衝突したら差分を示し、既存設定をどう扱うか利用者に確認する。成功後は配置内容とpackage scripts、依存とlockfileの差分を確認する。
4. 全体checkとCIには分類検査と全テストを接続し、既存のcoverage・build・静的検査を保つ。`check:*`を一括で呼ぶ箇所は`check:affected`と`check:feedback`を除く明示的な一覧に直す。

### 導入済みのファイルを更新する

手で変更した生成物を確認し、Gitで戻せない未追跡の内容を先に保存する。`apply --update --repo /absolute/project`を実行し、表示されたpackage scriptsの差分を確認する。新たにmutationを接続する場合は現在の`check:feedback`を`--feedback-command`に渡して`apply`を実行する。

タイムアウトの診断で止まれば、scriptやpreloadを含め指定をテストファイルへ移し、再実行する。

## 導入したブランチで動作を確かめる

1. `verify --repo /absolute/project`を実行し、[未観測の入力](references/runners.md#関連選択を補う)を調べる。独自のlintも読み、通常のtsconfig・linter・対象パスで`test-targets`を実行する。検査対象を広げるかは利用者に確認する。mutationを接続したらqualityが読むソースで一覧のJSONも確かめる。
2. 設定を直したら再度`verify`を通す。qualityが読む`globalChanges`以外のソース1つにテストが通る変更を入れ、`check:affected`が関連qualityだけを選ぶか確かめる。Bunで記録がなければ成功後に同じ差分で再実行する。比較元は動かさず、確認用の変更を戻す。
3. 普段使う環境で、設定を変えずに既知の違反を入れる。`check:feedback`の診断と非ゼロ終了を確認し、違反を直して全段通す。Codexの通常のサンドボックスなどで実行できない段は未完了と報告する。

## エージェントへの指示と引き継ぎ

- `apply`がGitルートのAGENTS.mdにある以前の版の指示の行を表示したら、その行を利用者に示し、消すかを確かめる。
- Codexでは導入時とhook変更時に`/hooks`で利用者に承認を頼む。承認までcommitは検査されない。旧手順で追加した`scripts/feedback-hook.sh`とClaude・Codexのhook設定の該当項目を外し、二重実行を避ける。hookを切る場合は導入版を更新してから`"commitHook": false`を設定する。
- 関連選択の確認で変えたソースと、選ばれたテストを報告する。調べた入力の扱い（ignoredChanges・globalChanges・dependencies・残したもの）と、型検査やlintの対象外・確認できなかった項目を「パス・種類・理由」の表にまとめる。
- `mutation`の値によらず、[CIやスケジュールからの起動](references/mutation.md)を案内する。
