import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { files, header, installedFixture } from './support/rein-batch.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';
import { improve, parsed } from './support/improve-cli.ts';

useDefaultTimeout();

test('improve probeは繰り返しとコピー先だけで起きる子プロセスの失敗を照合する', async () => {
  const child = 'scripts/catalog.ts';
  const file = 'test/a.test.ts';
  const original =
    header +
    `
import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
function load(directory) {
  return Bun.spawnSync([process.execPath, 'scripts/catalog.ts', directory]).exitCode;
}
for (const name of ['a', 'b']) test(name, () => {
  const directory = mkdtempSync(join(tmpdir(), 'case-'));
  cpSync('src', directory, { recursive: true });
  expect(load(directory)).toBe(0);
  expect(load(directory)).toBe(0);
});
`;
  await installedFixture({ ...files, [child]: 'process.exit(0);', [file]: original }, async (f) => {
    for (const fault of ['repeat', 'copy']) {
      const saved = join(f.signalsOutsideRepo, fault + '.json');
      const probe = (line: string, ...options: string[]) =>
        improve(f, ['probe', file, '--at', line, '--fault', fault, ...options, '--', child], {});
      const result = expectSuccess(probe('12')).stdout;
      expect(parsed(result).failed).toEqual(fault === 'repeat' ? ['b'] : ['a', 'b']);
      expect(parsed(result).isolated).toEqual(fault === 'repeat' ? [] : ['a', 'b']);
      await writeFile(saved, result);
      expectSuccess(probe('12', '--compare', saved));
      if (fault === 'repeat') {
        await writeFile(join(f.repo, file), original.replace("['a', 'b']", "['b', 'a']"));
        expect(expectFailure(probe('12', '--compare', saved)).stderr).toContain(
          '故障の検出結果が変わりました',
        );
      }
      await writeFile(
        join(f.repo, file),
        original
          .replace('for (const name', "const once = load('src'); for (const name")
          .replace('expect(load(directory))', 'expect(once)'),
      );
      expect(expectFailure(probe('9', '--compare', saved)).stderr).toContain(
        '故障を再現できません',
      );
      await writeFile(join(f.repo, file), original);
    }
    await writeFile(join(f.repo, child), 'process.exit(1);');
    expect(
      expectFailure(improve(f, ['probe', file, '--at', '12', '--fault', 'repeat', '--', child], {}))
        .stderr,
    ).toContain('通常実行');
  });
});

test('probe copyは親から引き継いだTMPDIRをコピー先とせず、入れ子のテストを単独でも照合する', async () => {
  const child = 'scripts/catalog.ts';
  const file = 'test/a.test.ts';
  const source =
    header +
    `
import {describe} from 'bun:test';
import {copyFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
describe('outer',()=>describe('inner',()=>test('one [1]',()=>{
  const target=join(tmpdir(),'input.ts');
  copyFileSync('src/input.ts',target);
  expect(Bun.spawnSync([process.execPath,'scripts/catalog.ts','src/input.ts'],{env:{...process.env}}).exitCode).toBe(0);
})));
`;
  await installedFixture({ ...files, [child]: 'process.exit(0);', [file]: source }, async (f) => {
    const probe = () =>
      improve(f, ['probe', file, '--at', '10', '--fault', 'copy', '--', child], {});
    expect(expectFailure(probe()).stderr).toContain('故障を再現できません');
    const path = join(f.repo, file);
    await writeFile(
      path,
      source.replace("join(tmpdir(),'input.ts')", "join(process.cwd(),'copied.ts')"),
    );
    expect(expectFailure(probe()).stderr).toContain('故障を再現できません');
    const once = source.replace(",'src/input.ts']", ", '--dir='+target]");
    await writeFile(path, once);
    const result = expectSuccess(probe()).stdout;
    expect(parsed(result).isolated).toEqual(['outer inner one [1]']);
    const saved = join(f.signalsOutsideRepo, 'copy.json');
    await writeFile(saved, result);
    await writeFile(
      path,
      once
        .replace('expect(Bun.spawnSync', 'expect([0,1].map(()=>Bun.spawnSync')
        .replace('.exitCode).toBe(0)', '.exitCode)).toEqual([0,0])'),
    );
    const twice = improve(
      f,
      ['probe', file, '--at', '10', '--fault', 'copy', '--compare', saved, '--', child],
      {},
    );
    expect(parsed(expectSuccess(twice).stdout).hits).toBe(2);
  });
});

test('probeは同じ子の呼び出し元を分け、外部cpと終了0の出力破損を自動で照合する', async () => {
  const file = 'test/a.test.ts';
  const child = 'scripts/catalog.ts';
  const source =
    header +
    `
import {mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
function load(dir) {
  const result=Bun.spawnSync([process.execPath, 'scripts/catalog.ts', dir]);
  expect(result.exitCode).toBe(0);
  return result.stdout.toString();
}
for(const name of ['a','b']) test(name,()=>{
  const dir=mkdtempSync(join(tmpdir(),'case-'));
  expect(Bun.spawnSync(['cp','src/input.ts',join(dir,'data')]).exitCode).toBe(0);
  expect(JSON.parse(load(dir))).toBe(1);
  expect(JSON.parse(load('src'))).toBe(1);
});
`;
  await installedFixture({ ...files, [child]: 'console.log(1);', [file]: source }, async (f) => {
    const probe = (...options: string[]) =>
      improve(f, ['probe', file, ...options, '--', child], {});
    const saved = join(f.signalsOutsideRepo, 'before.json');
    const result = expectSuccess(probe()).stdout;
    expect(parsed(result).checks).toMatchObject([
      { fault: 'repeat', failed: ['b'] },
      { fault: 'copy', isolated: ['a', 'b'] },
      { fault: 'output', failed: ['a', 'b'] },
      { fault: 'value', failed: ['a', 'b'] },
      { fault: 'repeat', failed: ['b'] },
      { fault: 'output', failed: ['a', 'b'] },
      { fault: 'value', failed: ['a', 'b'] },
    ]);
    await writeFile(saved, result);
    await writeFile(join(f.repo, file), '\n' + source);
    expectSuccess(probe('--compare', saved));
    await writeFile(join(f.repo, file), source.replace("['a','b']", "['b','a']"));
    expect(expectFailure(probe('--compare', saved)).stderr).toContain(
      '故障の検出結果が変わりました',
    );
    await writeFile(
      join(f.repo, file),
      source.replace('expect(JSON.parse(load(dir))).toBe(1);', 'load(dir);'),
    );
    expect(expectFailure(probe('--fault', 'output')).stderr).toContain('故障を再現できません');
    await writeFile(
      join(f.repo, file),
      source.replace('expect(JSON.parse(load(dir))).toBe(1);', ''),
    );
    expect(expectFailure(probe('--compare', saved)).stderr).toContain('検査対象:');
  });
});

test('probeはシェル内で成功したcpだけを拾い、子が返すJSONの構造を保って値を壊す', async () => {
  const file = 'test/value.test.ts';
  const child = 'scripts/values.ts';
  const source =
    header +
    `
import {mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
test('value',()=>{
  const dir=mkdtempSync(join(tmpdir(),'copy space-'));
  const dest=join(dir,'copy.txt');
  const cp=Bun.spawnSync(['/bin/sh','-c','cd "$1" && cp "$2" copy.txt; exit 0','sh',dir,join(process.cwd(),'src/input.ts')]);
  expect(cp.exitCode).toBe(0);
  const result=Bun.spawnSync([process.execPath,'scripts/values.ts',dest]);
  expect(result.exitCode).toBe(0);
  const data=JSON.parse(result.stdout.toString());
  expect(Object.keys(data)).toEqual(['n','true','s']);
  expect(data.true.map(v=>typeof v)).toEqual(['boolean','object']);
  expect(typeof data.s).toBe('string');
  expect(typeof data.n).toBe('number');
  expect(data.n).toBe(7);
});
`;
  const emit = "JSON.stringify({n:7,true:[false,null],s:'hello'},null,2)";
  await installedFixture(
    { ...files, [child]: 'console.log(' + emit + ');', [file]: source },
    async (f) => {
      const probe = (fault: string) =>
        improve(f, ['probe', file, '--fault', fault, '--', child], {});
      expect(parsed(expectSuccess(probe('copy')).stdout).checks).toMatchObject([
        { isolated: ['value'] },
      ]);
      expect(parsed(expectSuccess(probe('value')).stdout).checks).toMatchObject([
        { failed: ['value'] },
      ]);
      const weak = source.replace('expect(data.n).toBe(7);', '');
      await writeFile(join(f.repo, file), weak);
      expect(expectFailure(probe('value')).stderr).toContain('故障を入れてもテストが通りました');
      for (const check of ["expect(data.s).toBe('hello');", 'expect(data.true[0]).toBe(false);']) {
        await writeFile(join(f.repo, file), source.replace('expect(data.n).toBe(7);', check));
        expectSuccess(probe('value'));
      }
      await writeFile(join(f.repo, child), 'process.stdout.write(' + emit + ');');
      await writeFile(
        join(f.repo, file),
        source.replace('src/input.ts', 'absent.ts').replace('cd "$1"', 'cd "$1" && touch copy.txt'),
      );
      expect(expectFailure(probe('copy')).stderr).toContain('故障を再現できません');
      expectSuccess(probe('value'));
    },
  );
});

test('probe valueは分割されたキーと数値を保ち、対話中に1行ずつ値だけを変える', async () => {
  const file = 'test/chat.test.ts';
  const child = 'scripts/chat.ts';
  const chat = `
import {createInterface} from 'node:readline';
process.stdout.write('name? ');
for await(const line of createInterface({input:process.stdin})){
  for(const part of ['{','"n"',':','1','2','3','}', '\\n']) process.stdout.write(part);
}
`;
  const source =
    header +
    `
import {createInterface} from 'node:readline';
import {spawn} from 'node:child_process';
test('chat',async()=>{
  const p=spawn(process.execPath,['scripts/chat.ts']);
  const closed=new Promise(resolve=>p.once('close',resolve));
  try {
    const prompt=await new Promise(resolve=>{
      const timer=setTimeout(()=>resolve('timeout'),1500);
      p.stdout.once('data',data=>{clearTimeout(timer);resolve(data.toString())});
    });
    expect(prompt).toBe('name? ');
    const reader=createInterface({input:p.stdout})[Symbol.asyncIterator]();
    for(let i=0;i<2;i++){
      p.stdin.write('next\\n');
      const data=JSON.parse((await reader.next()).value);
      expect(typeof data.n).toBe('number');
      if(i===1) expect(data.n).toBe(123);
    }
  } finally {
    p.stdin.end();
    await closed;
  }
});
`;
  await installedFixture({ ...files, [child]: chat, [file]: source }, async (f) => {
    const probe = () => improve(f, ['probe', file, '--fault', 'value', '--', child], {});
    await writeFile(
      join(f.repo, file),
      source.replace('expect(data.n).toBe(123);', 'expect(data.n).toBeNumber();'),
    );
    expect(expectFailure(probe()).stderr).toContain('故障を入れてもテストが通りました');
    await writeFile(join(f.repo, file), source);
    expect(parsed(expectSuccess(probe()).stdout).checks).toMatchObject([
      { hits: 2, failed: ['chat'] },
    ]);
  });
});

test('probe copyはshの絶対パスのcpを成功時だけ記録し、外部スクリプトを変えない', async () => {
  const file = 'test/shell.test.ts';
  const child = 'scripts/child.ts';
  const script = 'scripts/copy file.sh';
  const body = '#!/bin/sh\ncd "$1" && /bin/cp "$2" copy.txt; exit 0\n';
  const source =
    header +
    `
import {mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
test('copy',()=>{
  const dir=mkdtempSync(join(tmpdir(),'case space-'));
  const result=Bun.spawnSync(['/bin/sh','scripts/copy file.sh',dir,join(process.cwd(),'src/input.ts')]);
  expect(result.exitCode).toBe(0);
  expect(Bun.spawnSync([process.execPath,'scripts/child.ts',join(dir,'copy.txt')]).exitCode).toBe(0);
});
`;
  await installedFixture(
    { ...files, [file]: source, [child]: 'process.exit(0)', [script]: body },
    async (f) => {
      const probe = () => improve(f, ['probe', file, '--fault', 'copy', '--', child], {});
      const path = join(f.repo, script);
      for (const cmd of ["'scripts/copy file.sh'", "'-c'," + JSON.stringify(body) + ",'sh'"]) {
        await writeFile(join(f.repo, file), source.replace("'scripts/copy file.sh'", cmd));
        expect(parsed(expectSuccess(probe()).stdout).checks).toMatchObject([
          { isolated: ['copy'] },
        ]);
      }
      expect(await readFile(path, 'utf8')).toBe(body);
      await writeFile(join(f.repo, file), source);
      for (const line of [
        'touch copy.txt; /bin/cp missing copy.txt; exit 0',
        'touch copy.txt; echo "/bin/cp src copy.txt"',
      ]) {
        await writeFile(path, 'cd "$1" && ' + line);
        expect(expectFailure(probe()).stderr).toContain('対象の起動条件');
      }
    },
  );
});

for (const call of [
  'fs.copyFileSync(source, target)',
  'await fs.promises.cp(source, target)',
  'await new Promise((done, fail) => fs.copyFile(source, target, err => err ? fail(err) : done()))',
]) {
  test('probe copyは成功したコピーだけを対象にする: ' + call, async () => {
    const file = 'test/a.test.ts';
    const child = 'scripts/catalog.ts';
    const source =
      header +
      `
import fs from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
test('copy', async () => {
  const target = join(tmpdir(), 'existing');
  fs.writeFileSync(target, 'old');
  const source = 'src/input.ts';
  try { ${call}; } catch (error) { expect(error.code).toBe('ENOENT'); }
  expect(Bun.spawnSync([process.execPath, 'scripts/catalog.ts', target]).exitCode).toBe(0);
});
`;
    await installedFixture({ ...files, [file]: source, [child]: 'process.exit(0);' }, async (f) => {
      const args = ['probe', file, '--fault', 'copy'];
      const saved = join(f.signalsOutsideRepo, 'copy.json');
      const baseline = expectSuccess(improve(f, [...args, '--', child], {}));
      await writeFile(saved, baseline.stdout);
      await writeFile(join(f.repo, file), source.replace('src/input.ts', 'src/absent.ts'));
      const result = improve(f, [...args, '--compare', saved, '--', child], {});
      expect(expectFailure(result).stderr).toContain('故障を再現できません');
    });
  });
}
