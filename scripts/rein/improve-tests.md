# テストの改善の手順

既定ブランチ最新のpackageで`node scripts/rein/runtime.mjs improve start tests`（Bunなら以下もbun）。対象なし・失敗は変更せず終了1、proceedがfalseなら終了0。製品コードは変えない。

`improve scan --module '<モジュール>'`に対象を列挙し、上限指定は--timeout-msに渡す。非ゼロでもresultsを読み、incompleteとerrorsを報告する。survived・uncoveredについて次を行う。

- childProcessなら先に`improve verify <モジュール> --key '<鍵>'`で再検査する。killedなら不要、観測不能なら「埋めていない壊し方」に理由を残す。
- 同等・価値がない変異は`improve accept --key '<鍵>' --reason '<理由>'`。それ以外は呼び出し側から見た現状を守る。境界値や未到達の入力を選び、対象をmockせず独立に求めた結果と比べる。
- 既存テストか同じ配置・命名のテスト専用ファイルで直接importする。難しければ理由を報告する。checkout外に`[{"path":"test/a.test.ts","before":"変更前全文","after":"変更後全文"}]`（新規はbeforeがnull）を置き、`improve verify <モジュール> --key '<鍵>' --items '<差分>'`を使う。未検出なら再試行は1回まで。両方の結果を報告し、競合や復元失敗では上書きしない。

検出・記録を追加したら`improve body tests`を埋めてcheckout外に保存し、`improve pr tests --title '<題>' --body-file '<本文>'`。中断時は同じcheckout・本文・コマンドで再開する。mergeしない。

未完了・失敗は`improve finish tests --exit 1`、成功は`improve finish tests --exit 0`。
