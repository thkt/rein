---
name: improve-tests
description: rein 導入済みのプロジェクトで故障の見逃しを減らす。高速化の依頼では検出力を保って Bun テストを速くする。
---

対象 package で次を実行する。共有版は checkout の bin を PATH に通す。

```sh
[ ! -x node_modules/.bin/rein ] || export PATH="$PWD/node_modules/.bin:$PATH"
```

高速化は `rein improve start speed`、強化は対象モジュールを確認して `rein improve local tests`。proceed が true のときだけ steps に従う。起動失敗時は変更せず setup-rein で確認する。外部投稿・再委譲は禁止。
