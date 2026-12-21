import assert from 'node:assert/strict';
import {
  readdirSync,
  lstatSync,
  readlinkSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { probeCases, probeCommand } from './bun-report.ts';
import { commandRunner } from './command.ts';
import { matchesAny, readConfig, repoPath } from './config.ts';
import { gitText } from './git.ts';
import { bunTestCopies, CopyCancelled } from './mutation-copy.ts';
import {
  assertObject,
  assertRepoRelativePath,
  errorMessage,
  isRecord,
  isStringArray,
  nonblank,
  readObject,
  sha256,
  tryRead,
} from './values.ts';

function readPlan(root: string, path: string | Record<string, unknown>, review: boolean) {
  const { test, module, faults, ...unknown } =
    typeof path === 'string' ? readObject(resolve(root, path)) : path;
  const fixtures = review && unknown.fixtures !== undefined ? unknown.fixtures : [];
  if (review) {
    delete unknown.fixtures;
  }
  assert(isStringArray(fixtures), 'fixturesにファイル一覧を指定してください');
  assert(!Object.keys(unknown).length, '故障定義の未知のキー: ' + Object.keys(unknown).join(', '));
  const files = review && Array.isArray(test) ? test : [test];
  assert(
    isStringArray(files) &&
      files.length &&
      new Set([...files, ...fixtures]).size === files.length + fixtures.length &&
      nonblank(module) &&
      ![...files, ...fixtures].includes(module),
    'testとmoduleを指定してください',
  );
  for (const file of [...files, ...fixtures, module]) {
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
    fixtures,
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
  const { source, files, fixtures, request: plan } = readPlan(root, path, review);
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
  const conditions = review ? tryRead(() => reviewConditions(root, files, fixtures)) : undefined;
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
        assert(conditions, 'gitlinkまたは作業ツリーの入力を安全に取得できません');
        const previous = before && baseline(before, request, index, files, conditions);
        const after = await Array.fromAsync(files, async (file) => ({
          file,
          ...(await observe(file, fault)),
        }));
        if (!previous) {
          return { after };
        }
        const changes = after.map(({ file, tests }, i) => {
          const old = previous[i];
          assert(old);
          return {
            file,
            added: tests.filter((name) => !old.tests.includes(name)),
            removed: old.tests.filter((name) => !tests.includes(name)),
          };
        });
        const status = comparisonStatus(previous, after);
        return { status, before: previous, after, changes };
      } catch (error) {
        if (error instanceof CopyCancelled) {
          throw error;
        }
        return { status: 'incomparable', reason: errorMessage(error) };
      }
    });
    return {
      request,
      conditions,
      unchecked: [
        'separately installed node_modules',
        'environment',
        'outside project root',
        'ignored files outside copied directories, Git metadata and link targets',
        'changes during execution',
        'prepare outputs',
        'external resources',
        'requirement identity',
      ],
      results,
    };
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
  conditions: ReturnType<typeof reviewConditions>,
) {
  assert(isDeepStrictEqual(before.request, request), '比較元と検査条件または実装が異なります');
  assert(
    !isRecord(before.conditions) || before.conditions.nestedHash === conditions.nestedHash,
    'gitlinkまたは入れ子の作業ツリー・参照コミットが異なります',
  );
  assert(
    isDeepStrictEqual(before.conditions, conditions),
    '比較元の依存先・実行条件が異なるか記録がありません',
  );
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
    assert(Array.isArray(row.failures), '比較元の期待値情報がありません');
    const failures = row.failures.map((failure: unknown) => {
      assertObject(failure);
      const { test, messageHash } = failure;
      assert(
        typeof test === 'string' &&
          failed.includes(test) &&
          typeof messageHash === 'string' &&
          /^[a-f0-9]{64}$/.test(messageHash),
        '比較元の期待値情報が不正です',
      );
      return { test, messageHash };
    });
    assert(
      failed.every((name) => failures.some((f) => f.test === name)),
      '比較元の期待値情報が不足しています',
    );
    return { file, tests, failed, failures };
  });
}

function indexedGitlinks(root: string) {
  const refs = new Map<string, string>();
  for (const entry of gitText(root, ['ls-files', '--stage', '-z']).split('\0')) {
    if (entry.startsWith('160000 ')) {
      const tab = entry.indexOf('\t');
      const ref = entry.slice(7, tab);
      assert(ref.endsWith(' 0'));
      refs.set(entry.slice(tab + 1), ref);
    }
  }
  return refs;
}

function directoryHash(directory: string, requireRepo: boolean, ignored: Set<string>): string {
  const names = readdirSync(directory).sort();
  const entries = [];
  assert(!requireRepo || names.includes('.git'));
  for (const name of names) {
    const path = join(directory, name);
    const stat = lstatSync(path);
    if (name === '.git') {
      assert(!stat.isSymbolicLink());
      assert(gitText(directory, ['rev-parse', '--show-prefix']) === '\n');
      entries.push(['HEAD', gitText(directory, ['rev-parse', '--verify', 'HEAD^{commit}'])]);
    } else if (stat.isDirectory()) {
      entries.push([name, stat.mode, directoryHash(path, false, ignored)]);
    } else if (ignored.has(path)) {
      continue;
    } else if (stat.isSymbolicLink()) {
      entries.push([name, 'link', readlinkSync(path)]);
    } else {
      assert(stat.isFile());
      entries.push([name, stat.mode, sha256(readFileSync(path))]);
    }
  }
  return sha256(JSON.stringify(entries));
}

function parentLinkCheck(root: string) {
  const parents = new Set<string>();
  return (path: string) => {
    let parent = root;
    for (const part of path.split('/').slice(0, -1)) {
      parent = join(parent, part);
      if (!parents.has(parent)) {
        assert(lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink() !== true);
        parents.add(parent);
      }
    }
  };
}

export function reviewConditions(root: string, files: string[], fixtures: string[]) {
  const ignored = new Set([...files, ...fixtures].map((path) => resolve(root, path)));
  const checkParents = parentLinkCheck(root);
  const paths = gitText(root, ['ls-files', '-z', '-co', '--exclude-standard']).split('\0');
  const refs = indexedGitlinks(root);
  const inputs = [];
  const nested = [];
  for (const path of [...new Set(paths)].sort()) {
    if (!path || path.split('/').includes('node_modules')) {
      continue;
    }
    const absolute = resolve(root, path);
    checkParents(path);
    const stat = lstatSync(absolute, { throwIfNoEntry: false });
    assert(!refs.has(path) || stat?.isDirectory() === true);
    if (stat?.isDirectory() === true) {
      nested.push([path, refs.get(path), directoryHash(absolute, refs.has(path), ignored)]);
    } else if (!ignored.has(absolute) && stat?.isFile() === true) {
      inputs.push([path, stat.mode, sha256(readFileSync(absolute))]);
    } else if (!ignored.has(absolute) && stat?.isSymbolicLink() === true) {
      inputs.push([path, 'link', readlinkSync(absolute)]);
    }
  }
  return {
    fixtures,
    bun: process.versions.bun,
    platform: process.platform,
    arch: process.arch,
    ...(nested.length ? { nestedHash: sha256(JSON.stringify(nested)) } : {}),
    inputsHash: sha256(JSON.stringify(inputs)),
  };
}

type Observation = { tests: string[]; failures?: { test: string; messageHash: string }[] };
function failureKeys(rows: Observation[], counterpart: Observation[]) {
  const names = new Set(counterpart.flatMap((row) => row.tests));
  return rows
    .flatMap((row) =>
      (row.failures ?? []).map(({ test, messageHash }) =>
        JSON.stringify([messageHash, names.has(test) ? test : null]),
      ),
    )
    .sort();
}

function comparisonStatus(before: Observation[], after: Observation[]) {
  const previous = failureKeys(before, after);
  const current = failureKeys(after, before);
  if (!previous.length) {
    return 'previously-missed';
  }
  if (!current.length) {
    return 'lost';
  }
  return isDeepStrictEqual(previous, current) ? 'detected-again' : 'changed-failure';
}
