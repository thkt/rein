検証は親が Claude Code と Gemini Neon に独立依頼。子は再委譲しない。実測・未確認・利用不可を明示し、不一致は再現して報告する。

rein 自身の開発では、`models/`、`scripts/`、`src/`、`tests/` のうち今回編集したファイルを `bun fmt --no-script <ファイル...>` で整形してから、差分を確認し、コミットに含める変更をステージする。rein の事前 hook が整形後の内容を検査できるよう、`git commit` は単独で実行する。
