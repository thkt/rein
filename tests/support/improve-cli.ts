import { expect } from 'bun:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expectSuccess } from './command-exit.ts';
import { isRecord } from './json.ts';
import { files, installedFixture, run } from './rein-batch.ts';
import type { Fixture } from './rein-batch.ts';
import { commitFixture, reusableFixture } from './runner-affected.ts';

export function createConfiguredFixture() {
  return reusableFixture(installedFixture, files);
}

export function improve(f: Fixture, args: string[], env: NodeJS.ProcessEnv) {
  return run(f, [join(import.meta.dir, '../../src/runtime.ts'), 'improve', ...args], env, 60_000);
}

export function parsed(stdout: string): Record<string, unknown> {
  const value: unknown = JSON.parse(stdout);
  assert(isRecord(value));
  return value;
}

export async function setScript(f: Fixture, name: string, command: string | undefined) {
  const path = join(f.repo, 'package.json');
  const pkg: unknown = JSON.parse(await readFile(path, 'utf8'));
  assert(isRecord(pkg) && isRecord(pkg.scripts));
  const { [name]: _removed, ...rest } = pkg.scripts;
  pkg.scripts = command === undefined ? rest : { ...rest, [name]: command };
  await writeFile(path, JSON.stringify(pkg));
  commitFixture(f.repo, `script ${name}`);
}

export function startSession(f: Fixture) {
  const { session } = parsed(expectSuccess(improve(f, ['local', 'tests'], {})).stdout);
  assert(typeof session === 'string');
  return ['--session', session];
}

export const aTest = 'test/a.test.ts';
export const bTest = 'test/b.test.ts';

export async function localFixture(f: Fixture) {
  await writeFile(
    join(f.repo, 'judge-local.ts'),
    `
import {readFileSync} from 'node:fs';
const body = (await Array.fromAsync(new Bun.Glob('test/*.test.ts').scan('.'), path => readFileSync(path, 'utf8'))).join(' ');
const report={killed:[],survived:[],uncovered:[],errors:[],timedOut:[]};
for(const key of ['old','new','next','third']){
 const joint=body.includes('left side') && body.includes('right side');
 if(process.env.FAIL_CONTROL && body.includes('left side') && !joint) process.exit(2);
 const detected=key==='old'?!body.includes('lose'):
   (key==='new' && joint) || (body.includes('gain '+key) && !body.includes('disabled '+key));
 const verdict=detected?'killed':'survived';
 const item={key,path:'src/input.ts',line:1,rule:'literal',original:'1',replacement:key};
 if(process.argv.at(-1)===key){
 console.log(JSON.stringify({...item,verdict,...(process.env.UNKNOWN?{unobserved:'unknown'}:{})}));
 process.exit(detected?0:1);
 }
 if(process.env.SKIP!==key) report[process.env.SLOW===key?'timedOut':verdict].push(item);
}
console.log(JSON.stringify(report));
`,
  );
  await setScript(f, 'mutation', 'bun judge-local.ts');
  await setScript(
    f,
    'check:feedback',
    `echo check >> '${f.signalsOutsideRepo}/calls'; if [ "$REIN_FULL" = 1 ]; then bun run check:affected || exit 1; fi; if grep -q executable test/b.test.ts; then chmod +x test/b.test.ts; fi; if grep -q helper test/b.test.ts; then echo parallel > test/ages.ts; fi; if grep -q conflict test/b.test.ts test/a.test.ts; then echo parallel >> test/b.test.ts; fi; ! grep -q reject test/b.test.ts`,
  );
  const items = join(f.signalsOutsideRepo, 'items.json');
  const start = (...args: string[]) => {
    const data = parsed(
      expectSuccess(improve(f, ['local', 'tests', '--module', 'src/input.ts', ...args], {})).stdout,
    );
    assert(typeof data.session === 'string');
    expect(data.complete).toBe(false);
    return ['local', 'tests', '--session', data.session];
  };
  const path = join(f.repo, bTest);
  const edit = async (args: string[], suffix: string, env: NodeJS.ProcessEnv = {}) => {
    const before = await readFile(path, 'utf8');
    await writeFile(items, JSON.stringify([{ path: bTest, before, after: before + suffix }]));
    return improve(f, [...args, '--items', items], env);
  };
  return { start, edit, path };
}
