---
name: setup-rein
description: JS／TSのpackageにreinの静的検査と関連テストを導入・更新する。
---

対象 package で次を実行する。共有版は checkout の bin を PATH に通す。

```sh
[ ! -x node_modules/.bin/rein ] || export PATH="$PWD/node_modules/.bin:$PATH"
```

`rein setup inspect --repo "$PWD"` と `rein setup --help` を確認する。[導入条件](../../README.md#導入する)と既存の検査範囲を保ち、依存の追加・削除や競合は相談する。新規は apply、更新は apply --update の差分を使う。
`rein setup verify --repo "$PWD"`（Codex は --codex）と test-targets で検証し、未確認の入力や検査範囲を報告する。hook の承認は利用者に依頼する。
