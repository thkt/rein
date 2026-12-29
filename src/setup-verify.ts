import { receiptStatus } from './setup-verification.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdtempDisposableSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fullVariable } from './changes.ts';
import { codexHooks } from './codex-hooks.ts';
import { classification } from './classification.ts';
import { readConfig } from './config.ts';
import { inspectManaged } from './inspect.ts';
import { executionRuntime, verificationPath } from './installed.ts';
import { readBunSuites } from './bun-report.ts';
import { commandRunner } from './command.ts';
import { unreadInputs } from './unread-inputs.ts';
import { optionalObject, readObject, errorMessage, hasErrorCode } from './values.ts';

function readJunit(report: string) {
  try {
    return readFileSync(report, 'utf8');
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) {
      assert.fail('比較のコマンドがJUnitを書かずに終わりました');
    }
    throw error;
  }
}

export async function compareTests(root: string, argv: string[]) {
  assert(argv[0] === 'bun' && argv.includes('test'), '--の後にbun testのargvが必要です');
  const config = readConfig(root);
  assert(config.runner === 'bun', 'compare-testsはBunだけで使用できます');
  const run = commandRunner('rein setup compare-testsを同じ引数で再実行');
  const { all } = await classification(root, config, run);
  using directory = mkdtempDisposableSync(join(tmpdir(), 'rein-compare-'));
  const report = join(directory.path, 'junit.xml');
  await run([...argv, '--reporter=junit', '--reporter-outfile', report], {
    cwd: root,
    stdout: 'capture',
    allowFailure: true,
  });
  const { suites } = readBunSuites(readJunit(report), root);
  for (const [file, suite] of suites) {
    if (suite.attributes.tests === '0') {
      suites.delete(file);
    }
  }
  const listed = new Set(all);
  const missing = [...listed.difference(suites)];
  const extra = [...suites.keys()].filter((path) => !listed.has(path)).sort();
  console.log(JSON.stringify({ missing, extra }));
  process.exitCode = missing.length + extra.length === 0 ? 0 : 1;
}

async function verifyProject(repo: string, top: string) {
  const { packageManager } = inspectManaged(repo, top);
  const runtime = executionRuntime();
  const run = commandRunner('rein setup verifyを同じ引数で再実行');
  async function check(script: 'check:classification' | 'check:affected' | 'check:feedback') {
    const operation = script === 'check:classification' ? 'classification' : 'affected';
    using temporary = mkdtempDisposableSync(join(tmpdir(), 'rein-verify-'));
    const directory = temporary.path;
    const runtimeDir = join(directory, 'runtime');
    const { code, stdout } = await run([packageManager, 'run', script], {
      cwd: repo,
      stdout: 'capture',
      allowFailure: true,
      env: {
        ...process.env,
        REIN_VERIFY_DIR: directory,
        REIN_VERIFY_RUNTIME_DIR: runtimeDir,
        ...(operation === 'affected' ? { [fullVariable]: '1' } : {}),
      },
    });
    assert(code === 0, `${script}が失敗しました\n${stdout}`);
    const expected =
      operation === 'classification' ? '分類' : 'check:affectedによる全qualityの実行';
    const receipts = verificationPath(runtimeDir, repo, operation);
    const status = receiptStatus(
      existsSync(verificationPath(directory, repo, operation)),
      () => (existsSync(receipts) ? readdirSync(receipts) : []),
      (file) => readObject(join(receipts, file)),
      runtime,
    );
    assert(
      status !== 'legacy',
      `${script}で実行先を照合できません。旧版のReinまたは環境変数の引き継ぎ漏れがないか、対象とworkspaceのnode_modules/.bin、PATH、scriptsを確認してください`,
    );
    assert(
      status !== 'missing',
      `${script}は終了0でしたが、このpackageで${expected}を確認できません。package.jsonのscriptsと環境変数の引き継ぎを確認してください。reinの導入とPATHを確認してください`,
    );
    if (status !== 'verified') {
      assert.fail(
        `${script}で起動したReinまたはBunがsetupと異なります。対象のnode_modules/.binとPATHを確認してください。実行先: ${JSON.stringify(status.mismatch)}、期待: ${JSON.stringify(runtime)}`,
      );
    }
  }
  await check('check:classification');
  await check('check:affected');
  await check('check:feedback');
  return { reinRuntime: runtime, unreadInputs: await unreadInputs(repo, run) };
}

export async function verify(repo: string, top: string, codex: boolean) {
  if (!codex || optionalObject(join(repo, '.rein/config.json'))?.commitHook === false) {
    console.log(JSON.stringify(await verifyProject(repo, top), null, 2));
    return;
  }
  let project;
  try {
    readConfig(repo);
    project = { projectPassed: true, ...(await verifyProject(repo, top)) };
  } catch (error) {
    project = { projectPassed: false, projectError: errorMessage(error) };
  }
  const hooks = await codexHooks(repo);
  console.log(JSON.stringify({ ...project, codexHooks: hooks }, null, 2));
  if (!project.projectPassed || !hooks.ready) {
    process.exitCode = 1;
  }
}
