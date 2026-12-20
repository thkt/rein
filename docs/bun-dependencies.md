# Bun でパッケージ外の入力だけを変えたとき

隣のパッケージ、別リポジトリへのリンク先、Git が無視する入力だけを変えた場合は、対象パッケージで `REIN_FULL=1 bun run check:affected` を実行する。Git ルート外のファイルを `readFileSync` で直接読む場合は、そのファイルを変えたら対象パッケージにも変更があるかどうかにかかわらず、同じコマンドで全 quality を実行する。元の作業ツリーで全 quality が通っても、変異検査用の一時コピーで同じ入力を読めるとは限らない。

## 実測結果

[調査対象 #538](https://github.com/thkt/rein/issues/538) を Rein `fde03d59`、Bun 1.5.0、Git 2.56.1、macOS arm64 で確認した。各条件で新しい Git リポジトリを作り、対象の `repo/app` に quality を4本置いた。うち2本は同じ入力をそれぞれ静的 import と `readFileSync` で読む。残る2本は入力を読まない。

最初に全件を成功させ、依存記録を保存した。入力の値を 1 から 2 に変えた後の結果は、隣のパッケージ、相対リンク、絶対リンク、無視された入力の4条件で共通だった。外部パスを直接指定した場合は後述する。

| 変更 | 通常の affected（比較元 HEAD） | REIN_FULL=1 |
| --- | --- | --- |
| 入力だけ | 「変更なし」で終了コード 1。実行 0 本 | 4 本成功。両方の読み方で 2 を確認 |
| 入力と無関係な control テストも変更 | 3 本成功。control と記録が古くなった読み手 2 本。other は選択外 | 4 本成功。両方の読み方で 2 を確認 |

[通常選択](../src/runtime.ts)では、今回のように前回の失敗がなく、対象内の差分も上位のロックファイル変更もないと、記録の照合前に終了する。対象内の差分があると、[保存した入力](../src/records.ts)の内容も照合する。2行目は初回の記録に戻して測定した。

### 読み取った実体と記録

下表の `A` は元の `repo/app`、`L` は同じ Git の `repo/lib`、`E` は別の Git の `ext` を指す絶対パス。元の作業ツリーでは両方の読み方で同じ実体を読んだ。`.rein-records/records.json` の各テストの `inputs` には次のキーと内容のハッシュが残った。

| 入力 | 元の実体 | import のキー | readFileSync のキー | 一時コピーでの結果 |
| --- | --- | --- | --- | --- |
| 隣のパッケージ | L/value.ts | L/value.ts | L/value.ts | コピー内の repo/lib/value.ts から 2 を読んだ |
| 相対リンク | E/value.ts | E/value.ts | A/link.ts | リンクは残るが、コピー先から見た ../../ext/value.ts がなく両方失敗 |
| 絶対リンク | E/value.ts | E/value.ts | A/link.ts | 元の E/value.ts から 2 を読んだ。外部の実体は共有される |
| 無視された未追跡ファイル | A/ignored.ts | ignored.ts | ignored.ts | ファイル自体がなく両方失敗 |

[読取記録](../src/record-modules.ts)の `insideTop` は通常のファイル読み取りで渡されたパスを判定する。Git 内のリンク名を渡すと、外部の内容のハッシュが残った。

### 外部パスを直接指定した場合（direct）

別リポジトリの同じファイルを、リンクを介さずに `readFileSync('../../ext/value.ts')` と静的 import で読んだ。read の記録にはテスト自身しか残らず、import の記録には外部の実体の絶対パスとハッシュが残った。

外部の値だけを変えると通常選択は終了コード 1 で 0 本だった。control も変えると通常選択は成功したが、実行したのは control と module の 2 本だけで、read は漏れた。どちらも全件指定では 4 本が成功し、read と module が値 2 を読んだ。

[一時コピー](../src/mutation-copy.ts)は Git ルートから追跡ファイルと無視されていない未追跡ファイルを写し、リンクの文字列を保つ。ここでは `bunTestCopies` 内で変異を加えずに Bun テストを実行した。変異の判定、prepare による再生成、node_modules のリンク、他の OS は未確認。

## 自動選択を広げる場合の判断材料

| 条件 | 自動化の候補と負担 | 現状を維持する場合の手動確認 |
| --- | --- | --- |
| 隣のパッケージ | 同じ Git の対象外差分があれば記録を照合できる。無関係なパッケージの変更でも照合コストがかかる | 依存先だけの変更時に全件実行 |
| 相対リンク | 別 Git の変更は対象の差分に出ない。明示した入力だけ照合してもコピー内のリンク切れは残る | 元で全件実行し、コピー内でも実体を用意できるか確認 |
| 絶対リンク | 明示した外部入力の照合には、読み取る範囲と記録するパスの合意が必要 | 元で全件実行。コピーから元の実体に書き込む可能性があれば隔離してから検査 |
| 無視された入力 | 差分がないときも記録済み入力を照合すれば変更を拾えるが、毎回読み取りが発生する | 元で全件実行し、コピーに必要な生成物は prepare で再生成できるか確認 |

今回は手動確認の案内を推奨する。現状のまま案内がないと、依存記録があっても実行が始まらない条件を見落としやすい。自動化を検討するなら、まず同じ Git の差分を使える隣接パッケージに絞る。外部の探索や保存は広げない。

## 再現手順

Rein のルートで依存を導入後、次の Bash を実行する。サブシェルで `GIT_` から始まる変数を解除し、呼び出し元のリポジトリ指定を引き継がない。Git でコミットできる環境を使う。先頭に出力する一時ディレクトリの各条件に初回の `before/records.json` と入力変更後の `after/records.json` が残る。MODULE は入力自身の `import.meta.path`、READ は実体のパスと内容、LINK はコピー上のリンク文字列を示す。

```bash
(
set -eu
unset "${!GIT_@}" REIN_FULL
export REIN=$PWD
base=$(mktemp -d /private/tmp/rein538.XXXXXX)
echo "$base"
for kind in sibling relative absolute ignored direct; do
  dir=$base/$kind
  mkdir -p "$dir/repo/app/test" "$dir/repo/lib" "$dir/ext" "$dir/tmp"
  export TMPDIR=$dir/tmp
  cd "$dir/repo/app"
  git init -q ..
  git init -q ../../ext
  echo '{"name":"app","packageManager":"bun@1.5.0","scripts":{"check:affected":"rein affected"}}' > package.json
  echo '{"name":"lib"}' > ../lib/package.json
  echo '{"runner":"bun","testGlobs":["test/*.test.ts"]}' > .rein.json
  printf '.rein-records/\nignored.ts\n' > .gitignore
  case $kind in
    sibling) input=../lib/value.ts ;;
    relative) input=link.ts; ln -s ../../ext/value.ts link.ts ;;
    absolute) input=link.ts; ln -s "$dir/ext/value.ts" link.ts ;;
    ignored) input=ignored.ts ;;
    direct) input=../../ext/value.ts ;;
  esac
  echo 'export const path=import.meta.path; export default 1' > "$input"
  cat > test/module.test.ts <<EOF
import {test} from 'bun:test'
import value,{path} from '../$input'
test('module', () => console.log('MODULE', value, path))
EOF
  cat > test/read.test.ts <<EOF
import {test} from 'bun:test'
import {readFileSync,realpathSync} from 'node:fs'
test('read', () => console.log('READ', realpathSync('$input'), readFileSync('$input','utf8')))
EOF
  echo "import {test} from 'bun:test'; test('control',()=>console.log('CONTROL'))" > test/control.test.ts
  echo "import {test} from 'bun:test'; test('other',()=>console.log('OTHER'))" > test/other.test.ts
  git -C .. add .
  git -C .. commit -qm init
  if test -f ../../ext/value.ts; then git -C ../../ext add .; git -C ../../ext commit -qm init; fi
  affected() { "$REIN/bin/rein" affected --base HEAD --explain; }
  echo "$kind"
  REIN_FULL=1 affected
  cp -R .rein-records "$dir/before"
  echo 'export const path=import.meta.path; export default 2' > "$input"
  affected || echo "exit $?"
  REIN_FULL=1 affected
  mv .rein-records "$dir/after"
  cp -R "$dir/before" .rein-records
  echo >> test/control.test.ts
  affected || echo "exit $?"
  REIN_FULL=1 affected
  bun -e 'const {bunTestCopies}=await import(process.env.REIN+"/src/mutation-copy.ts");
    await bunTestCopies(process.cwd())(({root,env})=>{
      const fs=require("node:fs")
      if(fs.readdirSync(root).includes("link.ts")) console.log("LINK",fs.readlinkSync(root+"/link.ts"))
      const r=Bun.spawnSync(["bun","test"],{cwd:root,env,stdout:"inherit",stderr:"inherit"})
      console.log("copy exit",r.exitCode)
    })'
done
)
```
