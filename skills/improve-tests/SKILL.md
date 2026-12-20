---
name: improve-tests
description: rein 導入済みのプロジェクトで故障の見逃しを減らす。高速化の依頼では検出力を保って Bun テストを速くする。
---

対象 package の node_modules/.bin に rein があればそのディレクトリを PATH の先頭に置く。共有利用では Home Repo の rein/bin を PATH に追加する。対象 package で次の一方だけを実行する。

- `speed` または高速化なら `rein improve start speed`。
- テスト強化なら `rein improve local tests`。対象モジュール未指定なら先に尋ねる。対話できなければ終了1。

外部投稿や別エージェントへの依頼は行わない。proceed が false なら終了0。true なら steps に従う。開始失敗時や steps がない場合は、変更せず setup-rein で導入状態を確認する。

テスト強化では `local tests --module <モジュール>` に対象をすべて渡す。Bun の追加故障は開始時に `--fault <定義.json>` で登録する。ここで返された session を使い、`local tests --session <ID> --items <差分>` で編集する。取り消した場合は同じ session で --items を外して再検査する。complete は指定範囲の機械検査の結果。仕様と期待値、故障が効いた範囲、失敗理由を確認し、不明なら未確認として報告する。失敗時は reason、復元後の検査結果、競合を報告する。
