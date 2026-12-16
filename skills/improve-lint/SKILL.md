---
name: improve-lint
description: 提供された修正履歴と許容例で lint 規則を手元で検証し、見逃しや誤検出を報告する。
---

対象 package の node_modules/.bin に rein があればそのディレクトリを PATH の先頭に置く。共有利用では Home Repo の rein/bin を使う。
対象 package で `rein improve local lint` を実行し、steps に従う。失敗したら変更せず原因を報告する。履歴の取得や外部投稿、別エージェントへの依頼は行わない。

規則 ID は診断出力の表記で全例を統一する。診断による非ゼロ終了と実行自体の失敗を区別し、検査が完了したか不明なら保留する。
