---
name: setup-rein
description: JS／TSのpackageにreinの静的検査と関連テストを導入・更新する。
---

エージェントとCIでBun 1.5.0以上がPATHにあることを確認する。commit hookはbunがなければ警告して検査を省く。Vitestとそのmutatorにはプロジェクトのnodeを使う。

対象ごとに指示・差分・通常check・CIを確認する。共有時は `git -C <共有checkout> rev-parse HEAD` でコミットを確認し、手元・エージェント・CIでコミットとBunの版をそろえる。ReinのbinとBunのbinだけをPATHに追加する。共有側のnode_modules/.binは公開しない。個別導入を使う場合は合意した github:thkt/rein#<SHA> を対象の開発依存に固定し、対象のnode_modules/.binをPATHの先頭に置く。対象のpackageで `rein setup inspect --repo "$PWD"` を実行し、reinRuntimeのパスと版、対象側のruntimeとscriptsを確認する。各操作は `rein setup --help` を参照。

- 同梱hookは対象のcheck:feedbackを起動する。lintのルール・除外・型検査・coverage・build・収集範囲は対象側のものを保つ。workspaceと比較元を確認する。静的検査ツールは対象側で選び、既存の診断専用scriptを優先する。追加を希望した場合だけ相談の上、公開待機期間を守って`tools`と`install`を使う。静的検査がない場合はcheck:affectedだけを接続し、静的検査の未実施を伝える。
- `.rein.json`は通常のrunner・引数・準備に合わせ、既存の`assurance`を保つ。独自収集だけ`collect`、Bunでは`compare-tests`で照合する。テスト改善が不要なら`mutation: false`。
- 実行部を呼ぶ各scriptで必要な環境変数を読む。preload移行時は直接実行への影響を伝え、通常のテストにも反映する。
- `apply --feedback-command`で静的検査（修正なし）→`check:affected`の順につなぐ。ファイル内で完結する検査だけ変更ファイルに絞る。全体checkとCIには`check:classification`と全テストを接続し、feedbackとaffectedは外す。衝突は差分を示して相談する。

## 導入済みのファイルを更新する

開発依存または共有 checkout の版を更新し、`rein setup apply --update --repo "$PWD"` で差分を確認する。従来の runtime.mjs の呼び出しを `rein affected` などに替え、前後の処理とプロジェクトのNode.js指定を保つ。古いファイルは自動削除しない。mutationの新規接続には現在のfeedbackを渡して`apply`する。

## 導入したブランチで動作を確かめる

導入・更新後に対象ごとに`verify`を実行する。共有時は共有checkoutのbin/reinを直接指定し、reinRuntimeを記録する。対象や親のnode_modules/.binに別のReinやBunがあれば実行先を確認し、無断で削除しない。Codexでは`verify --codex`を使う。`commitHook: false`ならhookの確認と承認案内は省く。

`codexHooks`がある場合、プロジェクトの検査結果（`projectPassed`）と、PreToolUse（commit前）・PostToolUse（commit後）の有効化・承認状態を分けて報告する。未完了の項目は表示された対処を案内する。承認・再承認は利用者にCLIの`/hooks`かデスクトップの「Review hooks」で依頼する。対処後に同じコマンドを再実行し、両方が有効かつ承認済み（`codexHooks.ready`がtrue）と確認できるまでhookの導入は未完了とする。

`verify`の未観測入力は子プロセス・動的読込・準備処理まで調べる。全体に関わる入力はglobalChanges、特定のqualityにはdependencies、未使用と確認できたものだけignoredChangesに入れる。変更後に再検証する。

`apply`の案内に従い、`test-targets`で検査漏れを確認する。outsideは対象外、uncheckedは未確認として報告する。lintの成功だけで対象範囲を判定しない。比較元を固定し、ソース変更で関連qualityだけが選ばれ、既知の違反でfeedbackが失敗することを確かめる。確認用差分だけ戻し、全段通す。

## エージェントへの指示と引き継ぎ

差分・選択結果・対象外と未確認のパスと理由を報告する。AGENTS.mdの旧指示は削除前に確認する。旧feedback-hook.shと対応設定の二重実行を避ける。
