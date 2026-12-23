# モデルの結論を実装に当てはめる条件

[実行経路と反例](invariants.md) から各経路の不変条件と反例を確認できる。

## 検証の分担

| 対象 | 一般的な性質・比較用の期待値 | 実装の検査 |
| --- | --- | --- |
| テスト選択 | Lean の Quality が全件・部分・免除・対象なしの期待値を出す | [64通りの照合](../scripts/check-selection.ts)は `check:proofs` で selectQuality を呼ぶ。TLA-ts は変更1件の理由と全件への切り替え、Bun の補完、Vitest の到達先を調べる。複数の変更とパスの組み合わせは [fast-check](../tests/selection-properties.test.ts) で生成する。 |
| 依存記録 | Lean で入力の記録と保存を仮定し、選択の安全性、不要な再実行の回避、記録の保持を証明する | TLA-ts は候補選択、入力別の保存条件、再試行時の保存可否を担当する。[Git と Bun の履歴テスト](../tests/records-history.test.ts) は編集・検査・commit の固定23操作で選択、失敗、保存内容を照合する。任意の操作列は探索しない。 |
| 故障の検出 | Lean で任意の履歴から最終版に残る根拠を絞り込み、160通りの履歴を実装と照合する | TLA-ts は既存検出の扱い、2ファイルの根拠の取り消し、前回検出した故障の比較を調べる。実際の変異実行と報告の読み取りは Bun Test で確認する。 |

同じ判定を複数のモデルから呼ぶ場合、単体の条件は一つのモデルで検査し、ほかのモデルでは前後の操作と組み合わせた結果を確認する。例えば `shouldSaveRecords` の真偽は retry、保存する個々の入力の妥当性は record-update、監査でのファイルの網羅性は audit が担当する。

## Lean のモデルと実装の対応

基準は 5f6079c。Lean が検査するのは定義した入力と遷移についての命題。TypeScript がその入力を漏れなく作るか、外部コマンドが想定どおり動くかは下表のテストで別に調べる。実装名は src/ 以下、テスト名は tests/ 以下の .test.ts を省略した。

| proofs/ のファイルとモデル | 実装の対応先 | 仮定と保証 | 対象外 | 確認用テスト |
|---|---|---|---|---|
| Inputs / GitPaths | git.ts の prefixOf, nulSeparated, gitDirectory | 所定の終端文字で区切れば先頭の空白や内部の改行を区別できる | バイト列の文字変換 | paths, subdirectory |
| Inputs / Discovery | nearestLockfiles, detectPackageManager, bunfigHasSettingsOutsideInstall | 階層、宣言、節を正しく分類したとき最寄りを優先し、矛盾する管理系を一意としない。install 節だけの設定を区別する | TOML 全構文と探索時の権限 | config, cli |
| Inputs / Recorder | record-modules.ts の recorderEnv, recordLine, readRecords | オプションをトークン化済みなら preload の追加は冪等。所有者を含む入力集合は重複や順序に依存しない | 全プロセスの読取捕捉 | recording, file-reads |
| ProjectTraversal | test-targets.ts の tscProjects, referencedProjects | 同じ識別子と参照順なら Set への追加順で各プロジェクトを一度だけ問い合わせる | 無限に新しい参照が来る場合の停止、tsc の出力 | test-targets, typecheck |
| Records / DependencyRecords | batchRecorder, openRecords, saveRecordFile | 実行、失敗、記録済みの集合を与えたとき更新と削除は重ならず、補足保存で対象を上書きする | 書込みの原子性 | recording, record-safety |
| Records / DirectoryIndex | record-changes.ts の changedDuringRun（affectedAncestors） | 祖先について閉じた印に経路を加えても閉性を保つ | 実際の列挙漏れや symlink 解決 | file-reads |
| Records / SelectionSoundness | openRecords, selectBunQuality | 必要な入力が記録され、証明書が正しいときだけ再利用による省略が安全。missing_input_counterexample は入力漏れの反例 | 未観測の依存、非決定性 | selection-properties, worktree-records |
| Selection / BunSelection, TransposeReads | selectionReasons, selectBunQuality | 明示入力と読取関係を固定すれば追加の冪等性と転置前後の選択一致が成り立つ | 関係そのものの正しさ、実時間 | bun-selection, selection-properties |
| Selection / BunBatch, Quality | readBunReport, runBunTests, selectQuality | 報告と選択理由を正しく分類すれば成功判定と全件への切替条件を区別できる | JUnit 解析と実際のテスト網羅性 | batch, results, bun-selection |
| TestTimeout | mutator.ts の bunTestEnvironment, mutation-copy.ts の bunDefaultTimeoutMs, tests/support/default-timeout.ts の useDefaultTimeout | Bun の既定値と優先順を仮定。変異実行の既定値は3倍でも個別・ファイル指定が優先 | Bun の将来の仕様、実際の経過時間 | bun-timeout |
| RuntimeContracts / quality, reason, verified, VerifiedRun | classification, runAffected, openRecords, openVerified | 分類集合と比較元・入力ハッシュを与えると完了範囲、再利用条件、最後の全件成功の保存を追える | 観測間に変更して元に戻す操作 | changed, record-safety, worktree-records |
| RuntimeContracts / complete, judge | commandResult, mutation-copy.ts の judgeInCopy（呼出元は copyVerdict） | 中断、時間切れ、対照実行と検出根拠を区別する。非ゼロ終了だけでは検出としない | OS の信号配送、故障の妥当性 | command-result, mutation, verify-mutation |
| RuntimeContracts / finish, EditTransaction | improve-files.ts の withEdits, restore | 読み取った内容が一致するときの復元を扱い、競合時は他の編集を残す | 読取と書込の間の競合 | improve, recovery |
| RuntimeContracts / RecordsInput | readDependencyRecords, saveRecordFile | キーをデータとして扱うと書いた値と他のキーを保てる | 壊れたファイルや I/O 失敗 | record-safety, recording |
| RuntimeContracts / HookDispatch と別ファイル CommitGate | commitTarget, inspectHook, inspectWorktree, entriesAfter, newCommits, checkAfterCommit, frontOutput, backOutput | 下記の条件で走査、再検査、ホスト別の応答を扱う | シェルの完全な解釈、ホストが応答を利用するか | commit-hook |

## TLA-ts で実装の判定関数を検査する

`bun run check:tla` は [TLA-ts](https://www.tla-ts.com/blog) で `models/*.tla.ts` を検査する。各モデルは実装から関数を読み込み、下表の範囲で到達できる状態を調べる。呼び出し側が実際のファイルや Git の情報から正しい引数を作るかは、結合テストで別に確認する。

| モデルと実装 | 入力と検査する性質 | 対象外と確認先 |
|---|---|---|
| [テスト分類](../models/classification.tla.ts) · [判定](../src/classification-policy.ts) | 探索結果1〜2件。収集結果の順序が違っても、quality と assurance が重ならず合計で収集結果と一致する。収集結果の過不足や重複、assurance の重複、集合外の assurance や依存対応を拒否する。 | 探索結果自体は重複なしとする。glob、収集コマンド、設定の読み取りは [cli](../tests/cli.test.ts)、config |
| [故障の検出維持](../models/mutation-comparison.tla.ts) · [比較](../src/mutation-comparison.ts) | 以前検出した2件を逆順で受け取る。Killed だけを再検出、子プロセスの可能性がない Survived と NoCoverage だけを見逃し、それ以外は判定不能とする。ソース・範囲・置換・規則の不一致、鍵の欠落や重複は比較を拒否する。 | 同一ファイルの報告で、子プロセスの可能性は1件目で変える。比較元の選別、報告の解析、終了コードは [mutation](../tests/mutation.test.ts) |
| [Bun の監査](../models/audit.tla.ts) · [追加実行](../src/bun-execution.ts) | quality 2件。候補外、未読込、成功、失敗、全件 skip を組み合わせ、通常実行・補完・監査で各ファイルをちょうど一度ずつ対象にする。 | 実行結果を取得でき、補完が成功する場合を扱う。skip も実行対象に数える。各テストの成功は保証しない。実際の起動、選択外の失敗通知、保存の有無は [recovery](../tests/recovery.test.ts) |
| [テスト選択](../models/selection.tla.ts) · [判定](../src/selection-policy.ts) | quality に届かなかった変更1件。全体に影響する変更、Vitest の削除と現存、Bun の通常変更を区別する。未確認の全体変更や免除のない削除、記録による全件指定、免除できない到達先不明の変更で全件に切り替える。追跡済みと未追跡の両方を調べる。 | 依存先の探索、複数変更の集計、実行ファイルの一覧は selection-properties、bun-selection、vitest-selection |
| [Bun の補完実行](../models/bun-execution.tla.ts) · [実行計画](../src/bun-execution.ts) | quality 3件。部分選択時は `--changed` の実行結果を [fileUpdate](../src/record-update.ts) に渡す。選択済みで未実行のテストだけを補完し、すでに実行したものは重ねて選ばない。全件選択と再試行では対象を直接実行する。 | 選択集合と Bun が実行した集合は代表例を与える。最初の実行が正常に完了した場合を扱う。実際の起動と JUnit の読み取りは [batch](../tests/batch.test.ts)、results |
| [Vitest の依存関係](../models/vitest-reach.tla.ts) · [到達先の統合](../src/vitest-reach.ts) | quality 2件と assurance 1件。import、依存記録、記録のない quality、対象外のディレクトリから届く quality を合わせる。どの入力でもグラフに現れる assurance だけでは、変更を検査から除外する根拠にしない。 | Vitest への問い合わせ、パスの正規化、全件への切り替えは [vitest-selection](../tests/vitest-selection.test.ts)。対象外のディレクトリからの到達例は import に限定し、実際の接続は [subdirectory](../tests/subdirectory.test.ts) で確認する。複数の assurance が混在する場合は vitest-selection で確認する。 |
| [失敗後の再試行](../models/retry.tla.ts) · [記録の更新](../src/record-update.ts) | quality 2件で通常実行・再試行・audit を繰り返し、失敗の印から次回の実行対象を決める。失敗したときは以前の入力も残す。通常実行と結果が確定した再試行だけで保存処理に進む。結果未確定の再試行、audit、再試行を兼ねる audit は保存せず失敗の印を変えない。通常実行で結果が未確定なら更新対象の失敗の印を消す。 | 入力が安定し照合できる場合を扱う。記録なしと成功記録は区別しない。未確定の記録を採用しないことは [record-update](../models/record-update.tla.ts) で確認する。変更なしでの再試行の開始条件、報告の欠落、全件 skip、実ファイルへの保存は [recovery](../tests/recovery.test.ts)、results、record-safety |
| [依存記録の同時保存](../models/concurrent-records.tla.ts) · [統合](../src/record-publication.ts) | 2テスト。開始時と保存時の記録を、なし・成功・失敗2回・無効化2回で表す。別ファイルの更新を保ち、同じテストの競合では新しい失敗を残す。借用した失敗は、競合した手元の結果に優先しない。読み込み例外などで結果が確定しなければ、並行した成功より無効化を優先する。 | 保存時の読み直しと統合は排他下で行うと仮定。CLI を重ねる例と2プロセスの同時保存は [record-concurrency](../tests/record-concurrency.test.ts) |
| [全件成功の並行保存](../models/concurrent-verified.tla.ts) · [順序判定](../src/record-publication.ts) | 2実行の保存順の確保、置換、中断を並べ替える。新しい実行が保存順を確保したら古い実行は置換できない。 | 番号の発行と各排他区間を分割不能と仮定。SQLite のロックとファイルの置換は [record-lock](../src/record-lock.ts)、record-concurrency |
| [記録保存の中断](../models/record-interruption.tla.ts) · [置換](../src/record-publication.ts) | 保存先3状態と一時ファイルの有無。書き込み中・置換直前・直後の例外で、旧版か新版だけが残り再保存できる。 | 例外では finally が動く。SIGKILL は record-concurrency で両方の JSON の置換前後を検査する。停電時の永続性は対象外。 |
| [worktree 間の再利用](../models/worktree.tla.ts) · [候補選択](../src/record-reuse.ts) | 1テスト、手元と別の worktree 2つ。記録ファイルがない場合か、手元の成功記録の basis が古い場合だけ他を探す。手元の失敗を他の成功で補わない。差分内外の入力を区別して最初に使える候補を選び、候補なしと再利用不可を区別する。 | 各記録の状態を入力とする。worktree の列挙、パスの変換、失敗後の再実行は [worktree-records](../tests/worktree-records.test.ts)、recovery |
| [実行中の変更](../models/record-changes.tla.ts) · [変更検出](../src/record-changes.ts) | 直下と入れ子の2ファイルについて、前後の記録なし・削除済み・内容2種を比較する。追加・削除でパッケージ外も含む祖先の通常一覧と再帰一覧を無効にする。内容だけの変更はファイルの読取に反映し、一覧を無効にしない。変更した入力を含む保存候補は [checkedEntry](../src/record-update.ts) が拒否する。 | 親ディレクトリの関係は固定。Git の変更パスだけでは親自体の増減を区別できず、一覧が変わらなくても無効にする場合がある。実際の追加・削除は [file-reads](../tests/file-reads.test.ts)、外側の祖先は [record-safety](../tests/record-safety.test.ts)。前後の観測の間に変更して元に戻した場合や、Git に現れない空ディレクトリだけを実行中に追加・削除した場合は対象外。 |
| [全件成功のファイル別照合](../models/verified-files.tla.ts) · [保存と照合](../src/verified.ts) | 2ファイルの保存時と現在の状態を各5通りとする。保存済みの全キーが現在も読取可能な差分に残り、basis が一致し、同じパスで同じ内容またはともに削除済みの場合だけ確認済みにする。記録なしと読取不能は免除しない。 | 比較元と形式は固定。実ファイルの変更・復元、循環 symlink での読取失敗は [record-safety](../tests/record-safety.test.ts)。比較元と形式は verified モデルで確認する。 |
| [依存記録](../models/records.tla.ts) · [判定](../src/record-reuse.ts) | 実行条件の要約値（basis）と入力2件。basis が一致し、差分外の入力がすべて読めて保存時と一致する場合だけ候補を使う。差分内の入力はテスト選択側で扱う。 | 入力の記録漏れ、候補の探索順、実際のハッシュ計算は selection-fault、record-safety、worktree-records |
| [編集の復元](../models/rollback.tla.ts) · [判定](../src/edit-policy.ts) | 1ファイルの作成・変更・削除後に、外部編集や削除を挟む。例外または終了コード1なら適用後の内容と一致する場合だけ元に戻す。終了コード0・未設定では変更を残す。外部編集で内容が変わったときは上書きしない。 | 複数ファイルの復元順、競合の通知、権限やパスの検査は improve、recovery。内容確認と書き込みの間の競合は保証しない |
| [Bun の実行結果](../models/batch.tla.ts) · [判定](../src/batch-policy.ts) | 候補2件。終了0では、JUnit に載ったファイルと読込記録の集合が一致し、通常実行では候補がすべて揃うことを要求する。`--changed` で JUnit がないときは終了0・読込0件・対象なしの通知が揃った場合だけ空の結果を認める。非ゼロ終了では失敗の根拠がある報告を区別する。 | 候補外ファイルは判定前に [readBunReport](../src/bun-report.ts) が拒否する。JUnit の解析、候補外の拒否、全件 skip の扱い、通知の文字列は [results](../tests/results.test.ts)、batch |
| [Vitest の実行結果](../models/vitest.tla.ts) · [判定](../src/vitest-policy.ts) | quality 2件から1〜2件を選ぶ。選択したファイルがすべて報告され、候補外が混じらないことを要求する。成功件数が0なら skip 許可時も拒否する。成功と skip の混在、欠落、文字列、小数、総数を超える成功数、安全な整数の上限超過も調べる。 | Vitest の起動、JSON の解析、ファイル名の正規化は [vitest-results](../tests/vitest-results.test.ts)、vitest-selection。終了0で success が false の報告と候補外ファイルの混入は判定関数のみ検査する。 |
| [子プロセスの終了](../models/command.tla.ts) · [判定](../src/command-policy.ts) | 終了コード0・1・79と信号4種。監視失敗を優先し、取消を時間切れとして扱わない。失敗を許容する場合も SIGINT・SIGTERM・SIGHUP は取消として扱う。監視経由の79は診断済みとする。 | 起動エラー、実際の信号配送、監視プロセスからの終了報告の受信は [command-result](../tests/command-result.test.ts)、command-interruption。終了報告が届かない場合の拒否は未確認。 |
| [setup verify](../models/setup-verify.tla.ts) · [照合](../src/setup-verification.ts) | 1つの script の実行記録を0〜2件とする。旧方式の記録がなく、現行の記録が1件以上あり、すべての Rein と Bun のパス・Bun の版が一致するときだけ受理する。項目の欠落、余分な項目、異なるキーも拒否する。 | script の終了コード、対象 package と操作に対応する記録の探索、実ファイルの読み取りは [cli](../tests/cli.test.ts) |
| [依存記録の更新](../models/record-update.tla.ts) · [判定](../src/record-update.ts) | 入力2件。実行結果が確定し、変更を確認でき、両入力が変わらず、ハッシュを読めて追加の照合も通る場合だけ新しい記録を採用する。失敗が確定した場合は失敗の印を保つ。 | 変更の検出、以前の記録を残すか削除するかの指定、実ファイルへの書き込みは recording、record-safety、file-reads |
| [全件成功の保存](../models/verification-save.tla.ts) · [判定](../src/verified.ts) | 記録なしから2種類の版で実行を繰り返す。audit 以外の全件成功だけで記録を更新し、明示的な全件指定があるときだけ実行確認も返す。部分実行や免除では以前の記録を残す。比較元を固定し、実行後の basis が最後に全件成功を記録した版と一致するときだけ再利用できる。 | 失敗時は例外で保存判定に到達しないため、実際に記録が残ることを [record-safety](../tests/record-safety.test.ts) で確認する。実行確認の受け渡しは entrypoints、cli |
| [全件成功記録の照合](../models/verified.tla.ts) · [判定](../src/verified.ts) | 保存時と現在の比較元 commit、basis を各2値、形式を0・1・2とする。現行の形式で比較元と basis が両方一致する場合だけファイル別の照合に進む。 | basis の生成、ファイル別の照合は selection-properties、record-safety、worktree-records |
| [故障の検出判定](../models/mutation.tla.ts) · [判定](../src/mutation-judgment.ts) | 故障版と対照実行は終了コード0・1・2、信号終了、時間切れ、時間切れと終了コード0の併発の6通り。報告は読取不能、失敗ファイルが0・1・2件の4通り。故障版が信号や時間切れを伴わず非ゼロで終了し、失敗ファイルがあり、対照実行が成功した場合だけ killed とする。 | 通常版の事前確認は成功済みと仮定。プロセス監視、報告の解析、対照実行に渡すファイルは mutation-copy、mutation、mutation-interruption |
| [検出履歴](../models/verification.tla.ts) · [判定](../src/verification-policy.ts) | 1件の故障に対し、見逃し・検出・編集の取り消しを繰り返す。既存の検出と判定する条件を調べる。根拠となる1〜2ファイルのうち1つでも版が残らなければ、改善したファイルを一切報告しない。 | 版の一致は記号で表す。実際の内容の照合、別の故障からの版の引き継ぎ、再検査での根拠の選び直しは improve と下記の Lean との照合で確認する。 |
| [commit hook](../models/reflog.tla.ts) · [走査](../src/reflog.ts) | 古い順に並べた3件の reflog で保存位置より後の commit を順に抽出し、reset を除く。SHA・selector・操作のいずれかが異なり保存位置を見つけられなければ全体を読む。同じ項目が重複すれば最初の一致から再開する。 | 初回のカーソル作成、Git 出力の解析、カーソルの永続化、実際の検査の起動は commit-hook。消えた commit の復元は対象外。 |

## TLA-ts モデルの故障検出

CI の proofs ジョブでは `bun run check:tla:mutation` で全25モデルの正常確認と故障検出をまとめて実行する。[故障一覧](../scripts/tla-faults.ts) に定めた67件を調べる。例えば、再試行でテストが失敗したときに以前の入力を捨てる故障は `preserveInputs`、読み込みを確認できた新規テストに結果の報告がないとき、失敗記録を破棄する故障は `missingResult` で検出する。

[検査スクリプト](../scripts/check-tla-mutation.ts) はモデルごとに一時ディレクトリへモデルと実装をコピーし、最大3モデルを並列に調べる。無変更で探索が成功した後、毎回元の実装の1箇所だけを変える。終了コード12で、指定した不変条件の違反が初期状態かその後の遷移で報告された場合だけ検出とする。

並行保存で1つ前の番号による上書きを許すと、保存前に `eligibleWriterCanFinish` が違反を報告する。この故障だけは `-continue` で探索を続け、実際に古い結果が新しい結果を上書きして `newestPublishedWins` も違反を報告することを確認する。

モデルと故障一覧の不一致、故障の未登録、置換対象の欠落や重複、構文エラー、別の不変条件だけの違反、見逃しは検査を失敗させる。モデルを追加したら故障と期待する不変条件を登録し、実装の書き方を変えたら置換箇所を見直す。通常の `mutator` は Bun Test や Vitest の検出力を調べる。ここで確認できるのは、指定した故障に対する各モデルの検出力に限る。

## 依存記録の状態遷移

[読み込み](../src/records.ts)で、同じテストが `tests` と `invalidated` の両方にあるファイルは全体を拒否する。以前は正常な記録に無効化の印を足すと、そのテストを省略できた。[回帰テスト](../tests/record-safety.test.ts)では実行した3件のうち B に印を足し、A と C だけに絞られず B も実行することを確認する。

```mermaid
flowchart TD
  R[記録を読む] -->|形式不正・同じキーが両方にある| X[全件実行の理由にする]
  R -->|正常| S[キーごとに 未記録・成功・失敗・無効 のいずれか]
  S --> L[保存時にロック内で最新状態を読む]
  L -->|更新なし| K[最新を維持]
  L -->|成功候補| C{開始時と同じか}
  C -->|はい| P[成功・印を消す]
  C -->|いいえ| K
  L -->|借用候補・競合あり| K
  L -->|今回の失敗または競合のない借用失敗| F[失敗・印を消す]
  L -->|破棄| D{開始後に変わった失敗か}
  D -->|はい| K
  D -->|いいえ| I[記録を消し無効化の印を付ける]
```

[Z3 のモデル](../proofs/RecordPublication.smt2)は [mergeRecords](../src/record-publication.ts) の処理を任意の1キーに射影する。空のマップは排他的で、読み込み時にも排他性を検査する。更新対象以外は維持され、各更新が排他性を保つため、任意の有限回の更新後も排他的になる。識別子の比較結果は真偽値で与える。JSON の解析や実際の保存順は証明の対象外。実装との対応は [並行保存モデル](../models/concurrent-records.tla.ts)と結合テストで別に調べる。

`z3 proofs/RecordPublication.smt2` の出力を上から順に読む。

| 結果 | 検査した命題・反例 |
|---|---|
| sat | 読み込み検査を外すと、別キーの更新後も重複が残る。 |
| unsat | 排他的な状態から1回の統合で重複を作れない。 |
| unsat | 更新なしで状態が変わる、競合した失敗が成功・無効になる、今回の失敗候補が失敗にならない、競合した成功候補が最新状態を変える、のいずれも起こらない。 |
| sat | 未記録で開始し、別実行の無効化後に印が消失すると、未記録に戻り遅れた成功を採用できる。消失後の状態を入力とした反例で、消失そのものをモデルは生成しない。 |
| unsat | 借用した失敗は競合時に最新の記録や無効化の印を変更できない。修正前は失敗の出所を区別せず、手元の成功を上書きできた。 |
| unsat | [変更検出](../src/record-changes.ts)の旧実装と新実装で、変更集合への所属が異なるキーはない。マップにキーがない状態と値が `missing` の状態を区別する。祖先への伝播は TLA-ts で検査する。 |

保存時に借用したオブジェクトと同じ参照が残っていれば借用とみなす。今回の観測から生成した候補は新しいオブジェクトになる。この対応は [実際の worktree を使ったテスト](../tests/record-concurrency.test.ts) で確認する。

## 同時保存と中断の境界

- [依存記録の保存](../src/records.ts) は更新候補を準備した後、SQLite の即時トランザクション内で最新の JSON を読み、統合して置き換える。入力のハッシュ計算やテストの実行は排他区間に含めない。失敗には毎回異なる識別子を付ける。同じ入力での再失敗と前の失敗を区別するためで、入力の照合には使わない。
- 読み込み例外などで記録を破棄するときは、元の記録がない場合も `invalidated` にファイル別の識別子を残す。印が残る間、これを観測せずに始まった実行の成功は採用しない。ファイル削除や不正な記録の再構築などで印を失うと、この保証も失う。借用を含め、そのファイルの成功または失敗を採用すると印を消す。無効化は失敗の確定とは異なり、差分なしで再試行する根拠にはしない。
- [保存順の管理](../src/record-lock.ts) は全件確認用の入力を読む前に番号を発行する。全件成功時には保存する番号を先に確定し、次の排他区間で番号を再確認してから JSON を置き換える。間で強制終了すると以前の JSON が残り、より古い番号の保存も見送る。部分実行やテスト失敗では番号を発行しても保存順は確定しない。audit では発行しない。
- 排他待ちには10秒の上限を設定する。依存記録の保存エラーは検査を失敗させ、全件確認の記録だけを保存できなければ警告を出す。SQLite が破損を報告した場合は退避手順を示す。整合性の全件検査は行わないため、部分実行で使わない領域の破損には警告が出ないことがある。SQLite のファイルロックと同一ディレクトリの rename が有効で、全実行が同じ管理ファイルを使うことを仮定する。2つの JSON は個別に置き換えるため、両方をまとめた原子性は保証しない。

## 通知がなくても成功とは限らない

1. commit-target.ts の commitTarget が解釈したディレクトリを worktreeOf で解決する。直接の commit と認識した場合に事前検査する。解釈できない間接実行まで常に事前に止める保証はない。
2. 事後走査にはセッションが必要。セッションと作業ツリーごとの cursor がなければ現在の末尾を記録し、過去分を検査せず判定不能を通知する。既存の cursor が壊れていれば事前の成功を使わず、全有効パッケージを検査する。呼び出し ID による作業場所の対応付けと複数の通知の集約は commit-hook の実 Git テストで確認する。追記だけの履歴と正しい開始位置なら順に一度ずつ走査できる。同一項目が複数ある場合は古い一致から読むため再検査があり得る。保存位置が消えた場合、entriesAfter が返す履歴全体を新規とは扱わない。残った唯一の commit 項目が HEAD を指し、その第一親が保存済み SHA と一致する場合だけ検査し、それ以外は比較不能を通知して末尾から追跡を再開する。消えた commit の復元は保証しない。
3. targets は追跡済みまたは無視されていない未追跡の設定が存在し、check:feedback がある場所に限る。commitHook が false なら除外する。事前は変更のある場所、事後は commit が触れた場所か変更の残る場所が対象。変更パスを取得できなければ候補を絞らない。検査するのはその時の作業ツリー。
4. fingerprint は Git が列挙した通常ファイルのパス・内容・実行ビット、シンボリックリンクのパスとリンク先のバイト列を使う。環境変数、親の作業ツリーで無視された未追跡ファイル、外部リンク先の内容は含まない。事後には commit と index の差がないことを確認し、commit の全ファイルの Git モードと blob ID を作業ツリーと照合する。削除されたパスにファイルが残っている場合も再検査する。実装は同一ホスト・セッション・作業ツリー・呼び出し ID・コマンドの成功を一度だけ照合する。事前の走査位置が履歴の末尾と一致し、通常の commit が1件だけ増え、指紋が一致した場所に限って再検査を省く。呼び出し ID の一意性と事前・事後の対応はホストに依存する。commit-hook の「事前検査後に環境変数」で、同じ commit に対して一方は無通知、事前の指紋を持たない別セッションは失敗を報告する。
   初期化済みの submodule は事前に親の index、事後に親の commit の gitlink と子の HEAD を照合する。子の Git status がクリーンでも、追跡ファイルを子の commit と照合し、無視ファイルも含む内容とモードを比較する。子のルートの `.git` 内部は走査しない。リンク、特殊ファイル、入れ子のリポジトリ、比較不能な入力があれば再検査する。これらは実装と回帰テストで確認する条件で、Lean の証明範囲には含まれない。
5. silent_commit_passes はcommit を観測済みで、検査結果 ok が指紋だけで決まるという仮定を置く。環境変数に依存する例はこの仮定を満たさない。応答の定理は Claude と agy の分岐を扱う。Codex への一般化や、事後に commit が取り消されることは含まない。

## 再検査

CI と同じ検査には elan を用意し、`bun run check:proofs` を実行する。[実行スクリプト](../scripts/check-proofs.ts) は Lean 4.36.0 で各ファイルを一度ずつ検査し、Selection と Verification は `--run` の出力を TypeScript と照合する。
