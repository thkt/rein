# 実行時の契約と反例

`src/` の 32 ファイルを、状態を変える処理とその入力に分けて読む。Lean はここに書いた前提のもとでモデルの性質を証明する。TypeScript からモデルへの変換は手作業で、OS、Git、ランナーの動作や外部入力の完全性は証明に含まない。Quint の試行回数と Lean の全称命題も区別する。

## 選択から記録まで

```mermaid
flowchart TD
  C["収集と探索が一致し、assurance は候補内"] --> Q["quality = 全候補 − assurance"]
  Q --> F{"REIN_FULL=1"}
  F -->|はい| A["all"]
  F -->|いいえ| R["入力の分類と到達先の照会"]
  R -->|全件理由あり| A
  R -->|理由なし・選択あり| S["some"]
  R -->|選択なし・免除あり| E["exempt · 実行なし"]
  R -->|選択も免除もなし| N["none · 非ゼロ終了"]
  A --> B["実行と報告の検査"]
  S --> B
  B -->|全件成功| V["verified.json に保存を試みる"]
  B -->|Bun の実行分| D["テストごとに依存記録を更新"]
```

図は [runtime.ts](../src/runtime.ts) の変更なし・候補なしの事前検査を通過した後を表す。変更なしでも Bun の失敗記録があれば再試行できる。明示的な全件指定では到達先の照会を行わない。

| 契約と限界 | 実装 | 根拠 |
| --- | --- | --- |
| 収集したテストは quality と assurance の片方だけに属する。重複と集合外の指定は分類で拒否する | [classification](../src/classification.ts)・[config](../src/config.ts) | [classification_partition](RuntimeContracts.lean) は assurance が部分集合であることを仮定。収集の完全性は対象外 |
| 全件理由は明示指定、依存記録の理由、未確認の全件入力や Vitest の削除、免除されない未到達変更。到達先があれば無視指定でも選択に使う | [selection](../src/selection.ts)・[changes](../src/changes.ts)・[git](../src/git.ts) | [selection_eq・all_iff・ignored_but_used](Selection.lean)。Git の差分とパス正規化は入力とする |
| 部分選択でも結果が全候補になる場合がある。選択数と候補数が同じだけでは全件確認の記録を更新できない | [runtime](../src/runtime.ts)・[verified](../src/verified.ts) | [selected_may_equal_all・full_success_only](Selection.lean)。再利用には版、比較元、基点、読取可能性、内容の一致が必要。[reuse_requires_all](RuntimeContracts.lean) |
| Vitest の成功時は選択集合 ⊆ 報告集合 ⊆ quality。部分選択で余分な quality が報告されてもよい | [vitest](../src/vitest.ts) | [completed_bounds・extra_quality_can_complete](RuntimeContracts.lean)。全件時だけ両端の一致から報告集合の一致を導ける |
| Bun の初回で除外された選択対象だけを補完する。失敗を確定できたテストでは既知の入力と今回の入力を合わせる | [bun](../src/bun.ts)・[bun-report](../src/bun-report.ts) | [success_state_eq](Selection.lean) と [supplemental_save](Records.lean)。不正な JUnit を成功とみなさないことは実装の検査に依存 |

**実装で再現した反例**　Git のルートにあるディレクトリ `␠pkg` の先頭を半角空白にすると、従来の `trim()` がその空白を消し、追跡済みの変更を package の外に分類した。`changed --git-root` は変更なしとして成功していた。現在は `--show-prefix` の出力の末尾だけを取り除く。ルート以外の prefix は `/` で終わるので、ディレクトリ名の空白は消えない。[GitPaths](Inputs.lean) と [生成 CLI の回帰テスト](../tests/subdirectory.test.ts) で確認する。Git ルート自体の末尾の空白や、文字列として復号できないパスはこの証明に含まない。

### 依存記録の更新

| そのファイルの状態 | 保存時の操作 |
| --- | --- |
| 対象外、または読み込まれず `keepPrevious` | 以前の値を維持 |
| 実行前の仮状態、全 skip、利用不能な結果などで `dropRecord` | 削除 |
| 入力と成否があり、結果が確定し、実行中の変更が見つからず、ハッシュを取得できた | 入力と成否で置換 |
| 入力はあるが確定・変更照合・ハッシュのいずれかに失敗 | 削除 |

[records.ts](../src/records.ts) の保存が呼ばれた場合の表。再試行が未確定なら [bun.ts](../src/bun.ts) が保存自体を見送る。記録の読取エラーで上書きを避ける場合もある。変更前後の値が同じでも途中に別の値を読める。例えば A → B → A は両端の照合だけでは分からない。

[Records.lean](Records.lean) の `SelectionSoundness` ではテスト数、ファイル数、内容の型を固定しない。

- **sound**　成功記録の入力がすべて一致すればそのテストは今も通ると仮定する。採用可能で差分に当たらず、失敗印もない記録だけで実行を省ける。このとき選んだテストが全て成功すれば全候補が通る。
- **no_waste**　成功時に選択分の記録がすべて書け、非選択分が保たれたなら、同じ内容で差分が空のとき依存記録に基づく再選択はない。強制実行は別に扱う。
- **no_loss**　選択分の記録が必ず残り、対象外を維持する場合に限る。上表の削除や書き込み失敗まで含む保証はない。

[Quint](../models/records.qnt) は 2 テスト、3 ファイル、各 3 値で編集・commit・検査を繰り返す。[テスト](../tests/records-model.test.ts) は最大 12 ステップを計 20,000 回試し、規則を変えた対照例でも検出を確認する。

[Recorder](Inputs.lean) は、同じ preload を重複なく最後に置き、他の引数の順序を保つことを示す。入力の同一性は「所有テスト、パス、種類」の組で決まる。同じ行を複数回読む場合と順序が変わる場合の集合は等しい。パスだけをキーにすると、同じファイルを読んだ別のテストを取りこぼす。記録器が全ての外部入力を観測できるとは仮定しない。

**実装で再現した反例**　[record-modules](../src/record-modules.ts) が読み取りを記録しても、従来の [stringRecord](../src/values.ts) は通常のオブジェクトに代入していた。名前が `__proto__` の文字列値は自身のプロパティにならず、[unread-inputs](../src/unread-inputs.ts) に未読として現れた。現在は `Object.fromEntries` で復元する。[回帰テスト](../tests/unread-inputs.test.ts) は生成版で読み取りから一覧までを通す。[missing_input_counterexample](Records.lean) は一般に入力漏れで選択の健全性を失えることを示す。このファイル名だけで実際に失敗を見逃したことまでは確認していない。

## 改善結果の帰属

[improve.ts](../src/improve.ts) の単位はモジュールと変異の鍵の組。成功した編集の履歴は鍵をまたいで共有する。`missedAt` は編集なしで観測できた直近の survived または uncovered の時点の編集数。

```mermaid
stateDiagram-v2
  [*] --> unknown
  unknown --> existing: 編集が一度もない時に検出
  unknown --> added: 編集して検出、または未検出の後に編集があり検出
  unknown --> unknown: 比較できない検出、未検出、エラー
  existing --> existing: 以後の全イベント
  added --> added: 再検出
  added --> unknown: 検出できなかった
```

[Verification.lean](Verification.lean) の `summary_step` は編集数と最後の未検出位置を「編集あり・未検出あり・その後の編集あり」に縮約する。`equivalent` は任意長のイベント列で旧フラグと新状態が一致することを示す。`never_both` により既存と追加の同時成立はない。証明対象は分類で、説明文や列挙順は実装比較で確認する。

**反例**　A が survived → B の編集で検出 → A が killed → A が error → A が編集なしで killed。最後の A は再び「埋めた壊し方」に入る。error は未検出の比較位置を更新しないため、最新の失敗後に必ず新しい編集があるとは言えない。代わりに編集なしの survived を挟むと未確認に戻る。前者は生成した CLI でも再現した。

## 実行と復旧

| 状態の境界 | 契約、反例、証明の前提 |
| --- | --- |
| [command](../src/command.ts) の起動 → 監視 → 終了報告 | [returns_iff](RuntimeContracts.lean) は起動・監視エラー、取消、時間切れ、失敗判定、必須報告の欠落がないときだけ通常復帰。取消と時間切れの重複は取消が優先。プロセス群が実際に消えることは OS に依存。シグナルと ps がともに EPERM なら警告だけで進むため、通常復帰でも消滅は保証できない。[検査](../tests/command-result.test.ts) |
| [mutator](../src/mutator.ts) → [mutation-copy](../src/mutation-copy.ts) | 子プロセス付きで生存または未到達の単独判定を写しで再検査。基準成功、時間内の通常の非ゼロ終了、失敗ファイルあり、コメントだけを足した対照の成功がそろえば killed。[killed_iff](RuntimeContracts.lean) は取消なし、基準の再利用が妥当との仮定。終了コードだけでは足りない |
| [vitest-report](../src/vitest-report.ts)・[mutator-vitest](../src/mutator-vitest.ts)・[mutation-preload](../src/mutation-preload.ts) | 失敗ファイルの抽出、設定の解決、子への preload 復元は外部契約。[TestTimeout](TestTimeout.lean) はプロセス、ファイル、テスト単位の時間設定を区別。ランナーの版ごとの挙動は結合テストで確認 |
| [improve-files](../src/improve-files.ts) の差分適用 → 検査 → 保持または逆順復元 | [kept_iff](RuntimeContracts.lean) は検査完了、内容不変、終了成功を要求。[rollback_any_prefix](RuntimeContracts.lean) は、外部変更と I/O エラーがなければ途中まで適用した任意件数の編集を逆順で戻せることを示す。復元時の内容が違えばそのファイルには触れない。比較と書き込みの間の競合は対象外 |
| [mutation](../src/mutation.ts)・[improve-pr](../src/improve-pr.ts) の再開記録 → commit → push → draft | [publish_iff](RuntimeContracts.lean) は要求、tree、index、commit、作業状態の検査を通過し、同名のリモートブランチが別 commit を指さない場合に限る。同じ commit なら再 push しない。PR の照合と通信結果は別途確認 |
| [commit-hook](../src/commit-hook.ts) の事前検査 → reflog 読取 → 事後検査 | [CommitGate](CommitGate.lean) は重複項目で古い一致を使う理由、並行時の再検査、指紋一致による省略を扱う。`shared_output_eq` は両ホストの前後の出力が旧規則と一致することを示す。agy の事後で result がなければ失敗だけを返し、通知だけなら空オブジェクト |
| [setup](../src/setup.ts)・[installed](../src/installed.ts) の配置計画 → 書込 | [overwrite_iff・conflict_blocks_all](RuntimeContracts.lean) は既存内容と異なるファイルを上書きできるのは更新時で、未変更かつ新しい版を壊さない場合だけとする。配置途中の I/O 失敗の原子性は保証しない |
| [test-targets](../src/test-targets.ts) の参照探索 | [set_iteration_eq_queue](ProjectTraversal.lean) は有限な対象集合を前提に、重複を挿入時に除く Set と取り出し時に除くキューの問い合わせ順が一致することを示す。際限なく新しいパスを返す参照列では停止しない |
| [inspect](../src/inspect.ts)・[lockfiles](../src/lockfiles.ts)・[bunfig](../src/bunfig.ts)・[agents](../src/agents.ts) | [Discovery](Inputs.lean) は空の階層の読み飛ばし、最寄りの lockfile の優先、宣言の競合、install セクション内外の区別を扱う。ファイル探索、TOML の字句解析、旧指示を変更せず報告する処理は Lean の対象外。[導入テスト](../tests) で確認する |

## 再検査

`91a4e69` から実装の TypeScript は 7,417 行から 7,337 行に減少した。追跡対象の TypeScript 全体では、回帰テスト 29 行を含め 27,064 行から 27,013 行に減少した。生成した JavaScript と Lean はこの行数に含めない。

```sh
git diff --numstat 91a4e69 -- '*.ts'
bun run check
for file in proofs/*.lean; do
  lean +leanprover/lean4:v4.36.0 -DwarningAsError=true "$file" || exit 1
done
```

変更前の `91a4e69` と同じ入力で照合した範囲は、選択結果と理由の 65,536 ケース、7 種類のイベントを 0〜6 個並べた 137,257 履歴の報告本文、ホスト・前後・結果・失敗・通知を組み合わせた 144 ケースの出力バイト列、3 頂点の有向グラフ 512 通りと開始集合 8 通りを組み合わせた 4,096 ケースの tsconfig 探索順。探索順の比較ではファイル解決と参照先の問い合わせを固定した。有限比較はモデルと実装の完全な同値証明ではない。
