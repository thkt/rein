# improve の手順で確認できること

入口と記録は src/improve.ts。保証はそのコマンドに渡した入力に限る。CLI の外での編集、コマンドの省略、入力の捏造は防げない。

| 経路と区分 | 実行箇所 | 通す例と拒む例、または判断の根拠 | 迂回できる経路・限界 |
|---|---|---|---|
| local tests・既存 | localPlan, scanModules | mutation と feedback が接続済みならセッションを発行。未接続なら開始しない。scan の未完了は結果と分ける | scan せず個別の verify も呼べる。全モジュールの網羅は保証しない |
| local tests・今回自動化 | verifyMutation, evidenceEntries, testSnapshot | 同一セッション、モジュール、鍵の最新記録が編集なしで観測した survived または uncovered で、変更テストの記録が同じなら差分を試す。未記録、検出済み、観測不能、時間切れ、別版なら適用前に拒む | セッションなしの旧 verify は対象外。HEAD から追加・変更したテストの内容を比較し、削除、HEAD 自体、製品、外部入力は含めない |
| local tests・既存 | improve-files.ts の withEdits と improve.ts の verificationSections, retainedEvidence | 検出しなければ編集を戻す。取り消したテストを最終報告の根拠にしない | 競合時に上書きできない。別の鍵の再検査や最終 feedback を省くことはできる |
| local tests・判断 | additionalFaultSteps, faults.ts の checkFaults | 仕様から期待値を決め、間接利用も調べて追加故障を設計する。置換不能や観測不足は未確認 | 指定外のテストや別の故障を CLI は推定しない |
| speed・既存 | speedPlan, measure.ts の measure, mutation-copy.ts の projectCopies | Bun と必要な scripts を確認。毎回別のコピーで新旧を計6回測り、テスト名の違い、失敗、skip を拒む。成功・失敗ともコピーを片付ける | 直接 bun test を実行した場合は対象外。強制終了時の残留やテスト自身が作る資源の解放は別途確認する |
| speed・今回自動化 | improve の measure, fileOutsideCheckout | checkout 外の退避版を受け付け、内側のファイルは実体パスで拒む | 外にあるファイルが本当に編集前の版かは判断できない |
| speed・判断 | speedPlan, probe, checkFaults | 負荷と上限を示して並列化の許可を得る。独立した2組なら片方を失敗させ、両方の終了時点で各一時領域が消えたかをテスト側で確認する。短縮と検出力を基に採否を決める | measure の単独実行や失敗名の一致だけでは並列処理の後片付けを証明できない |
| local lint・既存 | countFindings, improve-diagnose.ts の diagnose | 異なる2 PR から規則候補。同じ PR の重複は1件。未収集の番号は拒み、誤検知や不明は保留 | 提出した原典と実際の実行内容の一致は自己申告 |
| local lint・既存 | applyLint, withEdits | 指定検査と feedback を通した差分を残し、失敗なら競合しない変更を戻す | diagnose を経ずに apply も呼べる |
| local lint・判断 | localPlan, diagnosisSteps | 採用済み指摘と正しい許容例を原典で判断し、適用は利用者が決める | 利用者の意思は終了コードから分からない |
| 旧 run・既存 | start, runAgent, finish, readResult | 開始条件と引数を確認し、同種の完了記録を消費する。未完了や別種の記録では成功しない | エージェントの途中の全操作は追跡しない |
| 旧 run・判断 | improvementSteps | 受容理由、PR の解釈、提案の採否を担当者が決める | 外部操作を伴う。#514 の先行作業と未完了分の移行確認までは旧経路を維持する |

再現用の検査は tests/improve.test.ts の local、measure、apply lint、run と tests/standalone.test.ts の開始コマンド。利用者の並列テスト内部の検査は個別の対象が必要になる。
