---
name: improve-lint
description: 提供された修正履歴と許容例で lint 規則を手元で検証し、見逃しや誤検出を報告する。
---

対象 package で次を実行する。共有版は checkout の bin を PATH に通す。

```sh
[ ! -x node_modules/.bin/rein ] || export PATH="$PWD/node_modules/.bin:$PATH"
```

`rein improve local lint` の proceed が true のときだけ steps に従う。起動失敗時は変更せず報告する。
