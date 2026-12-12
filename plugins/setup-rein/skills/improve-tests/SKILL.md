---
name: improve-tests
description: 導入済みのreinで変異を見逃すテストを改善する。
---

対象モジュールがなければ尋ねる。対話できなければ終了1。packageで`node scripts/rein/runtime.mjs improve start tests`（Bunならbun）を実行。proceedがfalseなら終了0、trueならstepsを対象に適用。失敗・steps未対応なら変更せずsetup-reinで導入状態を確認する。
