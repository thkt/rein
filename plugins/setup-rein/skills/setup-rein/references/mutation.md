# 改善の手順を定期実行する

CIやスケジュールから`improve run`でテストの改善やlintの規則の提案を実行する。終了コードは最後の`improve finish`に従い、対象の手順の終了結果がなければ非ゼロになる。lintの報告は標準出力に出る。

以下の例は確認なしでコマンドを実行する。先に[実行環境](#実行環境)を用意する。

## テストの改善の手順の呼び出し

`mutation`を有効にしたpackageで、次のどちらかを使う。`--module`には対象と除外をGitのpathspecで渡す。直近7日の追加・変更が対象で、7日前の履歴がなければ全件、対象がなければ起動せず終了0になる。

```sh
node scripts/rein/runtime.mjs improve run tests --module 'src/*.ts' --module ':!*.test.ts' -- claude -p --permission-mode bypassPermissions
node scripts/rein/runtime.mjs improve run tests --module 'src/*.ts' --module ':!*.test.ts' -- codex exec --sandbox danger-full-access
```

## lintの規則の提案の手順の呼び出し

`mutation`の値によらず実行できる。

```sh
node scripts/rein/runtime.mjs improve run lint -- claude -p --permission-mode bypassPermissions
```

## 実行環境

- 履歴を省かず取得した使い捨てのCI runnerか専用のcheckoutで、ほかの作業と並行せずに実行する。既定ブランチの最新commitに切り替わり、提案時はcommit、push、draft PRの作成まで行う。
- `package.json`のあるディレクトリで実行する。`.rein.json`の`runner`が`bun`なら、どの例も`node`を`bun`に替える。
- エージェントの認証、認証済みの`gh`、ネットワークとGitへの書き込み権限を用意する。GitHub Actionsでは`contents: write`と`pull-requests: write`を持つtokenを`GH_TOKEN`に渡す。`GITHUB_TOKEN`には[PR作成の許可](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository)が必要で、[ほかのworkflowの起動に制約](https://docs.github.com/en/actions/concepts/security/github_token)がある。PRでCIを走らせる場合はGitHub Appのtokenなどを使う。
