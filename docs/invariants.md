# rein の不変条件と検証範囲

1行ごとに src の実装、守る条件、確認手段を対応させる。同じ行のすべての関数を形式化したという意味ではない。Lean は抽象化した命題の証明、TLA は実装関数を呼ぶ有限状態探索、Quint は履歴モデル、Z3 は論理式の検査。右端は tests 下の実行例で、外部コマンドやファイルを扱う経路の一般証明にはならない。個々のモデルの仮定は [証明と実装の対応](proofs.md) に記載した。

## 実行経路

```mermaid
flowchart TD
  CLI[bin/rein] -->|setup| Setup[管理系を決定・導入・実行証跡を照合]
  CLI -->|affected| Collect[比較元と設定を確定・収集と分類]
  Collect --> Select{変更から quality を選択}
  Select -->|免除・対象なし| Skip[全件成功を更新しない]
  Select -->|全件・部分・再試行| Run[Bun 補完または Vitest 実行]
  Run --> Report{対象・件数・結果を照合}
  Report -->|失敗・不確定| Retry[保存条件に従い失敗・無効化・維持]
  Report -->|成功| Full{通常の全件か}
  Full -->|はい| Verify[保存順を再確認して全件成功を置換]
  Full -->|いいえ| Skip
  CLI -->|improve| Plan[変更前の入力と対照を確認]
  Plan --> Apply[編集・実行・根拠を照合]
  Apply -->|成功かつ編集が一致| Keep[採用]
  Apply -->|例外・失敗| Undo[競合を除き逆順に復元]
```

## 実装別の索引

| src のファイル名（.ts 省略） | 検査する契約 | 形式検証 | テスト例（.test.ts 省略） |
|---|---|---|---|
| agents | 旧指示の場所を通知し、利用者の指示を書き換えない | — | agents |
| ast-grep | 設定済みなら上書きせず、初期化時は既存 feedback の前に scan を置く | — | improve |
| batch-policy, bun-report, bun-execution, bun | 一部実行と全件を区別し、未読込だけを補完する。件数不一致を成功にしない | Lean Selection、TLA batch・bun-execution・audit | batch, results, recovery |
| bunfig, inspect, lockfiles | 最寄りの宣言とロックを照合し、管理系の矛盾を拒否。install 専用の設定を区別 | Lean Inputs | lockfiles, cli, config |
| changes, git | 比較元の明示指定を優先し、制御用環境変数を消費。改行を含むパスを NUL で分離 | Lean Inputs | changed, paths, subdirectory |
| classification, classification-policy | 収集と探索が一致し、quality と assurance は互いに素で和が全体 | Lean RuntimeContracts、TLA classification | cli, config |
| codex-hooks | プロジェクトとプラグイン由来のフック、許可状態、前後のイベントを区別 | — | codex-hooks |
| command, command-policy | 監視失敗、取消、時間切れ、通知済みの失敗を区別。シグナルを終了成功と混同しない | Lean RuntimeContracts、TLA command | command-result, command-interruption, closed-output |
| commit-hook, commit-target, reflog | 対象を確定できない場合の扱い、保存位置以後の commit、再検査と応答を区別 | Lean CommitGate、TLA reflog | commit-hook |
| config, values | 最上位の未知の設定を拒否し、相対パスの境界を検査。glob 配列の内容変更を反映 | — | config, paths, glob-reuse |
| edit-policy, improve-files | 失敗時は適用済みの編集のみを逆順に戻し、競合した内容や権限を保存 | Lean RuntimeContracts、TLA rollback | improve, recovery |
| faults, probe | 対照と注入後を区別し、比較条件の不一致や未観測を再検出扱いしない | — | improve |
| improve, improve-diagnose, local-lint | 別 PR の修正前後と許容例を要求し、同じ版の重なる範囲を重複利用しない | Lean Boundaries の区間部分 | diagnose-duplicate-source, diagnose-recount, improve |
| index | 対象の依存環境で API を実行し、空の再検査キーを拒否 | — | verify-mutation |
| installed, setup, setup-verification | 旧形式と証跡欠落を区別し、全証跡の実行環境のキーと値を照合 | TLA setup-verify | cli, standalone, update |
| local-controls, local-tests | 対照で検出できれば候補から除き、候補を削るたび先頭から再評価。開始前の検出を帰属させない | Lean Boundaries の停止性 | improve |
| measure, speed | 同じテスト名で前後を3組ずつ測り、必要なら6組で再判定。監査と検出維持も要求 | Lean Boundaries の速度条件 | improve |
| mutation-comparison, mutation-judgment, mutation-copy | 比較元と故障が対応し、対照が成功し検出根拠がある場合だけ確定 | Lean RuntimeContracts、TLA mutation・mutation-comparison | mutation, mutation-copy, verify-mutation |
| mutation-preload, mutator-vitest, mutator | 既定時間と個別指定を区別し、取消時の子プロセス処理の形が違えば警告 | Lean TestTimeout | bun-timeout, mutation-interruption, mutation-vitest |
| record-changes, record-modules | 入力の所有者と読取種別を記録し、構造変更が届く祖先一覧を無効化 | Lean Inputs・Records、Z3、TLA record-changes | file-reads, recording |
| record-lock, record-publication, records | 排他下で最新状態を統合し、成功と無効の重複を拒否。借用記録は競合時に採用しない | Z3、TLA concurrent-records・concurrent-verified・record-interruption | record-concurrency, record-safety |
| record-reuse, record-update | 基点と差分外の入力を照合し、失敗時は以前の入力も残す。audit では保存しない | Lean Records、Quint、TLA worktree・records・retry・record-update | worktree-records, records-history, records-model |
| runtime, verified | 通常の全件成功だけが全件確認を更新し、保存済みのパスが差分から消えれば免除を取り消す | Lean Boundaries・RuntimeContracts、TLA verified・verified-files・verification-save | changed, record-safety, entrypoints |
| selection, selection-policy | 全体変更や免除できない到達先不明の入力では全件に切り替える | Lean Selection、TLA selection | bun-selection, selection-properties |
| test-targets | 同じ識別子の参照先を重複探索しない | Lean ProjectTraversal | test-targets, typecheck |
| unread-inputs | 設定・既知のテスト・記録済みの入力を候補から除く | — | unread-inputs |
| verification, verification-policy, verification-versions | 編集間の包含と最終版の先頭一致を区別し、共同根拠が一部でも消えれば全体を除外 | Lean Verification、TLA verification | improve |
| vitest, vitest-graph, vitest-reach | import と記録の到達先を合わせ、記録の欠落を理由に必要なテストを省かない | TLA vitest-reach | vitest-selection, vitest-cache |
| vitest-policy, vitest-report | 通常実行は正の安全な整数で成功数が総数以下。故障確認は写し外の報告を拒否 | Lean Boundaries、TLA vitest | vitest-results, vitest-report, mutation-vitest |

## 証明の境界と反例

- [Boundaries.lean](../proofs/Boundaries.lean) の Diagnosis は1始まりの位置を辞書順で比較する。半開区間が重なることと共通点の存在を正しい区間で照合した。パスと版の同一性判定は実装側の前提。
- Control の順位は候補数 n、走査位置 i に対し n(n+1) + (n−i)（自然数の引き算）。1件削除して先頭に戻るか次へ進めば減少する。候補は重複せず、各観測が返ると仮定する。3件全部または A 単独でだけ検出できる場合、1件ずつ外す探索は3件で止まる。最小件数は保証しない。
- Speed は同じ単位の整数で整列した差分のモデル。3組なら全組で短縮、6組なら少なくとも5組で短縮し合計も正。差が −1, 2, 2, 2, 2, 3 でも採用できる。計測の再現性、浮動小数点の丸めや因果関係は証明しない。
- ReportCounts は件数を自然数に変換した後の命題。JSON の数値表現や丸めまで検証しない。小数、総数を超える成功数、安全な整数の上限超過は実装関数を TLA から呼んで検査する。
- 実際のプロセス終了、ファイル置換、時刻、Git の列挙、読取の捕捉はモデルの外部入力。観測の間に変更して復元された内容、消えた無効化の印、未知のシェル構文には一般保証がない。登録した契約以外の性質を自動的に発見する仕組みではない。

## 周辺ファイル

bin/rein の分岐と配布は entrypoints・distribution、hooks/hooks.json とプラグイン設定は commit-hook・codex-hooks・readme、skills の例は standalone・readme で確認する。scripts の検査器は check:static と check:proofs、モデルの故障検出は check:tla:mutation、ast-grep の規則は check で実行する。テスト支援コードは呼び出し元から実行される。これらの検査器自身、CI サービス、外部ツールの完全性は仮定する。

## 実装で再現した反例

| 暗黙に期待しがちな条件 | 最小例と判定 |
|---|---|
| 以前の全件成功と同じ値のパスだけが差分にあれば免除できる | 比較元は A=1, B=1。子プロセスで両方を読み、組合せ 2,1 だけ失敗する。両方を globalChanges に指定し 2,2 で全件成功後、B を戻す。修正前は通常実行がテストなしで終了0、監査は終了1。修正後は両方とも終了1。[VerifiedInputs](../proofs/Boundaries.lean) は保存済みの任意のキーが消えれば全パスで免除不能と証明する。差分に新規キーが増えるだけなら、従来のキーは照合できる。すべてのキーが残るときは引き続きパス別に内容を比較する。 |
| 他の worktree の失敗は常に手元より新しい | 失敗を借用し、別実行が手元で成功を保存し、借用側が未再実行のまま保存。以前は失敗に戻った。修正後は手元の成功を保つ。保存前の記録ファイルを外部から消す場合の反例は [記録の状態遷移](proofs.md#依存記録の状態遷移) を参照。 |
| Vitest の success が真なら件数も妥当 | 総数0.5、または総数2・成功3・skip許可を受理していた。いずれも修正後は拒否する。 |
| 以前のテストの全文が先頭に残れば検出力も残る | `n > 0` と `n >= 0` を識別するテストの変数を0で初期化し、登録後に `input = -1` を追記。body tests の履歴表示は killed を残すが、再検査では survived。既存の追記許容は履歴上の根拠であり、最終版での検出保証には使えない。 |
| local tests はすべての補助入力の変更を見つける | 変異検査のコールバック内で helper.ts を書き換えると通常は拒否する。assume-unchanged、skip-worktree の付いた補助ファイル、無視ファイルとそこへのリンクでは受理。結果生成は模擬し、Git とファイル操作は実物を使用。 |
| 受理した設定は必ず意図したパスに効く | `cfg//a.txt` は `cfg/a.txt` と一致しない。波括弧は選択肢に展開されず、`**/` は改行を含むディレクトリに一致しない。JSON の同名キーは後の値になり、dependencies の要素内の未知キーは捨てられる。これらは既存の解釈を維持。 |
