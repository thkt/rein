---
name: improve-tests
description: rein 導入済みのプロジェクトで故障の見逃しを減らす。高速化の依頼では検出力を保って Bun テストを速くする。
---

対象 package で次を実行する。共有版は checkout の bin を PATH に通す。

```sh
[ ! -x node_modules/.bin/rein ] || export PATH="$PWD/node_modules/.bin:$PATH"
```

外部投稿・再委譲は禁止。高速化は `rein improve start speed`、テスト強化は対象を確認して `rein improve local tests`。proceed が true のときだけ steps に従う。起動失敗時は変更せず setup-rein で確認する。

テスト強化で Bun の子が読む入力の選択漏れを扱うときは、[修正前後の比較手順](../../README.md#bunの子プロセスが読む入力を確かめる)に従う。`Bun.spawn`・`Bun.spawnSync` の `env` 省略が原因と確認でき、現在の環境を渡しても安全なテストだけを修正する。共有ヘルパーは報告にとどめる。省略箇所の一括置換は避け、選択の改善と変異の検出結果を分けて報告する。
