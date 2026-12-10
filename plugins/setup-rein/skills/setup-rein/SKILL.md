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

対象packageに`.rein.json`を置く。通常checkと同じrunner・収集範囲・引数を使う。次はBunの設定例である。

```json
{
  "runner": "bun",
  "testGlobs": ["test/**/*.test.ts"],
  "assurance": ["test/recovery.test.ts"],
  "dependencies": [{"inputs": ["fixtures/order.json"], "tests": ["test/order.test.ts"]}]
}
```

- [分類基準](references/runners.md#全テストの分類)に従い、全ファイルの分類とassuranceの独立評価を行う。
- 通常checkが独自の方法でテストを集める場合だけ `collect` を設定する。Bunでは `compare-tests` に通常checkの `bun test` 引数を渡す。余分なファイルがあれば設定を直し、JUnitに現れないファイルは本文を読んでテストの取りこぼしがないか確かめる。
- codegenなどテストの準備は`prepare`へ、それ以外の静的検査は`check:feedback`へ置く。`allowSkipped`は既存のskip・todo方針に合わせる。改善手順を導入しない場合は`mutation`を`false`にする。Vitestで使う場合はmutatorの依存条件（Vitest 5系・Node.js 24以上）を確認する。
- Bunでは、テストのタイムアウトをテストのファイルの中に置く。ファイルの本体で`setDefaultTimeout`を呼ぶか、テストごとにタイムアウトを指定する。`bunArgs`、`testArgs`、`package.json`のscript、preloadにはタイムアウトを置かない。`--timeout`は渡した実行にしか届かず、preloadの`setDefaultTimeout`は1つのprocessの最初のファイルにしか及ばないため、直接の`bun test`と`check:affected`が同じテストに違うタイムアウトを与える。`bunArgs`か`testArgs`に`--timeout`があると、`apply`は設定の読み込みで止まる。
- Bunで`mutation`を使う場合は、計測で遅くなる分を見込んだ値をテストのファイルに書く。`mutation`は、ファイルの中に書いたタイムアウトを伸ばさない。伸ばすのは、タイムアウトを書いていないテストの既定の5秒だけである。
- Bunで`mutation`を使う場合は、接続する前に対象packageの`bunfig.toml`を確認する。`[install]`のほかの設定を持つと、`mutation`は壊し方を実行せずに止まる。`mutation`の壊し方ごとの実行は、導入先の`bunfig.toml`を引き継がない。壊す前の並列の実行は、実行したディレクトリの`bunfig.toml`のpreloadも読む。導入先のpreloadが壊す対象のモジュールを読み込むと、計測より先に読み込まれ、壊し方がすべて`uncovered`になる。
- テストがpreloadの準備に頼る場合は、preloadを`bunfig.toml`の`[test]`から`.rein.json`の`bunArgs`へ、`--preload=./<根からの相対パス>`の1要素で移す。`check:affected`と`mutation`の両方がそれを読む。`-r`、`--require=`、`--import=`では書かない。移した後は、`package.json`のscriptのうち`bun test`を直接呼ぶものに、同じ`--preload`を足す。scriptを通さない`bun test <ファイル>`は、preloadを読まなくなる。`[test]`に`preload`のほかの設定が残ると、`mutation`は壊し方を実行せずに止まる。preloadを移せない場合は、`mutation`を`false`にする。

## ファイルの配置と接続

1. テストに環境変数が必要なら、`apply`の前に`check:affected`と`check:classification`、導入する場合は`mutation`も環境を読み込むコマンドで包む。例は`dotenv -e .env.sample -- node scripts/rein/runtime.mjs affected`。Bunのテストには同じ呼び出しで`bun`を使う。`bunArgs`で環境を設定するスクリプトもこの位置へ移す。
2. `apply --repo /absolute/project --feedback-command 'bun run lint:feedback && bun run check:affected'`の例を対象のpackage managerと採用した検査に合わせて実行する。
3. 衝突したら差分を示し、既存設定をどう扱うか利用者に確認する。成功後は配置内容とpackage scripts、依存とlockfileの差分を確認する。
4. 全体checkとCIには分類検査と全テストを接続し、既存のcoverage・build・静的検査を保つ。`check:*`を一括で呼ぶ箇所は`check:affected`と`check:feedback`を除く明示的な一覧に直す。

### 導入済みのファイルを更新する

手で変更した生成物を確認し、Gitで戻せない未追跡の内容を先に保存する。`apply --update --repo /absolute/project`を実行し、表示されたpackage scriptsの差分を確認する。新たにmutationを接続する場合は現在の`check:feedback`を`--feedback-command`に渡して`apply`を実行する。

`apply --update`がBunのテストのタイムアウトの文で止まったときは、生成物は書き換わっていない。`bunArgs`と`testArgs`の`--timeout`、scriptの`--timeout`、タイムアウトだけを決めるpreloadとその`--preload`を消し、値をテストのファイルの中へ移してから、`apply --update`をもう一度実行する。

プラグインの更新で同梱のhookが変わると、Codexはそのhookの承認を求める。求められたら`/hooks`で承認し直すよう利用者に伝える。承認し直すまでhookは動かず、commitは検査されない。

## 導入したブランチで動作を確かめる

1. `check:affected`を実行し、全qualityが成功し、assuranceを実行していないことを確かめる。Bunでは設定した`bunWorkers`で実行する。
2. [関連選択を補う手順](references/runners.md#関連選択を補う)に従い、候補を読んで設定を直す。`test-targets` に通常checkのtsconfig、linter、対象パスを渡す。独自のlintスクリプトや専用設定は中身も照合する。型検査・lintの対象を広げるかは利用者に確認する。
3. 設定変更後の全qualityを成功させる。次にqualityが読み込み、`globalChanges`に当たらないソースを1つだけ、テストが通る範囲で変更する。`check:affected`で関連するqualityだけが選ばれることを確認する。Bunで記録がなく全件になった場合は、成功後に同じブランチ・同じ差分で再実行する。比較元の参照は動かさず、確認用の変更を元に戻す。
4. 導入先で普段使う環境で、採用した検査に小さな既知の違反を入れる。エージェントが診断を読んで直し、`check:feedback`を全段通せることを確認する。Codexでは普段使うサンドボックスで行い、外部接続などで止まった段は未完了として報告する。

## エージェントへの指示と引き継ぎ

- `apply`がGitルートのAGENTS.mdにある以前の版の指示の行を表示したら、その行を利用者に示し、消すかを確かめる。
- Codexでは`/hooks`で同梱のcommit hookを承認する。旧手順で追加した`scripts/feedback-hook.sh`とClaude・Codexのhook設定の該当項目を外し、二重実行を避ける。hookを切る場合は導入版を更新してから`"commitHook": false`を設定する。
- 関連選択の確認で変えたソースと、選ばれたテストを報告する。調べた入力の扱い（ignoredChanges・globalChanges・dependencies・残したもの）と、型検査やlintの対象外・確認できなかった項目を「パス・種類・理由」の表にまとめる。
- `mutation`の値によらず、[CIやスケジュールからの起動](references/mutation.md)を案内する。`apply`は、`mutation`が`false`でもlintの規則の提案の手順を置く。
