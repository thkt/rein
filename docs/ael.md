# AEL 0.3.0 と実装・証明の対応表

[#530](https://github.com/thkt/rein/issues/530) の推奨は **見送り**。[#528 の対応表](proofs.md)を維持する。AEL は登録した関数の削除を拾い、理由と検証先を一緒に表示できた。一方、今回の3件では照会時間も更新箇所も減らず、この登録条件での導入・維持の負担に見合う効果を確認できなかった。署名を固定する必要が生じたら、その境界に絞って再評価する。

## 実装から何が分かったか

| 起点 | 判断の理由と確認先 | 対応表＋テスト名 (ms) | contract＋history (ms) |
|---|---|---:|---:|
| src/bun.ts の selectionReasons | 同じ対象に複数の理由があっても重複させない。Selection.lean の追加の冪等性と bun-selection の和集合の例 | 9.4 | 107.7 |
| src/records.ts の openRecords | 実行しなかった対象の依存を失うと次回の選択が広がる。Records.lean、records.qnt、recording、recovery | 12.4 | 99.6 |
| src/commit-target.ts の commitTarget | 誤った場所の事前検査を避けるため直接の commit を識別する。CommitGate.lean と commit-hook。走査の保証は対象の識別を前提とする | 9.7 | 107.6 |

Mac Studio、Bun 1.5.0、rein 78de90f。各方式を1回ずつ予熱後、順序を交互にして10回の中央値。両方ともファイル名と関数名が既知で、対応表側はテスト名、AEL 側は component ID も既知。プロセス起動を含み、デーモンは無効。人の読解時間や初見での探索時間は未測定。

出力の内容も異なる。対応表では仮定や対象外とテスト名から理由を読み取る。特に openRecords は複数行に現れ、recovery は該当行にないため [#530 の例](../tests/recovery.test.ts#L35)を追加で検索した。AEL は contract で登録した検証先、history で記入済みの理由を直接返した。理由は今回の要約で、過去の設計者の発言を復元したものではない。ファイル単位の紐付けから個々の定理やテストが関数を網羅するとは言えない。

## 差分と実テスト

一時 checkout に3関数の署名、検証先8件、未登録の fixture.ts を加えたコミット（今回 f52be23）を HEAD に固定した。通常の check は無変更でも bind/unowned-file が42件（fixture を含む、全て error）。対応表の検索では診断なし。以下は毎回その HEAD に戻した状態から1件だけ変えた結果。差分検査は既存の42件を除外した。

| 変更 | check --incremental --base HEAD | 別に実行した Bun テスト |
|---|---|---|
| 無変更 | 0件 | 下記3件成功 |
| selectionReasons の定義を削除 | bind/broken-anchor 1件 | -t で絞った選択・commit の2件成功 |
| commitTarget に任意引数を追加 | drift/signature-changed 1件 | 同じ2件成功 |
| Records.lean の先頭に空行 | drift/verifier-modified 1件。意味の変更を探す用途では不要 | 未実行 |
| 未登録 fixture.ts の値を1から2へ | 0件。既存の所有者未設定は増えない | 未実行 |
| keepPrevious の continue 前に entries.delete(file) を追加 | 0件。署名も検証先も不変 | recovery が失敗。依存先不明で全件実行し、対象外の b も実行した |

診断ありは終了1、なしは0。選択のテストは selectBunQuality を直接呼び、説明用の selectionReasons を作る経路を通らない。元の実験では Lean・Quint、型検査、全テストは実行していない。

更新箇所は実装を除くファイル数で数えた。3件とも対応表の記載が変わらない署名変更なら文書側は0、AEL は pins 1。commitTarget で再 pin し、署名1件だけの更新を確認した。他2件は登録構造からの見積もり。関数名も変える場合は対応表1、AEL は今回の構成で probe.k と pins の2（見積もり）。併用すれば両方の更新が要る。初期登録と承認の所要時間は未測定。

## Claude Code の独立評価と追加の再現確認

- **selectionReasons の削除は既存の検査でも検出できる。** Claude Code の独立評価では削除後に `bun run typecheck` が失敗し、`--explain` 経路を含む5ファイルでは削除前に194件成功、削除後に6件失敗した。追加の再現確認では 78de90f で型検査と `bun test tests/recovery.test.ts -t 'Bunの--explainは実際'` の1件を実行した。削除前は両方成功し、削除後は型検査で TS2304 が2件、テストで `selectionReasons is not defined` が出た。5ファイル全体の件数は独立評価による。
- **keepPrevious の故障で診断が0件だったのは、署名と検証先だけを登録した場合。** Claude Code が `impl.label` を登録すると、同じ故障と同じ関数内の等価な書き換え1例の両方で `drift/label-modified` が出た。追加の再現確認では openRecords の直前に `// @ael-label keep` を置き、署名と `impl.label("keep")` を登録して pin したコミットを基準にした。無変更は差分診断0件。記録削除と、`update === 'keepPrevious'` の左右を入れ替える変更を個別に試すと、どちらも同じ診断が1件出た。この区間の変更は検出できるが、動作を壊すかは別に確認する必要がある。

## 元の実験の再現手順

[リリース](https://github.com/0xff-ai/ael/releases/tag/v0.3.0) の ael-aarch64-apple-darwin.tar.gz を SHA256SUMS と照合し、一時ディレクトリに展開する。同じ場所に下の Python を probe.py として保存し、リポジトリ直下から実行する。tack-verify は 621464e を使用した。スクリプトは作業ファイルを変更し一時コミットを作るため、使い捨ての checkout 内でのみ実行する。基準コミットの ID は実行ごとに変わる。

```sh
D=$(dirname /absolute/path/to/probe.py)
PATH="$D:$PATH" AEL_NO_DAEMON=1 ~/.local/bin/tack-verify 78de90f -- python3 -u "$D/probe.py"
```

```python
import pathlib, subprocess, time, statistics, json, collections
P = pathlib.Path
def run(*args):
    return subprocess.check_output(args, text=True)
rows = [
 ('selection','bun','selectionReasons','Selection','bun-selection','重複する理由をまとめて同じテストの二重選択を避ける'),
 ('records','records','openRecords','Records','recording','未実行のテストについて前回の依存記録を失わない'),
 ('gate','commit-target','commitTarget','CommitGate','commit-hook','間接実行を直接の commit とみなして誤った場所を検査しない')]
run('ael','init')
P('fixture.ts').write_text('export const n = 1;\n')
k = 'import ael\nimport ael.impl\nimport ael.ref\n'
for key,src,fn,model,test,why in rows:
    f = f'src/{src}.ts'
    paths = [f'proofs/{model}.lean',f'tests/{test}.test.ts']
    if key == 'records': paths += ['models/records.qnt','tests/recovery.test.ts']
    files = ', '.join(f'impl.file("{p}")' for p in paths)
    k += f'''
ael.Component("{key}") {{
    title = "{model} implementation"
    statement = "{fn} を扱う。"
    preserves = [ref.invariant("{key}_rule")]
}}
impl.Bind(ref.component("{key}")) {{
    owns = [impl.glob("{f}")]
    code = [impl.symbol("{fn}", file = "{f}")]
}}
ael.Invariant("{key}_rule") {{
    title = "{model} rule"
    statement = "{why}。"
    scope = [ref.component("{key}")]
}}
impl.Bind(ref.invariant("{key}_rule")) {{
    verified_by = [{files}]
}}
ael.Decision("{key}_choice") {{
    title = "{model} choice"
    statement = "{model} の条件を維持する。"
    rationale = "{why}。"
    governs = [ref.component("{key}")]
}}
'''
P('.ael/probe.k').write_text(k)
print(run('ael','pin'))
run('git','add','.ael','fixture.ts')
run('git','-c','user.name=probe','-c','user.email=probe@example.org','commit','-m','probe')
def check(*args):
    r = subprocess.run(['ael','check','--ndjson',*args],capture_output=True,text=True)
    print(r.returncode, collections.Counter(json.loads(line)['rule'] for line in r.stdout.splitlines()), r.stderr)
check()
def delta(): check('--incremental','--base','HEAD')
delta()
for key,src,fn,model,test,why in rows:
    paths = [f'tests/{test}.test.ts'] + (['tests/recovery.test.ts'] if key=='records' else [])
    def plain():
        return run('rg',fn,'docs/proofs.md') + run('rg','^test',*paths)
    def spec():
        return run('ael','contract',f'src/{src}.ts') + run('ael','history','component.'+key)
    print(key,spec())
    samples = {plain:[],spec:[]}
    for i in range(11):
        for cmd in ([plain,spec] if i%2 else [spec,plain]):
            t = time.perf_counter()
            cmd()
            if i: samples[cmd].append((time.perf_counter()-t)*1000)
    print(key,[statistics.median(x) for x in samples.values()])
def test():
    r = subprocess.run(['bun','test','tests/recovery.test.ts','-t','成功したqualityは依存先を更新'])
    print('test',r.returncode)
test()
run('bun','test','tests/bun-selection.test.ts','tests/commit-hook.test.ts','-t','記録と明示対応の和集合|git commitで始まるコマンドを含まない')
p = P('src/bun.ts')
s = p.read_text()
for path,old,new in [
 ('src/bun.ts',s[s.index('function selectionReasons'):s.index('\n}',s.index('function selectionReasons'))+2],''),
 ('src/commit-target.ts','cwd: string, command: string) {','cwd: string, command: string, extra?: boolean) {'),
 ('proofs/Records.lean','','\n'),
 ('fixture.ts','1','2'),
 ('src/records.ts',"if (update === 'keepPrevious') {","if (update === 'keepPrevious') { entries.delete(file);")]:
    p = P(path)
    s = p.read_text()
    assert not old or s.count(old)==1
    p.write_text(s.replace(old,new,1))
    print(path)
    delta()
    if path=='src/records.ts': test()
    if path in ('src/bun.ts','src/commit-target.ts'):
        subprocess.run(['bun','test','tests/bun-selection.test.ts','tests/commit-hook.test.ts','-t','記録と明示対応の和集合|git commitで始まるコマンドを含まない'])
    p.write_text(s)

p = P('src/commit-target.ts')
p.write_text(p.read_text().replace('cwd: string, command: string) {','cwd: string, command: string, extra?: boolean) {'))
print(run('ael','pin'))
print(run('git','diff','--stat'))
```
