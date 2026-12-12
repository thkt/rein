# 既存の検査範囲を保ち、不足する静的検査を選ぶ

`inspect`と通常check・CIを照合する。採用する機能は導入版のhelpとschemaで確かめる。

| 既存構成 | 選び方 |
| --- | --- |
| ESLint・Prettier | 設定とプラグインを再利用する |
| Biome | 同じ対象へOxlint・Oxfmtを重ねない |
| Bunの整形 | 固定版で書き込みなしの検査を使う |
| 未導入のJS／TS | 規則・対象拡張子が合えばOxlint・Oxfmtを候補にする |
| fallow | entry・framework・生成物・動的利用を反映し、未使用・循環・重複・複雑度の採否を個別に決める。`scripts/rein/`を除外した場合はそこからだけ起動する`@mizchi/mutator`も未使用依存の検査から外す |

対象repoと利用者の設定に従い、配布元registryの公開日時を版ごとのJSONに保存する。`tools --repo /absolute/project --published <JSON> --before <待機期間を引いた日時>`で候補を取り、互換性を新しい順に確かめる。候補がなければ制限を回避せず利用者に相談する。

不足分は固定版をdevDependenciesに置き、既存lockfileを更新する。通常の固定依存インストールで起動を確認する。runtime付属機能はruntimeの版を固定する。

## 変更ファイルに整形検査をかける

`node scripts/rein/runtime.mjs changed --ext .ts,.tsx -- prettier --check`のように呼ぶ。Bunテストなら`bun`、Gitルート基準のlintなら区切りの前に`--git-root`を使う。flat configのESLintで無視対象の警告が出たら`--no-warn-ignored`を付ける。

導入したブランチで、対象が0件のときにコマンドを実行しないことを確かめるには、導入の変更をcommitし、最初の`--`の前に`--base HEAD`を足して直接実行する。

変更ファイルへの限定は整形とファイル内で閉じる規則だけ。型・import・参照関係や判断できない検査は全体を保つ。`check:feedback`は診断専用とし、自動修正や削除を行わず、解析不完全を成功扱いしない。大量の既存違反や必須検査の省略は影響を示し利用者に相談する。

## 型検査の構成

Bunを日常利用する場合だけ固定版の`bun check --no-script`を候補にする。型検査パッケージを増やさず、NodeだけのrepoにはBunを入れない。既存の型定義・診断との違いが解消しなければ既存の検査を使う。

- 既存のtsconfig・CLI引数・参照先・型テスト・補助スクリプト・assurance・未importのソースを保つ。独立した設定ごとに`-p`、既存が`tsc -b`なら`-b`を使う。
- 型生成やcodegenの後に検査し、準備とfeedbackで重複させない。build・framework専用検査・全体check・CIを保ち、厳しさを下げない。
- `record-modules.ts`を除外するなら生成元の型検査を確認する。含めるなら固定Bunと同じ版の`@types/bun`が必要で、追加は依存変更として扱う。
