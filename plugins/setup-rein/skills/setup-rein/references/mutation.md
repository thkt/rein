# 改善の定期実行

以下は確認なしで実行し、既定ブランチへの切替、commit・push・draft PR作成を伴う。全履歴付きの専用checkoutで単独実行する。認証済みのエージェントとgh、GitとPRへの書込権限が必要。PRでCIを起動するならGitHub Appなどのtokenを使う。

package直下でBun runnerならnodeをbunに替える。testsにはmutationを接続し、対象と除外をGitのpathspecで渡す。lintは単独で使える。

```sh
node scripts/rein/runtime.mjs improve run tests --module 'src/*.ts' --module ':!*.test.ts' -- claude -p --permission-mode bypassPermissions
node scripts/rein/runtime.mjs improve run tests --module 'src/*.ts' --module ':!*.test.ts' -- codex exec --sandbox danger-full-access
node scripts/rein/runtime.mjs improve run lint -- claude -p --permission-mode bypassPermissions
```
