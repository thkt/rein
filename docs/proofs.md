# モデルの結論を実装に当てはめる条件

基準は 5f6079c。Lean が検査するのは定義した入力と遷移についての命題。TypeScript がその入力を漏れなく作るか、外部コマンドが想定どおり動くかは下表のテストで別に調べる。実装名は src/ 以下、テスト名は tests/ 以下の .test.ts を省略した。

| proofs/ のファイルとモデル | 実装の対応先 | 仮定と保証 | 対象外 | 確認用テスト |
|---|---|---|---|---|
| Inputs / GitPaths | git.ts の prefixOf, nulSeparated, gitDirectory | 所定の終端文字で区切れば先頭の空白や内部の改行を区別できる | バイト列の文字変換 | paths, subdirectory |
| Inputs / Discovery | nearestLockfiles, detectPackageManager, bunfigHasSettingsOutsideInstall | 階層、宣言、節を正しく分類したとき最寄りを優先し、矛盾する管理系を一意としない。install 節だけの設定を区別する | TOML 全構文と探索時の権限 | config, cli |
| Inputs / Recorder | record-modules.ts の recorderEnv, recordLine, readRecords | オプションをトークン化済みなら preload の追加は冪等。所有者を含む入力集合は重複や順序に依存しない | 全プロセスの読取捕捉 | recording, file-reads |
| ProjectTraversal | test-targets.ts の tscProjects, referencedProjects | 同じ識別子と参照順なら Set への追加順で各プロジェクトを一度だけ問い合わせる | 無限に新しい参照が来る場合の停止、tsc の出力 | test-targets, typecheck |
| Records / DependencyRecords | batchRecorder, openRecords, saveRecordFile | 実行、失敗、記録済みの集合を与えたとき更新と削除は重ならず、補足保存で対象を上書きする | 書込みの原子性 | recording, record-safety |
| Records / DirectoryIndex | records.ts の changedDuringRun（listings.tree） | 祖先について閉じた印に経路を加えても閉性を保つ | 実際の列挙漏れや symlink 解決 | file-reads |
| Records / SelectionSoundness | openRecords, selectBunQuality | 必要な入力が記録され、証明書が正しいときだけ再利用による省略が安全。missing_input_counterexample は入力漏れの反例 | 未観測の依存、非決定性 | selection-properties, worktree-records |
| Selection / BunSelection, TransposeReads | selectionReasons, selectBunQuality | 明示入力と読取関係を固定すれば追加の冪等性と転置前後の選択一致が成り立つ | 関係そのものの正しさ、実時間 | bun-selection, selection-properties |
| Selection / BunBatch, Quality | readBunReport, runBunTests, selectQuality | 報告と選択理由を正しく分類すれば成功判定と全件への切替条件を区別できる | JUnit 解析と実際のテスト網羅性 | batch, results, bun-selection |
| TestTimeout | mutator.ts の bunTestEnvironment, mutation-copy.ts の bunDefaultTimeoutMs, tests/support/default-timeout.ts の useDefaultTimeout | Bun の既定値と優先順を仮定。変異実行の既定値は3倍でも個別・ファイル指定が優先 | Bun の将来の仕様、実際の経過時間 | bun-timeout |
| RuntimeContracts / quality, reason, verified, VerifiedRun | classification, runAffected, openRecords, openVerified | 分類集合と比較元・入力ハッシュを与えると完了範囲、再利用条件、最後の全件成功の保存を追える | 観測間に変更して元に戻す操作 | changed, record-safety, worktree-records |
| RuntimeContracts / complete, judge | commandResult, mutation-copy.ts の judgeInCopy（呼出元は copyVerdict） | 中断、時間切れ、対照実行と検出根拠を区別する。非ゼロ終了だけでは検出としない | OS の信号配送、故障の妥当性 | command-result, mutation, verify-mutation |
| RuntimeContracts / finish, EditTransaction | improve-files.ts の withEdits, restore | 読み取った内容が一致するときの復元を扱い、競合時は他の編集を残す | 読取と書込の間の競合 | improve, recovery |
| RuntimeContracts / publish | improve-pr.ts の preparePullRequest, resume | 要求、tree、index、commit、作業状態とリモート判定を前提に再送条件を制限する | GitHub 側の競合。#514 の移行対象 | improve |
| RuntimeContracts / RecordsInput | readDependencyRecords, saveRecordFile | キーをデータとして扱うと書いた値と他のキーを保てる | 壊れたファイルや I/O 失敗 | record-safety, recording |
| RuntimeContracts / HookDispatch と別ファイル CommitGate | commitTarget, inspectHook, inspectWorktree, entriesAfter, newCommits, checkAfterCommit, frontOutput, backOutput | 下記の条件で走査、再検査、ホスト別の応答を扱う | シェルの完全な解釈、ホストが応答を利用するか | commit-hook |

## 通知がなくても成功とは限らない

1. commit-target.ts の commitTarget が解釈したディレクトリを worktreeOf で解決する。直接の commit と認識した場合に事前検査する。解釈できない間接実行まで常に事前に止める保証はない。
2. 事後走査にはセッションが必要。セッションと作業ツリーごとの cursor がなければ現在の末尾を記録し、過去分を検査しない。追記だけの履歴と正しい開始位置なら順に一度ずつ走査できる。同一項目が複数ある場合は古い一致から、保存位置が消えた場合は全体から読むため再検査があり得る。消えた commit の復元は保証しない。
3. targetDirectories は追跡済みまたは無視されていない未追跡の設定が存在し、check:feedback がある場所に限る。commitHook が false なら除外する。事前は変更のある場所、事後は commit が触れた場所か変更の残る場所が対象。変更パスを取得できなければ候補を絞らない。検査するのはその時の作業ツリー。
4. fingerprint は Git が列挙した通常ファイルのパスと内容、シンボリックリンクのパスとリンク先文字列を使う。環境変数、無視された未追跡ファイル、実行権限、index だけの差は含まない。事前の成功時と指紋が同じならその場所の再検査を省く。commit-hook の「事前検査後に環境変数」で、同じ commit に対して一方は無通知、事前の指紋を持たない別セッションは失敗を報告する。
5. silent_commit_passes はcommit を観測済みで、検査結果 ok が指紋だけで決まるという仮定を置く。環境変数に依存する例はこの仮定を満たさない。応答の定理は Claude と agy の分岐を扱う。Codex への一般化や、事後に commit が取り消されることは含まない。

## 旧実装と現行の性質

- 8a52780（#507）で planGeneratedFiles を廃止した。setup.ts の apply --update は差分を示す。5f6079c の RuntimeContracts.lean にあった Placement の単体計画と一括判定をともに外した。上書き条件、競合時の一括停止、downgrade 優先、無視ファイルの扱いと二方式の同値性は旧配布方式のもの。現行の確認先は update。TestTimeout の Placement は時間制限の指定位置なので残す。
- 旧 Verification.lean（3d6581a、cdf6dd2）は二つのフラグと三状態の同値性、編集回数と最後の見逃しからの履歴要約を扱った。現行の verificationResult は見逃し時の snapshot を持ち、detectionEvidence と recheckedEvidence がファイルごとの版と候補数を調べ、retainedEvidence が最終内容を照合する。たとえば初期状態で missed → detected と進めると旧モデルは existing になる。現行は同じ鍵で編集せず survived → killed となっても、見逃し記録があるため既存検出とせず、根拠がなければ変更前の検出状況を未確認とする。別の編集があったという真偽値だけでは証拠にならないため旧モデルを外した。既存検出の維持や再検出の確認先は improve。#514 で移行する旧 run と異なり単独の verify と body にも必要な処理である。
- reason_eq、same_dispatch、shared_output_eq、set_iteration_eq_queue、cache_eq、whole_cache_eq、success_state_eq、selection_eq は二つの定義の比較。現行の必要条件は no_force_iff、scan_iff、failure_reaches_every_host、once_per_project、write_delete_disjoint、selected_iff などで別に読む。同値だけでは両方式に共通する誤りを除外できない。

## 最終差分に残った検出を照合する

[Verification.lean](../proofs/Verification.lean) の reverted は、任意の履歴で最終版に残らない版を report が返さないことを示す。この定理が保証するのは最終版の絞り込みに限る。再検査での引継ぎは有限の履歴で確認する。[照合スクリプト](../scripts/check-verification.ts) は同じ履歴を [履歴判定](../src/verification.ts) に渡し、対象の鍵に採用されたファイルを比べる。CI では次を実行する。

```sh
set -o pipefail
lean +leanprover/lean4:v4.36.0 -DwarningAsError=true --run proofs/Verification.lean | bun scripts/check-verification.ts
```

空の差分で見逃した鍵を a で検出した後の16履歴と、a の5状態（なし、検出版、追記、先頭に import を追加、途中編集）と b の有無からなる最終差分10通りを組み合わせた160件を調べる。各イベントの版リストはその時点の差分全体で、編集時の先頭は編集先。sibling は別の鍵の検出を表す。最終差分は最後の検査後にも変更できる。

- 保存時は旧版の全文が含まれていれば再検査で編集元を識別できる。報告時は保存したバイト数とハッシュを先頭から照合する。追記なら再検査前にも採用し、先頭への追加なら再検出まで採用しない。途中編集は再検出時に候補が一つの場合と二つの場合を比べる。
- b の編集と a の再検査の順を入れ替えても、a を取り消しただけでは b に引き継がない。時間切れの後に b だけで再検出した場合は b を採用する。
- a を取り消して未検証の b だけで再検出しても、a の証拠を b に引き継がない。a で時間切れになった後に途中編集した未検証の版で再検出しても、失効した証拠を使わない。再検査で同じパスを求める条件を外す故障は前者で、他のファイルが変わっていなければ採用する故障は後者で検出できる。
- 一時コピーで最終版の照合結果を常に true にすると、a に追記した後で差分をすべて戻した例で、期待した空配列に対し a が返り照合が失敗する。

Lean は版の包含と先頭一致を記号で定義する。TypeScript 側は具体的なバイト列に[実際の保存・照合処理](../src/verification-versions.ts)を使う。入力記録が正しく、ハッシュが衝突せず、検査中にファイルが変わらないことを仮定する。Git の差分収集、変異を検出した原因、表示文言、見逃し時に差分がある場合、既存検出、旧形式、複数ファイルの同時編集、任意の版の連鎖はこの照合の対象外。CLI の報告例は [improve のテスト](../tests/improve.test.ts) で確認する。

### 判定に渡す値と読み取る時点

[#540](https://github.com/thkt/rein/issues/540) では [#532](https://github.com/thkt/rein/issues/532) の履歴判定を最初の検査対象にした。履歴の途中で作業ツリーを読み直すと、同じ履歴と最終版を渡しても結果が変わり得る。

- [body](../src/improve.ts) は報告を作る時に履歴を読み、Git 差分と未追跡のテストから最終内容を一度収集する。判定には履歴と、収集済みのバイト列に対して版を照合する関数を渡す。表示も呼び出し側が担う。[local tests](../src/local-tests.ts) は渡された snapshot の版と照合する。
- [evaluateVerifications](../src/verification.ts) は履歴順に、鍵ごとの見逃しと検出根拠、鍵をまたいで引き継げる版を組み立てる。最後に根拠の全ファイルを照合する。照合関数がディスクを読み直さないことは呼び出し側の責任。

[ast-grep の規則](../ast-grep/rules/verification-no-io.yml) はこの判定ファイルだけに適用する。改名や移動時は対象パスも更新する。対象は fs、child_process、./command の読み込み、./values.ts から名前を指定して取り込む既知の読み取り関数、Bun の file、write、spawn、spawnSync、$ の直接参照と bun からの名前付き import。型だけの import や bun の hash は許可し、型と一緒に読み込む操作も検査する。[許容例と違反例](../ast-grep/rule-tests/verification-no-io-test.yml) は `bun run check` で検査する。間接呼び出し全般、別名にした Bun、計算したモジュール名、渡された関数の中身までは判別しない。

a778897 の一時コピーで、最後の retained(path, version) の前に次の条件を一つずつ && で加え、必要な import を足して整形した。既存の `bun run check:static` は無変更、existsSync(path)、spawnSync('true').status === 0、existingText(path) !== undefined の4通りで成功した。追加後の `ast-grep scan src/verification.ts` は無変更で終了0、各変更で verification-no-io が1件ずつ出て終了1。同じ fs の読み取りを src/improve.ts に置いた対照は終了0だった。

### 依存記録、故障注入、選択の境界

[依存記録と probe](../src/record-modules.ts) は関数を差し替えて引数を観測する仕組みを共有する。記録は読み取り時の所有テスト・パス・種類で重複を除き、入力の状態を JSONL に残す。probe は対象コマンドに一致した時点で呼び出し位置とコピー先を調べる。observe はログだけを残し、注入時は対象位置に一致した回数とコピーの有無でコマンドを変える。入力の記録方法を変えても注入の順番を変える理由はない。所有者と記録済み集合、コピー先と呼び出し回数は別々の実行に閉じているため、各入口から検査する。

[選択](../src/selection.ts) は到達先の照会前に全件実行が確定するかを決める。全件指定、確認済み、全件の入力、明示的に除外できる変更、Bun では削除判定用の存在確認を省く。それ以外の Vitest の変更だけをその場で調べる。明示依存で届く場合も、削除なら全件に広げる。存在確認を到達先の照会後へ移すと、照会を省ける条件が変わる。ここは実ファイルを消した状態で選択結果を検査する。

a778897、Bun 1.5.0 で次の3件を同時に選んだ。正常時は全件成功し、変更を一つずつ入れると該当行だけが失敗した。このため3経路には追加の依存規則やファイル分割を設けなかった。

| 一時的な変更 | 検出したテストと観測結果 |
|---|---|
| recordRead の record 呼び出しを削除 | [file-reads](../tests/file-reads.test.ts) で Git 除外ファイルを読んだ RAN_EXCLUDED が消えた。fs の mock に記録処理が見えないことだけを調べる recording の例は通った |
| shouldInject の calls === 1 を 0 に変更 | [improve probe](../tests/improve.test.ts) の repeat で b に加えて初回の a も失敗した |
| 削除判定の !existsSync(...) を false に固定 | [vitest-selection](../tests/vitest-selection.test.ts) で mapped.json 削除時に4件中 data だけを実行した |

## 再検査

次のループは各ファイルの証明だけを検査する。CI ではさらに Selection と Verification を --run で実行し、TypeScript と照合する。依存公理は同じファイルの末尾に照会を加えた入力で確認できる。

```sh
for file in proofs/*.lean; do
  lean +leanprover/lean4:v4.36.0 -DwarningAsError=true "$file" || exit 1
done
{ cat proofs/Records.lean; echo '#print axioms SelectionSoundness.sound'; } | lean +leanprover/lean4:v4.36.0 --stdin
```

bun test tests/records-model.test.ts は models/records.qnt の step を最大12ステップ、5,000例ずつ4回実行する。sound、noWaste、noLoss の違反を探し、壊した4規則でも期待した違反が出るか試す。有限のサンプルで違反が見つからなくても、全履歴についての証明にはならない。

整理後の7ファイルで名前付き theorem 137件に同じ照会を行い、依存公理の和集合は propext、Classical.choice、Quot.sound だった。これはモデルの仮定と実装が一致することの確認にはならない。

## Git と Bun で同じ履歴を再生する

`bun test tests/records-history.test.ts` は [固定した入力列](../models/history.qnt) を Quint で1回実行し、出力した ITF の event を一時 Git リポジトリで順に再生する。初期値は a、b、c ともに 0。t1 は a、t2 は c を読み、その値が 1 なら b も読む。読んだ値に 2 があれば失敗する。

初期状態と23操作の各段階で、base と work の異なるパスを `git diff --name-only main` と照合する。commit は main 自体を進める。編集・commit ではテストを実行せず、保存記録が変わらないことも調べる。check では操作前の selected と Bun の pass / fail 行に現れたテスト集合、失敗したテスト集合、操作後の lastOk と終了コードを比べる。rec はテストごとの記録の有無、failed と src/ 配下の入力に絞り、各値をファイル本文の SHA-256 に変換して records.json と照合する。

| 操作番号と直前の入力 | check で実行 | 保存した t1 | 保存した t2 |
| --- | --- | --- | --- |
| 2　a=1 | t1, t2 | a1 b0 | c0 |
| 5　commit → a=2 | t1 | a2 b0（失敗） | c0 |
| 7　a=1 に復元 | t1 | a1 b0 | c0 |
| 9　b=2 | t1 | a1 b2（失敗） | c0 |
| 12　commit → c=1 | t1, t2 | a1 b2（失敗） | b2 c1（失敗） |
| 14　b=0 | t1, t2 | a1 b0 | b0 c1 |
| 17　commit → c=0 | t2 | a1 b0 | c0 |
| 20　c=1 に復元 → a=0 | t1, t2 | a0 | b0 c1 |
| 23　a=2 → c=0 | t1, t2 | a2（失敗） | c0 |

初期イベントに入力列の長さを含め、Quint のステップ上限で途中までしか再生できない場合も検出する。不一致なら最初の差で止まる。表示された入力列は先頭からその操作までで、同じコマンドで再現できる。例えば src/bun.ts の失敗時の更新を `{ inputs: inputs ?? modules, failed: false }` に変えると、5操作目で t1 の failed が期待値 true、実測 false になる。ここでは今回読まなかった b も前の記録から引き継ぐ。差分があるときに records.failing を空集合に置き換えると、12操作目に t1 が選択から漏れる。20操作目では差分にない c の保存値が古いため t2 も選ぶ。

この1列で比較できるのは単一 worktree、固定した設定と実行環境、正常に終了する収集・保存に限る。モデルの Record.base は digest 規則では参照せず、実装の basis（実行環境などの指紋）と対応付けない。テスト自身などの入力、実行中の変更、全件成功済みの内容の省略、差分も失敗記録もないときの早期終了は対象外。Bun の静的解析による追加選択もモデル外で、b を文字列リテラルで import すると手元では9操作目に t2 も選ばれた。ここでは動的にパスを解決する。

依存先不明の変更で全件を選ぶ [実装の規則](../src/selection.ts) もモデル外。例えば初期状態から b=1 → check → b=2 → check と進めると、両テストとも b を読んでいないため、2回目の check でモデルは空集合、実装は全件を選ぶ。また [Bun の部分実行](../src/bun.ts) では --changed が失敗すると残りの実行に進まない。モデルは選択したテストをすべて実行すると仮定する。

macOS arm64、Bun 1.5.0 で単独実行は28.56秒（1回、他の検査も並行）。日常の `check:affected` ではモデル変更時に対応するテストを選べるよう .rein.json に依存を指定し、毎回の静的検査には加えない。CI は既存の全件テストでこの履歴とモデル単体のサンプル検査を毎回実行する。2万例の履歴を実装と照合したわけではない。
