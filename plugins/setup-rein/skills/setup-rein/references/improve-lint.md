# lintの規則の提案の手順

全履歴付き既定ブランチ最新のpackageで`node scripts/rein/runtime.mjs improve start lint`（Bunなら以下もbun）。失敗は変更せず終了1、proceedがfalseなら終了0。`improve findings`の結果と作業用JSON・本文・報告はcheckout外に置く。

## 採用した規則の見直し

mergedのrein/improve-lint-で始まるPRの本文と差分から、現役の「足した規則」と「見直した規則」で修正・限定したものを`[{"rule":"規則名","pr":123}]`にする。`improve review '<収集結果>' --items '<起点候補>'`のprsで対象ファイルに触れた変更と議論を調べる。不足はghで補う。

対象なし・目的消失の疑い・不明は保留し相談する。誤検知による抑制は対象限定、再発は修正か撤回、それ以外で抑制もなければ維持する。診断件数の前後を比べ、変更時は`improve body review`に「判断と理由」を書いて新規集計を省く。

## 新規提案

差分から機械判定できる修正依頼だけを同じ書き方ごとにまとめる。本文も含め、採らなかった指摘、主観、承認、回答、CI・botの結果は除く。revertは戻した差分を元PRへの指摘として扱う。

`improve count '<収集結果>' --items '<指摘>'`に`[{"issue":"指摘名","pr":123}]`を渡す。rulesだけを検討する。製品コード・既存違反を変えず、既存lintを優先する。型依存は型認識lintだけ。それ以外で必要なら`improve ast-grep-init`を使い、invalid・validを作って`ast-grep test --skip-snapshot-tests`を通す。

対象のlintで違反例・許容例・既存コードを検査し、`{"invalid":1,"valid":0,"existing":0}`を`improve diagnose '<件数>'`に渡してseverityを使う。警告でもfeedbackが失敗する場合、型不要ならast-grepで試す。表せない理由を残す。新規は`improve body lint`を埋める。

## 変更と終了

`[{"path":"ast-grep/rules/a.yml","before":"変更前全文","after":"変更後全文"}]`（新規のbefore・削除のafterはnull）で`improve apply lint --items '<差分>' -- <検査>`を使う。競合・復元失敗は上書きしない。他の規則は弱めない。

提案時は`improve pr lint --title '<題>' --body-file '<本文>' --path '<変更パス>'...`。sgconfig.yml・ast-grep配下・初期化分を除くパスを列挙する。中断時は同じcheckout・本文・コマンドで再開し、mergeしない。

`improve body report`の「見直した規則」「候補」「採らなかった指摘」を埋め、未集計なら理由を書く。提案なしを含む成功は`improve finish lint --exit 0 --body-file '<報告>'`、失敗は`improve finish lint --exit 1 --body-file '<報告>'`。
