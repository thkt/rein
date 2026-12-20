import assert from 'node:assert/strict';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { probeCases, probeCommand } from './bun-report.ts';
import { commandRunner } from './command.ts';
import { matchesAny, readConfig, repoPath } from './config.ts';
import { bunTestCopies, CopyCancelled } from './mutation-copy.ts';
import {
  assertObject,
  assertRepoRelativePath,
  errorMessage,
  isStringArray,
  nonblank,
  readObject,
  sha256,
} from './values.ts';

function readPlan(root: string, path: string | Record<string, unknown>, review: boolean) {
  const { test, module, faults, ...unknown } =
    typeof path === 'string' ? readObject(resolve(root, path)) : path;
  assert(!Object.keys(unknown).length, '故障定義の未知のキー: ' + Object.keys(unknown).join(', '));
  const files = review && Array.isArray(test) ? test : [test];
  assert(
    isStringArray(files) &&
      files.length &&
      new Set(files).size === files.length &&
      nonblank(module) &&
      !files.includes(module),
    'testとmoduleを指定してください',
  );
  for (const file of [...files, module]) {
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
      review || (source.includes(from) && source.indexOf(from) === source.lastIndexOf(from)),
      '置換箇所は1か所にしてください: ' + (index + 1),
    );
    return { from, to, filter: filter ?? '' };
  });
  return {
    source,
    files,
    request: { test: review ? files : test, module, hash: sha256(source), faults: changes },
  };
}

export async function checkFaults(
  root: string,
  path: string | Record<string, unknown>,
  compare?: string,
  mode: 'inspect' | 'review' | 'probe' = 'probe',
) {
  const review = mode === 'review';
  const inspect = mode !== 'probe';
  const config = readConfig(root);
  assert(config.runner === 'bun' && process.versions.bun, 'faultsはBun専用です');
  const { source, files, request: plan } = readPlan(root, path, review);
  const request = {
    ...plan,
    prepare: config.prepare,
    bunArgs: config.bunArgs,
    testArgs: config.testArgs,
  };
  const { module } = request;
  for (const test of files) {
    assert(matchesAny(test, config.testGlobs), '対象テストを指定してください');
  }
  if (review) {
    assert(
      request.faults.every((f) => !f.filter),
      'reviewにはfilterなしの故障を指定してください',
    );
  } else if (inspect) {
    assert(
      request.faults.length === 1 && request.faults[0]?.filter === '',
      '調査にはfilterなしの故障を1件指定してください',
    );
  }
  const before = compare === undefined ? undefined : readObject(resolve(root, compare));
  if (before && !review) {
    assert(isDeepStrictEqual(before.request, request), '比較元と検査条件または実装が異なります');
  }
  const run = commandRunner('improve faults');
  const withCopy = bunTestCopies(root);
  function execute(test: string, filter: string, body: string) {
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
      const result = probeCases(readFileSync(copy.report, 'utf8'), copy.root, test, mode);
      assert(!signal && code === (result.failed.length ? 1 : 0), '終了コードとJUnitが一致しません');
      return result;
    });
  }
  async function observe(test: string, { from, to, filter }: (typeof request.faults)[number]) {
    const normal = await execute(test, filter, source);
    assert(!normal.failed.length, '通常実行で失敗しました: ' + normal.failed.join(', '));
    const result = await execute(
      test,
      filter,
      source.replace(from, () => to),
    );
    assert(isDeepStrictEqual(result.tests, normal.tests), '故障を入れるとテスト名が変わりました');
    return result;
  }
  if (review) {
    const results = await Array.fromAsync(request.faults, async (fault, index) => {
      try {
        assert(
          source.includes(fault.from) &&
            source.indexOf(fault.from) === source.lastIndexOf(fault.from),
          '置換箇所は1か所にしてください',
        );
        const previous = before && baseline(before, request, index, files);
        const after = await Array.fromAsync(files, async (file) => ({
          file,
          ...(await observe(file, fault)),
        }));
        if (!previous) {
          return { after };
        }
        const detected = after.some((row) => row.failed.length) ? 'retained' : 'lost';
        const status = previous.some((row) => row.failed.length) ? detected : 'previously-missed';
        return { status, before: previous, after };
      } catch (error) {
        if (error instanceof CopyCancelled) {
          throw error;
        }
        return { status: 'incomparable', reason: errorMessage(error) };
      }
    });
    return { request, results };
  }
  const [test] = files;
  assert(test !== undefined);
  const results = await Array.fromAsync(request.faults, async (fault, index) => {
    const result = await observe(test, fault);
    assert(inspect || result.failed.length, '故障を入れてもテストが通りました: ' + (index + 1));
    return result;
  });
  if (before) {
    assert(isDeepStrictEqual(before.results, results), '故障の検出結果が変わりました');
  }
  return { request, results };
}

function baseline(
  before: Record<string, unknown>,
  request: unknown,
  index: number,
  files: string[],
) {
  assert(isDeepStrictEqual(before.request, request), '比較元と検査条件または実装が異なります');
  assert(Array.isArray(before.results), '比較元の結果がありません');
  const result: unknown = before.results[index];
  assertObject(result);
  const { after } = result;
  assert(
    Array.isArray(after) && after.length === files.length,
    '比較元で全ファイルを確認できません',
  );
  return after.map((row: unknown, i) => {
    assertObject(row);
    const { file, tests, failed } = row;
    assert(
      file === files[i] &&
        isStringArray(tests) &&
        tests.length &&
        new Set(tests).size === tests.length &&
        isStringArray(failed) &&
        failed.every((name) => tests.includes(name)),
      '比較元の実行結果が不正です',
    );
    return { file, tests, failed };
  });
}
