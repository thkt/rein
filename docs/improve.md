# improve の手順で確認できること

入口と記録は src/improve.ts。保証はそのコマンドに渡した入力に限る。CLI の外での編集、コマンドの省略、入力の捏造は防げない。

| 経路と区分 | 実行箇所 | 通す例と拒む例、または判断の根拠 | 迂回できる経路・限界 |
|---|---|---|---|
| local tests・開始 | localTests, inspectModule, inspectFaults | --module ごとの検出済み一覧と見逃しの個別判定、任意の Bun 追加故障の定義と全ファイルでの結果を Git ディレクトリに保存。時間切れ、観測不能、一覧不足なら開始しない | 指定外のモジュールや追加故障は推定しない。単独の verify と body tests の記録は使わない |
| local tests・再開 | loadSession, inputs, testSnapshot | session、HEAD、対象実装、設定、Git に現れる変更・削除・未追跡ファイルの内容が記録済みの版と一致する場合に再開。取り消し後はその版から再検査 | 未記録の版は新たに調査。Git が無視するファイルやパッケージ外の入力の変化は網羅しない |
| local tests・編集 | withEdits, compare, evaluateVerifications | 同じ範囲を再検査。検出喪失、鍵の欠落、改善なし、最終差分に根拠なし、feedback 失敗は今回の編集だけを復元して再検査。内容や権限の競合は上書きしない。単独の検出元を残して編集したら、追記でもそのファイル単独で同じ鍵を再検査する。検出の移動と新規検出を分け、各鍵・追加故障の検出元を履歴に保存する。HEAD との一致には Git の改行変換を適用し、並行変更の照合には実ファイルの内容と権限を使う | 強制終了時の自動復元は行わない。単独再検査が必要な編集を複数ファイルの差分で渡した場合や、検出元を絞れない場合は保留 |
| local tests・復元と全取消 | runSession | テスト差分がない再検査では `REIN_FULL=1` で check:feedback を実行。標準の rein affected で全 quality を検査し、取消後は残る履歴だけで evidence を計算する | 終了 0 でも当該パッケージでの全 quality の実行記録がなければ未確認。REIN_FULL と --audit の併用は不可。復元確認は confirmed で示し、失敗した編集の complete は false のまま |
| local tests・判断 | decisions, checkFaults | 仕様から期待値を決め、間接利用も調べて追加故障を設計する。正常版と故障版の失敗名、ログを確認する | 機械検査の成功だけでは失敗理由や調査範囲の妥当性は保証しない |
| speed・既存 | speedPlan, measure.ts の measure, mutation-copy.ts の projectCopies | Bun と必要な scripts を確認。毎回別のコピーで新旧を計6回測り、テスト名の違い、失敗、skip を拒む。成功・失敗ともコピーを片付ける | 直接 bun test を実行した場合は対象外。強制終了時の残留やテスト自身が作る資源の解放は別途確認する |
| speed・今回自動化 | improve の measure, fileOutsideCheckout | checkout 外の退避版を受け付け、内側のファイルは実体パスで拒む | 外にあるファイルが本当に編集前の版かは判断できない |
| speed・判断 | speedPlan, probe, checkFaults | 負荷と上限を示して並列化の許可を得る。独立した2組なら片方を失敗させ、両方の終了時点で各一時領域が消えたかをテスト側で確認する。短縮と検出力を基に採否を決める | measure の単独実行や失敗名の一致だけでは並列処理の後片付けを証明できない |
| local lint・既存 | countFindings, improve-diagnose.ts の diagnose | 異なる2 PR から規則候補。同じ PR の重複は1件。未収集の番号は拒み、誤検知や不明は保留 | 提出した原典と実際の実行内容の一致は自己申告 |
| local lint・既存 | applyLint, withEdits | 指定検査と feedback を通した差分を残し、失敗なら競合しない変更を戻す | diagnose を経ずに apply も呼べる |
| local lint・判断 | localPlan, diagnosisSteps | 採用済み指摘と正しい許容例を原典で判断し、適用は利用者が決める | 利用者の意思は終了コードから分からない |
| 旧 run・既存 | start, runAgent, finish, readResult | 開始条件と引数を確認し、同種の完了記録を消費する。未完了や別種の記録では成功しない | エージェントの途中の全操作は追跡しない |
| 旧 run・判断 | improvementSteps | 受容理由、PR の解釈、提案の採否を担当者が決める | 外部操作を伴う。#514 の先行作業と未完了分の移行確認までは旧経路を維持する |

再現用の検査は tests/improve.test.ts の local、measure、apply lint、run と tests/standalone.test.ts の開始コマンド。利用者の並列テスト内部の検査は個別の対象が必要になる。

## local tests の検出元と対照（#587）

`result` は観測結果全体、`delta.gained` と `delta.gainedFaults` は今回の編集で増えたと確認できた検出。`evidence` の各鍵と `faultEvidence` の各故障番号（1 始まり）に、根拠となるファイルを記録する。検出の移動だけでは完了しない。単独で通常変異を検出していたファイルから別のファイルに移す場合、元のファイルを HEAD または見逃し時の版に戻す。元のファイルに空行だけでも差分が残って単独再検査が必要な場合は、複数ファイルの同時編集を保留する。復活と新規検出が混ざる場合も復活分は改善に数えない。取り消し後は一致した版までの記録を使う。検出元を個別に記録していない旧形式の session は再調査する。

編集時は次の判定を分ける。通常変異はモジュールと鍵の組、追加故障は `fault:1` などの番号で識別する。

1. `comparison.incremental` は編集直前から編集後に増えた検出。既存の検出が失われた場合や増分がない場合は受理しない。
2. `comparison.net` はセッション開始時に見逃し、最終版で検出した対象。
3. 純増のうち、現実装で HEAD のテスト全体がすでに検出するものは `comparison.restored`、検出しないものは `comparison.novel`。編集対象以外で開始前に弱めたテストや削除したテストも対照に含める。
4. 増分かつ新規の対象について、最終版から候補の編集を戻すと検出できなくなることを確かめる。寄与を確認できたものだけを `delta` に残す。新規性と各ファイルの寄与は別の判定になる。

HEAD の対照では実装・設定など他の入力を現状に固定する。履歴を再利用する前に Git のインデックスを確認し、対象テストに `assume-unchanged` または `skip-worktree` があれば、差分を確認できないためパスと理由を示して保留する。フラグは変更しない。隔離コピーで設定のテストパターンに該当する変更・削除を HEAD に戻し、HEAD にない追加テストを外す。通常変異は同じ対象モジュールと quality テストの範囲で scan し、見逃し鍵を個別に再検査する。追加故障は登録先のうち HEAD にある全ファイルで正常版と同じ故障版を検査する。登録先がすべて新規なら HEAD の登録先からの検出はない。未追跡の登録先に既存の変更があれば、寄与の対照には編集直前の内容を使う。

現実装で HEAD のテストが通らない、変異の一覧が一致しない、追加故障を観測できないなどの場合は新規性を推測しない。`complete: false` と `reason`、`missing` に対象モジュール・編集パス・対象 ID を返し、今回の編集だけを戻して再検査する。関数の改名や仕様変更にテストを追随させた正当な変更も保留し得る。実装と対応するテストをコミットした後、新しい session で強化を検査できる。旧判定で編集済みの session は再調査する。

寄与の対照では今回の編集のうち HEAD や開始時に戻ったファイルを候補から外す。共同変更の一部を移すときは残る検出元も調べる。他の入力は最終版に固定し、候補を HEAD に戻すと見逃すことを確認する。新規検出や移動先に事前差分があれば、編集直前に戻した対照でも同じ根拠が得られることを求める。パス順に 1 ファイルずつ戻しても検出できれば候補から外し、残りを先頭から調べ直す。残る各ファイルを個別に外すと見逃す集合を 1 組求める。全組み合わせで最小とは限らない。

テスト全体の版が同じなら履歴を再利用する。削除したテストを復元した HEAD 対照は削除が残る版と区別する。履歴にない HEAD 対照は 1 編集につき最大 1 組で鍵と追加故障の間で共有する。候補を戻す対照は未観測の版ごとに別途実行する。対照では feedback を実行しない。

macOS、Bun 1.5.0 の実 CLI で A の境界を弱めて B に戻す例を計測した。HEAD 対照は scan 1 回、見逃し鍵の個別検査 2 回、追加故障 1 件の登録 2 ファイルで正常版・故障版各 1 回の計 4 回。隔離コピー込みで約 1.44 秒を要した。HEAD から A が弱く履歴が一致する対照は再実行 0 回。各 1 回の計測であり実行環境と検査範囲に依存する。

`proofs/Verification.lean` が扱うのは空の差分で見逃した単一対象の版と根拠の遷移。実際のテスト登録、対照による寄与の判定、複数鍵・追加故障の移動、隔離と復元はこの証明の範囲外で、CLI テストで確認する。

## 一時コピーの計測（#549）

`improve faults --review` は故障ごと、テストファイルごとに通常版と故障版を別の一時ディレクトリで実行する。mutation と共通の `src/mutation-copy.ts` で、macOS の Bun かつ `node_modules` 自体が実ディレクトリで直下のコピー対象が8項目以上あり、かつ `.bun` と `.pnpm` がないとき、直下の各項目を最大8件ずつ並行してコピーする。workspace 間の処理は直列のまま。その他の環境、小さなディレクトリ、ルートがリンクの場合は `cpSync` を使う。コピーが失敗したら全作業の終了を待って片付け、部分的な写しでの再試行はしない。

Git の作業ファイルとは別に依存を写すとき、各 workspace を含め、`node_modules` 直下の `.vitest-cache` が実ディレクトリならコピー対象から外す（#583）。同期コピーでもこの場合は残りの項目を一つずつ写す。同名のファイルやリンク、依存パッケージ内部の同名ディレクトリは保つ。Git の作業ファイルとして列挙されたものは従来どおり写す。

ファイルを独立にコピーし、シンボリックリンクの文字列を保つ。写しの内側を指す相対リンクは写しのファイルを参照する。従来から絶対リンクやツリー外へのリンクの先は隔離されない。そこに書き込むプロジェクトでは、先に依存を実ファイルとして導入する。取消時はコピーの完了を待つため、大きな依存ツリーでは終了まで時間がかかる。SIGKILL や電源断での片付けは保証しない。また、従来方式と同様、内部にファイルがある読み取り専用ディレクトリ（例として権限 0555）があると、削除が ENOTEMPTY で失敗し、一時ディレクトリが残ることがある。

### macOS arm64、Bun 1.5.0 での測定

rein の lockfile から展開した通常ファイル7,714件。故障3件 × 2ファイル × 通常・故障の12回を完走した3試行の各列の中央値（秒）。総時間には CLI 起動、HEAD の取得、テストなども含む。

| 方式 | Git | 作業ファイル | 依存 | 削除 | 総時間 |
|---|---:|---:|---:|---:|---:|
| b8ffc544 | 0.728 | 0.013 | 12.395 | 5.286 | 19.083 |
| 最大8件並行 | 0.704 | 0.013 | 5.748 | 4.936 | 11.834 |

総時間の範囲は従来17.65〜19.95秒、並行11.78〜16.68秒。別の処理も動く開発機での参考値。削除直前の一時ディレクトリは両方式とも最大244,608 KiB（Git 108、依存244,468、作業ファイル・報告等32）。削除後の残りは0件。これは `du -sk` で見た常駐ファイルのピークで、APFS の共有ブロックを除いた物理増分や Git 処理中の瞬間的な使用量は未計測。削除の方式とコピー回数は変えていない。Linux は未計測。

Bun の isolated 構成では処理が `.bun` に集中する。Vitest のキャッシュを含む621ファイルで並行版の中央値は3.33秒、同じツリーを従来方式に戻すと3.26秒で、改善を確認できなかった。そこで `.bun` を含む構成は従来方式に戻した。同じくストアに偏りやすい `.pnpm` も保守的に対象外とした（pnpm は未計測）。

### 再現手順

リポジトリ直下で次を実行する。比較元は `git archive b8ffc544 src bin` を別ディレクトリに展開して同じ fixture から呼ぶ。

```sh
root=$PWD
bench=$(mktemp -d /private/tmp/rein-copy.XXXXXX)
cp package.json bun.lock "$bench/"
(
  cd "$bench" || exit 1
  bun install --frozen-lockfile --linker hoisted --backend copyfile
  mkdir fixture
  cd fixture || exit 1
  /bin/cp -cR ../node_modules .
  echo node_modules > .gitignore
  echo '{"packageManager":"bun@1.5.0"}' > package.json
  echo '{"runner":"bun","testGlobs":["*.test.ts"]}' > .rein.json
  echo 'export const a = 1;' > a.ts
  echo "import {test,expect} from 'bun:test';import {a} from './a';test('value',()=>expect(a).toBe(1));" > one.test.ts
  cp one.test.ts two.test.ts
  echo '{"test":["one.test.ts","two.test.ts"],"module":"a.ts","faults":[{"from":"1","to":"2"},{"from":"1","to":"3"},{"from":"1","to":"4"}]}' > plan.json
  git init -q
  git add .
  git -c commit.gpgsign=false commit -qm fixture
  for i in 1 2 3; do
    time bun "$root/bin/rein" improve faults plan.json --review
  done
)
```

全故障の `after` に2ファイルと失敗した `value` があることを確認する。内訳を取るときは計測用の写しの `makeCopy` で `performance.now()` の差を12回分合計する。開始から最初の `listed` 完了までと `git reset` から2回目の `listed` 完了までが Git、その間が作業ファイル、残りが依存。削除は `withCopy` の `rmSync` 前後で測る。容量は別試行で削除直前に `du -sk "$temp/repo/.git" "$temp/repo/node_modules" "$temp"` を実行し、12回の最大値を取る。
