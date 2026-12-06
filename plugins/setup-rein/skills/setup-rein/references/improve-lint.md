# lintの規則の提案の手順

この手順に従うエージェントは既定のブランチへmergeしたPRのレビューの指摘とrevertを数える。2件以上のPRで繰り返された指摘を見つけたら、それをlintの規則にするdraft PRを作る。PRをmergeするかは利用者が決める。

呼び出す側は既定のブランチの最新のcommitを、履歴を省かずにcheckoutする。コマンドは`package.json`のあるディレクトリで実行する。

## 終わり方

手順は最後の行に`improve-lint: exit 0`か`improve-lint: exit 1`を書いて終わる。呼び出す側はこの行の数字を終了コードにする。この手順で「終了0で終わる」「非ゼロで終わる」と書いた箇所は、それぞれこの行の`0`と`1`を指す。

最後の行の前には閾値に届かなかった指摘の候補を書く。各候補には指摘の中身と、指摘が出たPRの番号を書く。候補が無ければ「候補: なし」と書く。

## コマンドの呼び方

package managerは、`package.json`の`packageManager`か、lockfile（`package-lock.json`、`pnpm-lock.yaml`、`bun.lock`）で決める。`package.json`のディレクトリに`packageManager`とlockfileのどちらも無ければ、Gitのルートまでの祖先のうち、lockfileのある一番近いディレクトリの`packageManager`とlockfileで決める。`apply`と同じ規則である。

| package manager | `check:feedback`の起動 | ast-grepの起動 | ast-grepを入れるコマンド |
| --- | --- | --- | --- |
| npm | `npm run check:feedback` | `npx ast-grep <引数>` | `npm install --save-dev --save-exact @ast-grep/cli` |
| pnpm | `pnpm check:feedback` | `pnpm exec ast-grep <引数>` | `pnpm add --save-dev --save-exact @ast-grep/cli` |
| Bun | `bun run check:feedback` | `bun x ast-grep <引数>` | `bun add --dev --exact @ast-grep/cli` |

`@ast-grep/cli`は、`sg`と`ast-grep`の2つのコマンドを入れる。`sg`を呼ぶと非推奨の警告が出るため、`ast-grep`を呼ぶ。

## 始める前の確認

1. `git status --porcelain`を実行し、出力が空であることを確かめる。
2. `gh auth status`を実行し、成功することを確かめる。
3. `package.json`の`scripts`に`check:feedback`があることを確かめる。

1から3のうち1つでも満たさなければ、何も変えずに非ゼロで終わる。

次に、開いている改善のPRを探す。改善のPRは、branchの名前が`rein/improve-tests-`か`rein/improve-lint-`で始まるPRである。

```sh
gh pr list --state open --limit 1000 --json headRefName --jq '[.[] | select(.headRefName | startswith("rein/improve-tests-") or startswith("rein/improve-lint-"))] | length'
```

結果が1以上なら、何も変えずに終了0で終わる。改善のPRを同時に1件だけ開くためである。

最後に、`git rev-parse HEAD`で、checkoutしたcommitを控える。PRを作る前の確認で、このcommitからの差分を並べる。

## 採用した規則の見直し

指摘を集める前に、この手順が過去に足し、利用者がmergeした規則を見直す。規則ごとに、維持、対象の限定、撤回、保留のどれにするかを決める。限定か撤回を提案するときは、draft PRを作る。PRをmergeするかは利用者が決める。

### 見直す規則

見直す規則は、branchの名前が`rein/improve-lint-`で始まり、既定のブランチへmergeしたPRが足した規則である。既定のブランチの名前は「指摘を集める」の節のコマンドで読む。次のコマンドは、そのPRの番号とmergeした日時を並べる。

```sh
gh pr list --state merged --base '<既定のブランチ>' --limit 1000 --json number,headRefName,mergedAt --jq '[.[] | select(.headRefName | startswith("rein/improve-lint-"))] | sort_by(.mergedAt)'
```

各PRが足した規則は、`gh pr diff <番号>`の差分と、PRの本文の「足した規則」の節から読む。今の既定のブランチの設定に無い規則は、撤回済みとして見直さない。見直す規則が無ければ、「指摘を集める」へ進む。

### 読むPR

規則ごとに、規則を足したPRをmergeした後に既定のブランチへmergeしたPRのうち、規則が対象とするファイルを変えたPRを読む。規則が対象とするファイルは、linterの設定の対象と除外のパターンか、ast-grepの規則の`files`と`ignores`から決める。各PRが変えたファイルは`gh pr view <番号> --json files`で読む。

各PRで、次の3つを読む。

| 読むもの | 読み方 |
| --- | --- |
| 規則を足す元になった指摘と同じ指摘が、レビューのコメントに残った例 | 「指摘を集める」の節の表のコマンドで、レビューとコメントを読む。同じ指摘かは「指摘を数える」の節の決め方で決める |
| 規則を抑える指示（`oxlint-disable`、`eslint-disable`、`ast-grep-ignore`など）を足した差分と、その理由 | `gh pr diff <番号>`の足した行から、規則の名前を持つ抑える指示を探す。理由は、指示の行の説明、PRの本文、コメントから読む |
| 規則の診断に従って直した差分 | `gh pr diff <番号>`の差分のうち、規則が報告する書き方を、報告しない書き方へ変えた箇所を読む |

### 判断

規則ごとに、次の表の上の行から順に当てはめ、最初に当たった行の判断にする。

| 条件 | 判断 |
| --- | --- |
| 規則が対象とするファイルを変えたPRが1件も無い | 保留。同じ指摘が0件でも、効果は分からないためである |
| 診断の結果から、規則の目的が導入先で無くなったと読める | 保留。目的が今も成り立つかは利用者が決める。確かめたい点を出力に書き、利用者に尋ねる |
| 抑える指示の理由が、規則の当たるべきでないコードを示す | 対象の限定を提案する |
| 同じ指摘が残り、規則がその指摘を報告していない | 規則の書き方を直すか撤回するかを提案する |
| 抑える指示が無く、同じ指摘も残っていない | 維持。PRを作らない |
| 上のどれにも当たらない | 保留。当たらなかった点を出力に書く |

維持の理由は、次の2つの問いに分けて書く。警告の件数は効果の指標にしない。誤検知が増えても件数は伸びるためである。

1. 規則は違反の例に診断を出し、許容の例を通すか。
2. 規則が対象とするファイルを変えたPRで、同じ指摘と抑える指示が減ったか。

### 限定か撤回を提案する

1. 限定では、linterの設定の対象か除外のパターン、またはast-grepの規則の`files`か`ignores`を変える。撤回では、規則と、その規則のテストのファイルを消す。書き方を直すときは、規則の書き方を変える。
2. 変える前と後で、違反の例、許容の例、既存のコードの3つについて、規則の診断の件数を数える。違反の例と許容の例は、規則のテストのファイルの例か、「既存のlinterで表す」の節と同じ一時のファイルに書いた例を使う。
3. `check:feedback`を実行する。失敗したら、見直しで変えた設定だけを直して再実行する。通せなければ、PRを作らずに非ゼロで終わる。
4. 「PRを作る前の確認」の2から6と、「PRを作る」の1と2に従って、draft PRを作る。限定か撤回を提案する規則が2件以上あれば、1件のPRにまとめる。

見直しのPRの本文には、次の節を置く。該当がない節には「なし」と書く。

| 節 | 書くこと |
| --- | --- |
| 見直した規則 | 規則の名前と、規則を足したPRの番号 |
| 判断と理由 | 規則ごとの判断（維持、対象の限定、撤回、保留）と理由。読んだPRの番号、同じ指摘、抑える指示とその理由 |
| 変える前と後の診断の件数 | 限定か撤回を提案する規則ごとに、違反の例、許容の例、既存のコードの診断の件数を、変える前と後で並べる |
| 利用者に尋ねたいこと | 保留にした規則で、確かめたい点 |

見直しのPRを作ったら、指摘を集めずに終了0で終わる。改善のPRを同時に1件だけ開くためである。最後の行の前の候補には「候補: 見直しのPRを作ったため数えていない」と書く。PRを作らなければ、「指摘を集める」へ進む。

### 出力

規則ごとに、規則の名前、判断、理由を、手順の最後の行の前に書く。保留では、確かめたい点も書く。導入先のrepoのファイルには、判断と理由を記録しない。次の実行は、PRの履歴から規則をもう一度見直す。

## 指摘を集める

既定のブランチの名前は次のコマンドで読む。

```sh
gh repo view --json defaultBranchRef --jq .defaultBranchRef.name
```

読むPRは既定のブランチへmergeしたPRのうち、mergeした日時の新しい順の100件である。次のコマンドは作った日時の新しい順の1000件から、mergeした日時の新しい順に100件を選ぶ。`<既定のブランチ>`には上のコマンドの結果を書く。

```sh
gh pr list --state merged --base '<既定のブランチ>' --limit 1000 --json number,mergedAt --jq 'sort_by(.mergedAt) | reverse | .[:100]'
```

各PRについて、レビューと2種類のコメントを読む。

| 読むもの | コマンド |
| --- | --- |
| PRのレビュー（`reviews`）と、PRの会話のコメント | `gh pr view <番号> --json reviews,comments` |
| 行へのレビューのコメント | `gh api --paginate 'repos/{owner}/{repo}/pulls/<番号>/comments'` |

revertは既定のブランチの`Revert "`で始まるcommitを読む。範囲は選んだ100件のうち一番古い`mergedAt`より後のcommitである。

```sh
git log --since='<一番古いmergedAt>' --format='%H %s' --grep='^Revert "' HEAD
```

revertは戻したcommitを持ち込んだPRへの指摘として数える。戻したcommitはrevertの本文の`This reverts commit <commit>.`から読む。そのcommitを持ち込んだPRは`gh pr list --state merged --search '<commit>' --json number`で探す。指摘の中身は戻した差分を読んで決める。

## 指摘を数える

各コメントが差分への指摘かは、エージェントが読んで決める。差分の書き方を直すよう求めるコメントを、指摘に数える。指摘を書いた主体は問わない。人が書いたコメントも、エージェントがPRの会話に書いたレビューの指摘の一覧も数える。指摘の一覧は項目ごとに1つの指摘として読む。承認、質問への答え、CIやbotが書いた実行の結果（テストの出力、checkの結果）は、指摘に数えない。

指摘は差分を読めば違反を判別できるものに限る。たとえば、「Buttonの余白を利用側で変えない」は、差分のclassの指定から判別できる。「名前が分かりにくい」は、差分からは判別できない。判別できない指摘は候補にも数えない。

同じ書き方を直すよう求める指摘を、同じ指摘とする。同じPRの中の同じ指摘は何件あっても1件のPRと数える。

同じ指摘が2件以上のPRに出たら、その指摘を規則にする。1件のPRにだけ出た指摘は、閾値に届かない候補として、最後の出力に書く。導入先のrepoのファイルには候補を記録しない。次の実行はPRの履歴から数え直す。

規則にする指摘が無ければ、PRを作らずに終了0で終わる。

## 規則を作る

規則にする指摘を、1つずつ次の順で表す。

1. `check:feedback`が走らせる既存のlinterの規則と、入っているプラグインの設定で表す。
2. 1で表せなければ、ast-grepの規則にする。
3. 2でも表せなければ、規則を作らない。その指摘と、表せなかった理由を報告する。

新しい依存は`@ast-grep/cli`のほかに足さない。製品のコードは変えない。既存のコードが規則に違反していても、直さない。

### 既存のlinterで表す

1. `check:feedback`が走らせるlinterの設定ファイルに、規則を足す。
2. 違反の例と許容の例を、一時のファイルに書く。一時のファイルは、linterが読むディレクトリに置く。
3. `check:feedback`のlintのコマンドを実行し、違反の例だけを報告し、許容の例を報告しないことを確かめる。
4. 一時のファイルを消す。

### ast-grepの規則にする

初めてast-grepの規則を足すときは、次の手順で入れる。

1. ast-grepを入れるコマンドで、`@ast-grep/cli`を`devDependencies`へ入れる。
2. `sgconfig.yml`を作り、規則のディレクトリ（`ruleDirs`）と規則のテストのディレクトリ（`testConfigs`）を書く。
3. `package.json`の`scripts`の`check:feedback`の先頭に、`ast-grep scan && `を足す。

規則を足す手順は次のとおりである。

1. 規則のファイルを、`sgconfig.yml`の規則のディレクトリに足す。
2. 違反の例（`invalid`）と許容の例（`valid`）を、規則のテストのファイルに書く。
3. ast-grepの起動で`ast-grep test --skip-snapshot-tests`を実行し、成功することを確かめる。

### 規則の強さ

既存のコードで規則が当たる件数を数える。既存のlinterでは、規則を足した後のlintのコマンドの診断から数える。ast-grepでは、`ast-grep scan`の診断から数える。

| 当たる件数 | 規則の強さ |
| --- | --- |
| 1件以上 | 警告。既存のlinterの`warn`、ast-grepの`severity: warning` |
| 0件 | エラー。既存のlinterの`error`、ast-grepの`severity: error` |

どちらの強さでも、当たった件数をPRに書く。

linterによっては、警告でも非ゼロで終わる。たとえば、`--deny-warnings`を付けたOxlintである。そのため、既存のlinterの規則を警告の強さで足したら、`check:feedback`を実行する。警告で失敗するかはlinterの名前で決めず、この`check:feedback`の結果で決める。足した規則の警告で`check:feedback`が失敗したら、その規則を既存のlinterの設定から戻し、ast-grepの規則として`severity: warning`で足す。ast-grepでも表せなければ、規則を作らない。その指摘と、表せなかった理由を報告する。

違反の例を報告しない規則と、許容の例を報告する規則は、足した変更を戻し、試した例と結果を報告する。足せた規則が1件も無ければ、PRを作らずに終了0で終わる。

## 変えてよいファイル

この手順が変えてよいのは、次のファイルに限る。

- `check:feedback`が走らせる既存のlinterの設定ファイル
- ast-grepの`sgconfig.yml`、規則のファイル、規則のテストのファイル
- 初めてast-grepの規則を足すときの`package.json`。変えるのは、`devDependencies`の`@ast-grep/cli`と、`scripts`の`check:feedback`だけである
- 初めてast-grepの規則を足すときのlockfile

## PRを作る前の確認

1. `check:feedback`を実行する。失敗したら、この実行で足した規則と設定だけを直して再実行する。この実行より前からある規則を外さない。この実行より前からある規則を弱めない。検査の対象からファイルを外さない。通せなければ、PRを作らずに非ゼロで終わる。
2. `rein/improve-lint-`に、UTCの日時（`YYYYMMDDHHMMSS`）を続けた名前のbranchを作る。
3. 変えたパスだけを`git add -- <パス>...`で加え、commitする。
4. `git status --porcelain`を実行し、出力が空であることを確かめる。
5. `git diff --name-only <控えたcommit> HEAD`を実行し、変えたパスを並べる。
6. 4の出力が空でないか、5のパスに変えてよいファイルの外のパスがあれば、pushもPRの作成もせずに非ゼロで終わる。

## PRを作る

1. branchをpushする。
2. `gh pr create --draft`で、既定のブランチへのdraft PRを作る。本文はcheckoutの外の一時ファイルに書いて`--body-file`で渡す。

PRを作ったら、終了0で終わる。PRはdraftのままにし、mergeしない。本文には次の節を置く。該当がない節には「なし」と書く。

| 節 | 書くこと |
| --- | --- |
| 足した規則 | 規則の名前、表した道具（既存のlinterかast-grep）、強さ、既存のコードで当たった件数 |
| 元になった指摘 | 規則ごとに、指摘が出たPRの番号と、コメントのURLか、revertのcommit |
| 規則を確かめた結果 | 規則ごとに、違反の例と許容の例、実行したコマンド、違反の例だけを報告した結果 |
| 閾値に届かない候補 | 指摘の中身と、指摘が出たPRの番号 |
| 表せなかった指摘 | 指摘の中身、指摘が出たPRの番号、規則にしなかった理由 |

## 閉じたPRの指摘

mergeせずに閉じたPRの規則は、次の実行でまた提案される。この手順は、閉じたPRで利用者が規則を採らなかったことを記録しないためである。
