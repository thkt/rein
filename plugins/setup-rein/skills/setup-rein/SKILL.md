---
name: setup-rein
description: JS／TSのpackageにreinの静的検査と関連テストを導入・更新する。
---

対象ごとに指示・差分・通常check・CIを確認し、`bun ${CLAUDE_SKILL_DIR}/scripts/setup.mjs inspect --repo /absolute/project`を実行する。変数がなければスキルの絶対パスを使う。各操作は同じCLIの`--help`を参照。

- 既存のlint・型検査・coverage・build・収集範囲を保つ。workspaceと比較元を確認し、不明なら尋ねる。依存追加は相談し、公開待機期間を守って`tools`で選び`install`する。
- `.rein.json`は通常のrunner・引数・準備に合わせ、既存の`assurance`を保つ。独自収集だけ`collect`、Bunでは`compare-tests`で照合する。テスト改善が不要なら`mutation: false`。
- 実行部を呼ぶ各scriptで必要な環境変数を読む。preload移行時は直接実行への影響を伝え、通常のテストにも反映する。
- `apply --feedback-command`で静的検査（修正なし）→`check:affected`の順につなぐ。ファイル内で完結する検査だけ変更ファイルに絞る。全体checkとCIには`check:classification`と全テストを接続し、feedbackとaffectedは外す。衝突は差分を示して相談する。

## 導入済みのファイルを更新する

手編集と未追跡の内容を退避し、`apply --update`後にscriptsの差分を確認する。mutationの新規接続には現在のfeedbackを渡して`apply`する。

## 導入したブランチで動作を確かめる

`verify`の未観測入力は子プロセス・動的読込・準備処理まで調べる。全体に関わる入力はglobalChanges、特定のqualityにはdependencies、未使用と確認できたものだけignoredChangesに入れる。変更後に再検証する。

`apply`の案内に従い、`test-targets`で検査漏れを確認する。比較元を固定し、ソース変更で関連qualityだけが選ばれ、既知の違反でfeedbackが失敗することを確かめる。確認用差分だけ戻し、全段通す。

## エージェントへの指示と引き継ぎ

差分・選択結果・対象外と未確認のパスと理由を報告する。AGENTS.mdの旧指示は削除前に確認する。旧feedback-hook.shと対応設定の二重実行を避ける。Codexでは導入・hook変更時に`/hooks`での承認を頼む。
