# 改善の手順を定期実行する

CIやスケジュールから、導入先の`scripts/rein/improve-tests.md`と`scripts/rein/improve-lint.md`を、それぞれエージェントに渡します。

Claude Codeの例が使う`--permission-mode bypassPermissions`と、Codexの例が使う`--sandbox danger-full-access`は、確認なしにコマンドを実行します。使い捨てのCIのrunnerか、改善のためだけのcheckoutで使います。

## テストの改善の手順の呼び出し

`apply`は、`mutation`が`true`のときだけ`scripts/rein/improve-tests.md`を置きます。

呼び出す側は、次のことを用意します。

| 用意すること | 内容 |
| --- | --- |
| checkout | `improve run`が、既定のブランチの最新のcommitをcheckoutする。ほかの人やエージェントが使っていないcheckoutで実行する。手順は始めに作業ツリーの変更の有無を確かめるが、実行中にほかの作業が書き込むことは検出しない |
| モジュールの一覧 | `improve run`が、`--module`のpathspecに合うファイルのうち、直近7日に追加・変更したものを渡す。7日より前のcommitがなければ、合うすべてを渡す。CIでは、7日前のcommitを読めるよう、履歴を省かずにcheckoutする |
| `gh` | 認証済みの`gh`。手順は、開いている改善のPRの確認とPRの作成に`gh`を使う。`gh auth status`が失敗すれば、何も変えずに非ゼロで終わる |
| ネットワークとGitへの書き込み | 手順は、commit、push、PRの作成を行う。Codexのサンドボックスの`read-only`と`workspace-write`は、`.git`への書き込みかネットワークを止めるため、隔離した環境で`--sandbox danger-full-access`を指定する |
| CIの認証 | エージェントの認証のsecret（Claude CodeのAPIキーなど）と、branchのpushとPRの作成の権限を持つtoken。GitHub Actionsでは、`contents: write`と`pull-requests: write`を与え、tokenを`GH_TOKEN`で渡す。`GITHUB_TOKEN`でPRを作るには、repoの設定で[Allow GitHub Actions to create and approve pull requests](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository)を有効にする。[`GITHUB_TOKEN`で作ったPRでは、ほかのworkflowが起動しない](https://docs.github.com/en/actions/concepts/security/github_token)ため、PRでCIを走らせるならGitHub Appのtokenなどを使う |

`improve run`は、`--`の後ろのコマンドの最後の引数に、手順に従う指示とモジュールの一覧を足して起動します。モジュールがなければ、エージェントを起動せずに終了0で終わります。`claude -p`と`codex exec`の終了コードはエージェントの判断を表さないため、エージェントが手順の最後に実行する`improve finish tests --exit <0か1>`の数字を終了コードにします。`improve finish`は、結果をcheckoutのGitのディレクトリの`rein/improve-result.json`に書きます。`improve run`は、始めにこのファイルを消し、エージェントが終わった後に読んで消します。エージェントが`improve finish tests`を呼ばずに終わると、非ゼロで終わります。

CIのjobと、利用者のスケジュール（cronやlaunchd）のどちらからも、同じコマンドで実行します。Claude Code（`claude -p`）とCodex（`codex exec`）で呼ぶ例です。`.rein.json`の`runner`が`bun`なら、`node`の代わりに`bun`で起こします。

```sh
node scripts/rein/runtime.mjs improve run tests --module 'src/*.ts' --module ':!*.test.ts' -- claude -p --permission-mode bypassPermissions
node scripts/rein/runtime.mjs improve run tests --module 'src/*.ts' --module ':!*.test.ts' -- codex exec --sandbox danger-full-access
```

## lintの規則の提案の手順の呼び出し

`apply`は、`mutation`の値によらずこの手順を置きます。

呼び出す側が用意するもののうち、checkout、`gh`、ネットワークとGitへの書き込み、CIの認証は、テストの改善の手順と同じです。モジュールの一覧は渡しません。手順はrevertのcommitを`git log`で読むため、CIでは履歴を省かずにcheckoutします。

`improve run`は、テストの改善の手順と同じく、エージェントが実行する`improve finish lint`の数字を終了コードにし、`improve finish lint`に渡した報告を標準出力に書きます。

```sh
node scripts/rein/runtime.mjs improve run lint -- claude -p --permission-mode bypassPermissions
```
