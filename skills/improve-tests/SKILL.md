---
name: improve-tests
description: rein 導入済みのプロジェクトで故障の見逃しを減らす。高速化の依頼では検出力を保って Bun テストを速くする。
---

対象 package の node_modules/.bin に rein があればそのディレクトリを PATH の先頭に置く。共有利用では Home Repo の rein/bin を PATH に追加する。対象 package で次の一方だけを実行する。

- `speed` または高速化なら `rein improve start speed`。
- テスト強化なら `rein improve start tests`。対象モジュール未指定なら先に尋ねる。対話できなければ終了1。

proceed が false なら終了0。true なら steps に従う。開始失敗時や steps がない場合は、変更せず setup-rein で導入状態を確認する。
