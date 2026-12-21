import assert from 'node:assert/strict';
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { suites } from './tla-faults.ts';

const root = join(import.meta.dir, '..');
const models = readdirSync(join(root, 'models'))
  .filter((file) => file.endsWith('.tla.ts'))
  .toSorted();
assert.deepEqual(
  models,
  Object.keys(suites)
    .map((name) => name + '.tla.ts')
    .toSorted(),
  'モデルと故障一覧が一致しません',
);

async function check(
  directory: string,
  model: string,
  fault?: { name: string; invariant: string; continueAfterViolation: boolean },
) {
  const flags = fault?.continueAfterViolation === true ? ['-continue'] : [];
  const child = Bun.spawn([join(root, 'node_modules/.bin/tla'), ...flags, model], {
    cwd: directory,
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 120_000,
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const output = stdout + stderr;
  const expected =
    fault === undefined
      ? code === 0 && output.includes('Model checking completed. No error has been found.')
      : code === 12 &&
        output
          .split(/\r?\n/)
          .some(
            (line) =>
              line === `Error: Invariant ${fault.invariant} is violated.` ||
              line === `Error: Invariant ${fault.invariant} is violated by the initial state:`,
          );
  assert(
    expected,
    `${model} ${fault?.name ?? '無変更の実装'} の検査結果が想定と異なります（終了 ${code}）\n${output}`,
  );
}

async function runSuite(name: string, suite: (typeof suites)[string]) {
  const model = `models/${name}.tla.ts`;
  const implementation = `src/${suite.implementation}.ts`;
  const original = readFileSync(join(root, implementation), 'utf8');
  const directory = mkdtempSync(join(tmpdir(), 'rein-tla-mutation-'));
  try {
    cpSync(join(root, 'src'), join(directory, 'src'), { recursive: true });
    mkdirSync(join(directory, 'models'));
    copyFileSync(join(root, model), join(directory, model));
    assert(suite.faults.length > 0, `${model} の故障がありません`);
    await check(directory, model);
    for (const [
      invariant,
      description,
      before,
      after,
      continueAfterViolation = false,
    ] of suite.faults) {
      assert.equal(
        original.split(before).length,
        2,
        `${name} ${description} の置換対象が一意ではありません。 ${implementation} を確認してください`,
      );
      writeFileSync(
        join(directory, implementation),
        original.replace(before, () => after),
      );
      // oxlint-disable-next-line no-await-in-loop
      await check(directory, model, { name: description, invariant, continueAfterViolation });
      console.log(`${name} 検出　${description}`);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const queue = Object.entries(suites);
const count = queue.reduce((sum, [, suite]) => sum + suite.faults.length, 0);
const failed: string[] = [];
async function worker() {
  for (let item = queue.shift(); item; item = queue.shift()) {
    const [name, suite] = item;
    try {
      // oxlint-disable-next-line no-await-in-loop
      await runSuite(name, suite);
    } catch (error) {
      console.error(error);
      failed.push(name);
    }
  }
}
await Promise.all(Array.from({ length: 3 }, worker));
assert.equal(failed.length, 0, `故障検出の検査に失敗しました　${failed.join(', ')}`);
console.log(`${models.length}モデルで${count}件の故障をすべて検出しました`);
