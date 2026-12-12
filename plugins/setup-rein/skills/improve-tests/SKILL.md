---
name: improve-tests
description: 既存のテストがすり抜ける壊し方を導入先のmutationで見つけ、それを拾うテストを足す依頼に使う。setup-reinの導入や更新、通常の修正には使わない。
---

# 導入先の版に合う手順でテストを改善する

packageのディレクトリで`cat scripts/rein/improve-tests.md`を実行する。読めなければ何も変えず、未導入なら`setup-rein`の`apply`で`mutation`を接続するよう案内して止まる。

引数をモジュール一覧として読み出した手順に従う。引数がなければ利用者に尋ねる。対話できなければ手順の「始める前の確認」に従い、何も変えず非ゼロで終わる。
