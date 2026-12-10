# rein

JavaScript／TypeScript の repo へ、静的検査と関連 quality テストの反復コマンド（`check:feedback`、`check:affected`、`check:classification`）を導入する CLI と、Claude Code、Codex、agy（Antigravity CLI）のプラグインです。

導入には Bun 1.4.5 以上が必要です。対象は、パッケージマネージャーに npm、pnpm、Bun のいずれかを使い、テストランナーに Vitest または Bun テストを使う repo です。

## Claude Code へ導入する

```bash
claude plugin marketplace add thkt/rein
```

```bash
claude plugin install setup-rein@rein
```

導入後は、対象 repo の Claude Code で`setup-rein`スキルを呼びます。導入手順は[スキル本体](plugins/setup-rein/skills/setup-rein/SKILL.md)にあります。

プラグインを入れると、`improve-tests`スキルも使えます。`mutation`を接続した対象 repo の Claude Code で`/improve-tests src/x.ts`のように改善するモジュールを渡して呼ぶと、エージェントは対象 repo の[改善の手順](plugins/setup-rein/skills/setup-rein/references/improve-tests.md)`scripts/rein/improve-tests.md`に従います。merge せずに閉じた PR の壊し方は、次の実行でまた出ます。出さないようにするには、その壊し方を理由を付けて`mutator.accepted.json`へ足します。

## Codex へ導入する

```bash
codex plugin marketplace add thkt/rein
```

```bash
codex plugin add setup-rein@rein
```

プラグインを入れたら、同梱の hook を Codex で承認します。CLI では`/hooks`を開きます。デスクトップアプリでは入力欄の「Review hooks」を選ぶか、「Settings > Hooks」を開きます。承認するまで hook は動かないので、エージェントの commit は`check:feedback`で検査されません。

導入後は、対象 repo の Codex で`$setup-rein`を呼びます。動作確認は[導入手順](plugins/setup-rein/skills/setup-rein/SKILL.md#導入したブランチで動作を確かめる)に従います。

`improve-tests`スキルも、対象 repo の Codex で`$improve-tests`として呼べます。

## agy へ導入する

agy は、Claude Code 向けのプラグインのディレクトリを変換して取り込みます。rein の repo を clone し、clone した場所の`plugins/setup-rein`を渡します。確かめた agy の版は 1.5.26 です。

```bash
git clone https://github.com/thkt/rein.git
```

```bash
agy plugin install <clone した場所>/plugins/setup-rein
```

取り込むと、`run_command`の前と後に動く hook が入ります。

## 更新する

バージョンごとの変更と、更新のときに確認する点は[変更履歴](CHANGELOG.md)にあります。

プラグインを新しいバージョンにします。Claude Code では次の 2 つを実行して、Claude Code を再起動します。

```bash
claude plugin marketplace update rein
```

```bash
claude plugin update setup-rein@rein
```

Codex では次の 2 つを実行します。

```bash
codex plugin marketplace upgrade rein
```

```bash
codex plugin add setup-rein@rein
```

agy では、clone を新しくしてから、導入のときと同じコマンドを実行します。取り込み済みのプラグインは置き換わります。

```bash
git -C <clone した場所> pull
```

```bash
agy plugin install <clone した場所>/plugins/setup-rein
```

更新で hook の定義か同梱のスクリプトが変わると、Codex はその hook の承認を求めます。起動時に`/hooks`を開くよう警告が出たら、導入のときと同じ操作で承認し直します。承認し直すまで、hook は動きません。

プラグインを更新しても、対象 repo の`scripts/rein/`は古いバージョンのままです。対象 repo で`setup-rein`スキルを呼び、導入済みの実行部の更新を頼みます。スキルは[`apply --update`](plugins/setup-rein/skills/setup-rein/SKILL.md#導入済みのファイルを更新する)を実行し、`package.json`の scripts との差分を表示します。

0.6.4 以前の`mutation.md`の例に沿って、エージェントの出力の`improve-tests: exit`か`improve-lint: exit`の行を読む shell で CI を組んだ対象 repo は、更新の後、その CI が常に非ゼロで終わります。改善の手順は、終わり方を最後の行に書かず、`improve finish`で渡すようになったためです。CI のコマンドを、[定期実行の手順](plugins/setup-rein/skills/setup-rein/references/mutation.md)の`improve run`の形へ替えます。

## 導入後の対象 repo

対象 repo の全体 check（`package.json`の`check` script）は、静的検査と全テストを実行します。rein は、全体 check が実行するテストを quality と assurance に分けます。

- quality：品質担保のためのテスト。コードが約束する振る舞い（要求、入出力、公開契約など）が変更で壊れていないかを確かめる。全体 check のテストは既定ですべて quality になる
- assurance：安心のためのテスト。中断や環境障害などの異常時にも壊れないことを確かめる。`check:affected`の実行対象には選ばないが、全体 check と CI では必ず実行する

assurance は、`setup-rein`スキルを実行したエージェントが内容を読んで判断し、該当するテストのパスを`.rein.json`に登録します。その指定は、分類に関わっていない別のエージェントが読んで照合します。同意しない指定は、スキルを実行したエージェントが直すか、理由を添えて人の判断に回します。

スキルを実行したエージェントは、既存の検査やテストを外さず、採用した静的検査を全体 check と CI に追加します。そのうえで、対象 repo へ次のものを置きます。

| 置かれるもの | 役割 |
| --- | --- |
| `.rein.json` | テストの収集範囲、quality と assurance の分類、関連選択の補いを書く設定。スキルを実行したエージェントが内容を確かめて用意する |
| `scripts/rein/` | `check:affected`、`check:classification`、`mutation`の実行部。Bun テストの repo では依存の記録器も置く。`mutation`を接続する repo では、エージェントがテストの改善の draft PR を作る手順`improve-tests.md`も置き、Bun テストの repo では`mutation`がテストに読ませる preload`mutation-preload.ts`も置く。`mutation`の値によらず、エージェントが繰り返すレビューの指摘と revert を lint の規則にする draft PR を作る手順`improve-lint.md`も置く。`mutation`は[@mizchi/mutator](https://github.com/mizchi/mutator)を起こし、`apply`がそれを`devDependencies`へ固定バージョンで入れる |
| `package.json`の scripts | 反復コマンド（`check:feedback`、`check:affected`、`check:classification`）と、改善のコマンド（`mutation`）の登録 |
| `.rein-records/` | Bun テストの repo で`check:affected`が保存する依存記録。Git の変更には現れない |

対象 repo へ追加される3つのコマンドの役割は次のとおりです。

| コマンド | 役割 |
| --- | --- |
| `check:feedback` | 導入時に選んだ静的検査と`check:affected`をまとめた診断用コマンド。失敗時は非ゼロで終了する |
| `check:affected` | Git の変更と依存関係（Bun では依存記録、Vitest では import のつながり）から、影響を受ける quality テストを選んで実行する。Bun では前の実行で落ちた quality テストも通るまで毎回実行する。影響範囲を特定できない変更では全 quality を実行し、理由を表示する |
| `check:classification` | テストの収集範囲と assurance の指定を検査する。`check:affected`の実行前にも同じ検査を行う |

### worktree を足して作業する Bun テストの repo

新しい worktree の`check:affected`は同じ repo のほかの checkout にある依存記録を使い、変更が届く quality と前の実行で落ちた quality を実行します。どの checkout にも依存記録が無いと、worktree の最初の`check:affected`は全 quality を実行します。

依存記録は main checkout で次のコマンドを実行すると作れます。`REIN_FULL=1`を付けた`check:affected`は、変更が無くても全 quality を実行し、成功すると依存記録を保存します。npm や pnpm の repo では、`bun run`をその package manager の`run`に置き換えます。

```sh
REIN_FULL=1 bun run check:affected
```

次のどれかに当たったら、main checkout で同じコマンドを流し直します。依存記録は自動では作り直されません。

- `package.json`、`.rein.json`、`bunfig.toml`、lockfile、`scripts/rein/`のどれかを変えた
- Bun か Node の版を変えた
- worktree で全 quality の実行が続く

### `check:feedback`の実行が漏れるとき

プラグインは、`Bash`の前に動く`PreToolUse` hook と、`Bash`の後に動く`PostToolUse`と`PostToolUseFailure`の hook を同梱しています。3 つとも同じスクリプトです。プラグインを有効にし、repo に`.rein.json`があれば、hook は既定で動きます。

エージェントが`git commit`で始まるコマンドを実行する直前に、変更のあるディレクトリで`check:feedback`が実行されます。失敗したときは commit が止まり、エージェントは`check:feedback`の診断を受け取ります。

`git -C <サブディレクトリ> commit`、`bash -c 'git commit …'`、スクリプトの中の commit のように、コマンドが`git commit`で始まらない commit もあります。`Bash`の後の hook は、`Bash`の入力の`cwd`を含む worktree の HEAD の reflog を読み、前回読んだ位置より後に足された commit を見つけます。commit があると、その commit が変えたファイルを含むディレクトリと、変更の残るディレクトリで、`Bash`の後の作業ディレクトリに`check:feedback`を実行します。同じ session の`Bash`の前の hook が、そのディレクトリで最後に`check:feedback`を通したときの内容と、今の作業ディレクトリが同じなら、もう一度は実行しません。その内容は、後の`Bash`の呼び出しをまたいで残ります。失敗したときは、エージェントが commit の SHA と`check:feedback`の診断を受け取ります。commit は取り消されません。読んだ位置は session と worktree の組ごとに OS の一時ディレクトリへ置きます。

`Bash`の後の hook は、次の commit を検査しません。

- 入力の`cwd`の worktree の外で作った commit。`git -C <別の worktree> commit`と`cd <別の repo> && git commit`が当たる
- reflog の action が`commit`で始まらない commit。衝突なしの`cherry-pick`、`revert`、`merge`、`rebase`が当たる
- `GIT_REFLOG_ACTION`を変えて作った commit と、`git commit-tree`と`git update-ref`で作った commit
- reflog を持たない repo の commit。`core.logAllRefUpdates`が`false`の repo が当たる
- session の最後の`Bash`の後に着地した、背景で走らせたコマンドの commit。その後に`Bash`の呼び出しが無いので、検査されない
- 読んだ位置がまだ無い session と worktree で、最初に`Bash`の後の hook が動いた呼び出しの commit
- hook の入力に`session_id`が無いときの commit

質問に答えるだけの応答や、commit を含まないコマンドでは、`check:feedback`は実行されません。

`Bash`の前の hook で`check:feedback`が 600 秒で終わらないときも、commit は止まります。`Bash`の前の hook が異常終了したときも、`Bash`の実行は止まります。`Bash`の後の hook では、時間切れでも異常終了でも、`Bash`は止まらず、そのことがエージェントへ伝わるだけです。どれも、hook の`"onFailure": "block"`の指定によるものです。Claude Code では 2.1.295 以降が必要です。Codex でも`Bash`の前の hook が時間切れになるか異常終了すると、`Bash`は止まります。これは codex-cli 0.173.0 で実行して確かめた結果です。Codex の文書は`onFailure`を説明していません。`check:feedback`に 600 秒を超えて時間がかかる repo では、`check:feedback`を速くするか、`.rein.json`に`"commitHook": false`を書きます。

agy では、同じスクリプトが`run_command`の前の`PreToolUse`と後の`PostToolUse`で動きます。session は入力の`conversationId`で見分けます。agy 1.5.26 で確かめた、Claude Code と Codex との違いは次のとおりです。

- `PostToolUseFailure`の hook はありません。agy は失敗したコマンドの後にも`PostToolUse`を起動するので、後ろの層は`PostToolUse`だけで動きます
- `run_command`の前の hook の通知は、エージェントへ伝わりません。`check:feedback`を実行しない理由の通知が当たります
- `run_command`の後の hook の失敗と通知は、コマンドの結果の文の末尾に、空行を挟んで足されます
- hook が時間切れになるか異常終了すると、agy はコマンドを通します。agy には`onFailure`の指定がありません。そのため、`check:feedback`が 600 秒で終わらない commit は、前の層でも後ろの層でも止まらず、報告もされません
- `run_command`の後の hook より後に、コマンドの結果を置き換える別の hook が走ると、rein の失敗の文は消えます
- `run_command`のほかの道具が作った commit は検査しません

以前の版の`apply`は、Git のルートの`AGENTS.md`へ`check:feedback`を実行する指示を書きました。今の`apply`と`apply --update`は、その指示の行を見つけると、パスと行番号を表示します。`AGENTS.md`は変えません。要らなければ、その行を消します。

hook を切るには、`.rein.json`に`"commitHook": false`を書きます。repo に commit されるので、チームの全員で揃います。手で置いた hook があれば外します。手動hookからの移行は[エージェントへの指示と引き継ぎ](plugins/setup-rein/skills/setup-rein/SKILL.md#エージェントへの指示と引き継ぎ)に従います。

## 開発

CIは `proofs/*.lean` のモデルを検証します。`bun run check`は`models/records.qnt`の Quint のモデルを実行し、依存記録の規則が 3 つの不変条件を破らないことを確かめます。どちらのモデルも TypeScript 実装との対応は手作業で確認します。

| 置き場所 | 内容 |
| --- | --- |
| `src/` | CLI と実行部の正本 |
| [導入スキルのreferences](plugins/setup-rein/skills/setup-rein/references) | 手順書の正本 |
| `models/` | Quint のモデル。依存記録の規則を、`check:affected`の複数回の実行と、その間の編集と commit で試す |
| `tests/` | テスト。直下に`<対象>.test.ts`を置き、assurance に分類したテストのパスを`.rein.json`に登録する |
| `scripts/` | 生成（`build.ts`）や lint のスクリプト。`rein/`はこの repo へ`apply`で配置した導入版 |
| `plugins/setup-rein/` | プラグイン。スキルの`scripts/`は生成物 |

`src/`または手順の正本（`improve-tests.md`、`improve-lint.md`）を変更したら`bun run build:rein`で再生成します。`bun run check`は、静的検査、生成物と正本の照合、全テストを実行します。全テストは 4 並列で実行します。`--parallel`の値を省くと CPU のコア数になり、コア数と同じ並列数では 4 並列より遅くなるためです。

テストファイルを個別に実行するときは、`bun test ./tests/<ファイル名>`を使います。テストのタイムアウトは、フラグや preload でなく、テストのファイルの中にあります。各テストファイルは最上位で`useDefaultTimeout()`を呼び、既定のタイムアウトを 60 秒にします。このため、`bun test`を直接呼んでも、`bun run test`と`check:affected`と同じタイムアウトで動きます。

`bun run mutation <モジュール>`は、モジュールの壊し方の一覧を出します。一覧が判定するのは、`src/`を直接 import するテストだけです。CLI を子プロセスで起動するテストが通る場所の壊し方には、一覧で`childProcess: true`が付きます。`childProcess: true`の壊し方は、`bun run mutation <モジュール> --key '<鍵>'`で 1 件ずつ判定できます。1 件の判定には、全テストを 1 回走らせる時間がかかります。

バージョンを上げるときは、`plugins/setup-rein/.claude-plugin/plugin.json`の`version`と[変更履歴](CHANGELOG.md)を同じ PR で変えます。生成物の先頭にバージョンを書くので、`version`を変えたら`bun run build:rein`で再生成します。このコマンドは導入版の`scripts/rein/`も書きます。

Bun のバージョンは`package.json`の`packageManager`、Node.js のバージョンは`.node-version`で固定しています。CI も同じファイルを読みます。`~/.bun`へ書き込めないサンドボックスでは、`bun install --frozen-lockfile --ignore-scripts --cache-dir=<書ける場所>`で依存を導入します。

thkt/dotagents の`5d572fc36408`から移しました。それ以前の履歴は thkt/dotagents にあります。

## ライセンス

[MIT](LICENSE)
