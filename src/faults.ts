import assert from 'node:assert/strict';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { probeCases, probeCommand } from './bun-report.ts';
import { commandRunner } from './command.ts';
import { matchesAny, readConfig, repoPath } from './config.ts';
import { bunTestCopies } from './mutation-copy.ts';
import { assertObject, assertRepoRelativePath, nonblank, readObject, sha256 } from './values.ts';

function readPlan(root: string, path: string) {
  const { test, module, faults, ...unknown } = readObject(resolve(root, path));
  assert(!Object.keys(unknown).length, '故障定義の未知のキー: ' + Object.keys(unknown).join(', '));
  assert(nonblank(test) && nonblank(module) && test !== module, 'testとmoduleを指定してください');
  for (const file of [test, module]) {
    assertRepoRelativePath(file);
    assert(
      !file.split('/').some((part) => part === '.git' || part === 'node_modules') &&
        repoPath(root, file) === file,
      '実ファイルを指定してください: ' + file,
    );
  }
  const source = readFileSync(join(root, module), 'utf8');
  assert(Array.isArray(faults) && faults.length, 'faultsに故障を指定してください');
  const changes = faults.map((entry: unknown, index) => {
    assertObject(entry);
    const { from, to, filter, ...extra } = entry;
    assert(!Object.keys(extra).length, '故障の未知のキー: ' + Object.keys(extra).join(', '));
    assert(
      nonblank(from) &&
        typeof to === 'string' &&
        from !== to &&
        (filter === undefined || nonblank(filter)),
      '故障定義が不正です: ' + (index + 1),
    );
    assert(
      source.includes(from) && source.indexOf(from) === source.lastIndexOf(from),
      '置換箇所は1か所にしてください: ' + (index + 1),
    );
    return { from, to, filter: filter ?? '' };
  });
  return { source, request: { test, module, hash: sha256(source), faults: changes } };
}

export async function checkFaults(root: string, path: string, compare?: string, inspect = false) {
  const config = readConfig(root);
  assert(config.runner === 'bun' && process.versions.bun, 'faultsはBun専用です');
  const { source, request: plan } = readPlan(root, path);
  const request = {
    ...plan,
    prepare: config.prepare,
    bunArgs: config.bunArgs,
    testArgs: config.testArgs,
  };
  const { test, module } = request;
  assert(matchesAny(test, config.testGlobs), '対象テストを指定してください');
  if (inspect) {
    assert(
      request.faults.length === 1 && request.faults[0]?.filter === '',
      '調査にはfilterなしの故障を1件指定してください',
    );
  }
  const before = compare === undefined ? undefined : readObject(resolve(root, compare));
  if (before) {
    assert(isDeepStrictEqual(before.request, request), '比較元と検査条件または実装が異なります');
  }
  const run = commandRunner('improve faults');
  const withCopy = bunTestCopies(root);
  function execute(filter: string, body: string) {
    return withCopy(async (copy) => {
      const options = { cwd: copy.root, env: copy.env, stdout: 'capture' as const };
      if (!inspect && config.prepare.length) {
        await run(config.prepare, options);
      }
      const target = join(copy.root, module);
      assert(
        realpathSync(target) === target && readFileSync(target, 'utf8') === source,
        '写しの実装が異なります',
      );
      if (body !== source) {
        writeFileSync(target, body);
      }
      if (inspect && config.prepare.length) {
        await run(config.prepare, options);
        assert(
          realpathSync(target) === target && readFileSync(target, 'utf8') === body,
          'prepare後の実装が異なるため故障を確認できません',
        );
      }
      const argv = probeCommand(config, test, copy.report);
      if (filter) {
        argv.push('-t', filter);
      }
      const { code, signal } = await run(argv, {
        ...options,
        env: inspect ? { ...copy.env, CI: 'true' } : copy.env,
        allowFailure: true,
      });
      const result = probeCases(
        readFileSync(copy.report, 'utf8'),
        copy.root,
        test,
        inspect ? 'inspect' : 'probe',
      );
      assert(!signal && code === (result.failed.length ? 1 : 0), '終了コードとJUnitが一致しません');
      return result;
    });
  }
  const results = await Array.fromAsync(request.faults, async ({ from, to, filter }, index) => {
    const normal = await execute(filter, source);
    assert(!normal.failed.length, '通常実行で失敗しました: ' + normal.failed.join(', '));
    const result = await execute(
      filter,
      source.replace(from, () => to),
    );
    assert(isDeepStrictEqual(result.tests, normal.tests), '故障を入れるとテスト名が変わりました');
    assert(inspect || result.failed.length, '故障を入れてもテストが通りました: ' + (index + 1));
    return result;
  });
  if (before) {
    assert(isDeepStrictEqual(before.results, results), '故障の検出結果が変わりました');
  }
  return { request, results };
}
