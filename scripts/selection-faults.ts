import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const publication = 'record-publication.ts';
const verification = 'verified.ts';
const assurance = ['extra.test.ts'];

const checks = {
  concurrent: `const { mergeRecords } = await import('./record-publication.ts');
    const empty = {entries:new Map(),invalidated:new Map()};
    const latest = {...empty,entries:new Map([['a',{basis:'new',inputs:{}}]])};
    const borrowed = new Map([['a',{basis:'old',inputs:{},failed:true}]]);
    return mergeRecords(empty,latest,borrowed,'rev',borrowed).entries.get('a').basis === 'new'`,
  verified: `const { unchangedFiles } = await import('./verified.ts');
    return unchangedFiles([['a','1']],{a:'1',b:'2'}).size === 0`,
  child: `const child = Bun.spawnSync(['node','-p',"require('fs').readFileSync('child.txt','utf8')"]);
    if(child.exitCode !== 0) throw Error('child failed');
    return child.stdout.toString().trim() === 'ok'`,
  reader: "return (await Bun.file('child.txt').text()).length > 0",
  conditional: `const branch = await Bun.file('branch.txt').text();
    return (await import('./' + branch + '.ts')).default === 1`,
  move: "return await Bun.file('original.txt').exists()",
  stale: "return await Bun.file('ignored.txt').text() === 'ok'",
  config: "return JSON.parse(await Bun.file('.rein/config.json').text()).bunWorkers === 1",
  weak: "return Number(await Bun.file('price.txt').text()) > 0",
};

export const quality = Object.keys(checks).map((name) => name + '.test.ts');
export const excluded = assurance;

export function setup(root: string, omit: boolean) {
  const write = (file: string, value: string) => writeFileSync(join(root, file), value);
  mkdirSync(join(root, '.rein'), { recursive: true });
  write('package.json', JSON.stringify({ packageManager: 'bun@' + Bun.version }));
  write('.gitignore', 'ignored.txt\n');
  write(
    '.rein/config.json',
    JSON.stringify({
      runner: 'bun',
      testGlobs: ['*.test.ts'],
      bunWorkers: 1,
      assurance,
      dependencies: omit ? [] : [{ inputs: ['child.txt'], tests: ['child.test.ts'] }],
    }),
  );
  for (const file of [publication, verification]) {
    write(file, readFileSync(join(import.meta.dir, '../src', file), 'utf8'));
  }
  for (const file of ['child.txt', 'ignored.txt', 'original.txt']) {
    write(file, 'ok');
  }
  write('branch.txt', 'good');
  write('good.ts', 'export default 1');
  write('bad.ts', 'export default 0');
  write('price.txt', '10');
  write('extra.test.ts', "import {test} from 'bun:test';test('assurance',()=>{});");
  for (const [name, body] of Object.entries(checks)) {
    write(
      name + '.test.ts',
      `import {test,expect} from 'bun:test';
    async function check(){${body}}
    test('${name}',async()=>{
      const ok=await check();
      console.log('RESULT ${name}.test.ts '+ok);
      expect(ok).toBe(true);
    });`,
    );
  }
  function replace(file: string, from: string, to: string) {
    const source = readFileSync(join(root, file), 'utf8');
    assert.equal(source.split(from).length, 2, file);
    write(file, source.replace(from, to));
  }
  return {
    verified: () =>
      replace(
        verification,
        '!recorded || Object.keys(recorded).some((path) => !paths.has(path))',
        '!recorded',
      ),
    child: () => write('child.txt', 'broken'),
    weak: () => write('price.txt', '20'),
    stale: () => {
      write('ignored.txt', 'broken');
      write('price.txt', '20');
    },
    concurrent: () =>
      replace(
        publication,
        'if (changed && next !== undefined && borrowed?.get(file) === next)',
        'if (false)',
      ),
    conditional: () => write('branch.txt', 'bad'),
    deletion: () => unlinkSync(join(root, 'original.txt')),
    move: () => renameSync(join(root, 'original.txt'), join(root, 'moved.txt')),
    config: () => replace('.rein/config.json', '"bunWorkers":1', '"bunWorkers":2'),
  };
}
