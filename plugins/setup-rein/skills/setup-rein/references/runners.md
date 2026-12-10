# テストの分類と関連テストの選び方

## 全テストの分類

通常checkが収集する全テストを読み、ファイルごとに主目的を判断する。判断に必要ならhelperやfixtureも読む。

| 主に確かめていること | 分類 |
| --- | --- |
| 要求どおりの入出力、権限、保存、状態遷移、公開契約 | quality（既定） |
| 環境障害からの復帰、中断時の後始末、履歴の保全、repo全体の整合 | assurance。ファイルのパスを設定の `assurance` に加える |

たとえば、DBを使う遅いテストでも、注文が正しく保存されることを確かめるならqualityにする。異常系であることや実行時間だけでは分類しない。目的が混在するファイルはqualityに残し、分ける必要がある場合だけ分割する。実サービスや手動検証など、通常checkの外にある検証は別に列挙し、既存の呼び出し方を保つ。

assuranceに選んだ全ファイルは、分類に参加していない別のエージェントが読み、各判断の根拠となるテスト名と行を示す。意見が分かれたら分類を見直し、解決しないものは利用者に確認する。

## 関連選択を補う

自動選択でテストに届かない入力は、**誰が読むか**を調べて扱いを決める。

| 入力を読むもの | 設定 |
| --- | --- |
| テストの実行系、または全qualityに共通する準備処理 | `globalChanges` |
| 特定のquality | `dependencies` に入力と、それを読むqualityのパスを指定する |
| assuranceだけ | 設定を追加せず、報告に残す |
| テストも実行系も読まないと確認できた | `ignoredChanges` |

### 候補を探す

1. 対象packageで全qualityの `check:affected` を成功させる。
2. `git ls-files --cached --others --exclude-standard` の結果から、テスト、設定済みの `globalChanges`・`dependencies.inputs`・`ignoredChanges`、package.json、lockfile、tsconfig.json、.rein.json、scripts/rein/、mutator.accepted.jsonを除く。
3. 残ったファイルについて、次の方法で関連が見つからなかったものを読む。記録にないだけで `ignoredChanges` に入れない。

**Bun**では対象packageで次を実行する。

```sh
bun -e '
  const records = await Bun.file(".rein-records/records.json").json();
  const read = new Set(Object.values(records.tests).flatMap(test => Object.keys(test.inputs)));
  const files = await Bun.$`git ls-files -z --cached --others --exclude-standard`.text();
  console.log(JSON.stringify(files.split("\0").filter(path => path && !read.has(path))));
'
```

出力は、Gitの一覧から依存記録にあるファイルを除いたパスである。手順2の除外を適用してから、残った候補の読み手を確かめる。

**Vitest**では手順2で残った各パスを `vitest related <パス> --run --passWithNoTests -t '^rein-never-matches$'` に渡す。通常の `testArgs` も渡し、`No affected test files found` が出たものを候補にする。この照会では関連テストのファイルをimportする。

### 候補の読み手を確かめる

- 実行系が読む設定を先に調べる。Bunのpreloadとそのimport先、package scriptsや引数の `--preload`、Vitestの `globalSetup`・`setupFiles`、自動で読み込む環境変数ファイルも含める。
- テストのファイル読み込み、動的import、子プロセス、生成入力を調べる。qualityがassurance用ファイルを直接読む場合も対象にする。Vitestの `?raw` や `?url` は導入済みの版で変更を試す。
- Bunでは `Bun.Glob`、fsの `glob`・`cp`・`copyFile`、mockを介した読み込み、Bun以外の子プロセスを確認する。子Bunの環境を置き換えるテストは `BUN_OPTIONS` を引き継ぐか、子が読む入力を明示する。
- 対応が分からない入力は未設定のまま残す。`dependencies.inputs` に広いglobを指定すると、そこに含まれる別の入力を変更しても、それを読むqualityが選ばれなくなる。

## Vitestのテストの収集

`collect`を省くと、`vitest list`でテストファイルを集める。テストの除外パターンは、Vitestの設定ファイルの`exclude`か`.rein.json`の`testArgs`のどちらか1か所に置く。既存のテストscriptが同じglobを別に持つと、1か所だけ変えたときに、分類検査がCIと違う集合を比べる。

通常checkが`vitest list`と違う集合を集めるときだけ、収集用コマンドを書いて`collect`へ指定する。収集用コマンドとそのテストは、次の書き方にする。

- 標準出力に、repo相対パスのJSON文字列配列だけを出す。通常checkと同じconfig・global setup・環境変数・codegen・DB準備を保つ。
- 直接実行の判定には `import.meta.main` を使う。固定した実行系が未対応なら、引数の有無を確認し、`import.meta.url` と `pathToFileURL(realpathSync(process.argv[1])).href` を比べる。空白やシンボリックリンクを含むcheckoutでも起動を確かめる。
- 子プロセスを起動するテストのタイムアウトは、子プロセスを待つ時間の合計より長くする。
