import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { probeCases, probeCommand } from './bun-report.ts';
import { commandRunner } from './command.ts';
import { matchesAny, readConfig, repoPath } from './config.ts';
import { recorderPath } from './installed.ts';
import { withTemporaryDirectory } from './mutation-copy.ts';
import type { ProbeFault, ProbeTarget } from './record-modules.ts';
import { assertRepoRelativePath, readObject, assertObject, nonblank } from './values.ts';

export async function probe(
  root: string,
  file: string,
  command: string[],
  fault: ProbeFault | undefined,
  compare: string | undefined,
  filter: string | undefined,
  line: string | undefined,
) {
  const config = readConfig(root);
  assert(config.runner === 'bun' && process.versions.bun, 'probeはBun専用です');
  const [child, ...args] = validatedCommand(root, file, command, config.testGlobs);
  const request = { file, filter: filter ?? '', command: [child, ...args], fault: fault ?? 'all' };
  const before = compare === undefined ? undefined : readObject(resolve(root, compare));
  if (before) {
    assert(isDeepStrictEqual(before.request, request), '比較元と検査条件が異なります');
  }
  const run = commandRunner(fileURLToPath(import.meta.url), 'improve probe');
  if (config.prepare.length) {
    await run(config.prepare, { stdout: 'capture' });
  }
  const dir = mkdtempSync(join(tmpdir(), 'rein-probe-'));
  function writePreload(target: ProbeTarget, log: string, preload: string) {
    const recorder = pathToFileURL(join(root, recorderPath)).href;
    if (target.fault === 'value') {
      writeFileSync(
        log + '.ts',
        `import {probeJson} from ${JSON.stringify(recorder)}; probeJson(${JSON.stringify(log)});`,
      );
    }
    if (target.fault === 'output') {
      writeFileSync(
        log + '.ts',
        `import {appendFileSync} from 'node:fs'; process.stdout.write('!rein-invalid!'); appendFileSync(${JSON.stringify(log)},'1');`,
      );
    }

    writeFileSync(
      preload,
      `import { probeChild } from ${JSON.stringify(recorder)}; await probeChild(${JSON.stringify([join(root, child), ...args])},${JSON.stringify(target)},${JSON.stringify(log)},${JSON.stringify(join(root, file))});`,
    );
  }
  async function execute(target?: ProbeTarget, name?: string) {
    const batch = mkdtempSync(join(dir, 'run-'));
    const report = join(batch, 'result.xml');
    const preload = join(batch, 'inject.ts');
    const log = join(batch, 'hits');
    if (target) {
      writePreload(target, log, preload);
    }
    const argv = probeCommand(config, file, report, target ? preload : undefined);
    if (name !== undefined) {
      argv.push('-t', '^' + RegExp.escape(name) + '$');
    } else if (filter !== undefined) {
      argv.push('-t', filter);
    }
    const env = probeEnvironment(batch, target?.fault);
    const { code, signal } = await run(argv, {
      stdout: 'capture',
      allowFailure: true,
      env,
    });
    assert(
      !signal && (code === 0 || code === 1) && existsSync(report),
      'テスト結果を取得できません',
    );
    const { tests, failed } = probeCases(readFileSync(report, 'utf8'), root, file);
    assert(code === (failed.length ? 1 : 0), '終了コードとJUnitが一致しません');
    if (name !== undefined) {
      assert(isDeepStrictEqual(tests, [name]), '単独実行できません: ' + name);
    }
    if (!target || target.fault === 'observe') {
      assert(!failed.length, '通常実行で失敗しました: ' + failed.join(', '));
    }
    const trace = existsSync(log) ? readFileSync(log, 'utf8') : '';
    return { tests, failed, trace };
  }
  async function check(normal: string[], target: { site: string; fault: ProbeFault }) {
    const { tests, failed, trace } = await execute(target);
    assert(isDeepStrictEqual(normal, tests), '故障を入れるとテスト名が変わりました');
    const label = `${target.fault} ${target.site}`;
    assert(trace.length, '故障を再現できません。対象に故障を入れられませんでした: ' + label);
    assert(failed.length, '故障を再現できません。故障を入れてもテストが通りました: ' + label);
    const isolated: string[] = [];
    if (target.fault === 'copy') {
      await Array.fromAsync(failed, async (name) => {
        await execute(undefined, name);
        const single = await execute(target, name);
        assert(
          single.trace.length && single.failed.length,
          '単独実行で故障を再現できません: ' + name,
        );
        isolated.push(name);
      });
    }
    return { failed, isolated, hits: trace.length };
  }
  try {
    if (line !== undefined && fault !== undefined) {
      const { tests } = await execute();
      const result = await check(tests, { fault, site: line });
      if (before) {
        assert(
          isDeepStrictEqual(before.tests, tests) &&
            isDeepStrictEqual(before.failed, result.failed) &&
            isDeepStrictEqual(before.isolated, result.isolated),
          '故障の検出結果が変わりました: ' + JSON.stringify(result),
        );
      }
      return { request, tests, ...result };
    }
    const { tests, trace } = await execute({ fault: 'observe' });
    const targets = probeTargets(trace, fault);
    const previous = before && previousChecks(before, targets);
    const checks = await Array.fromAsync(targets, async (target) => ({
      ...target,
      ...(await check(tests, target)),
    }));
    if (previous) {
      assert(
        isDeepStrictEqual(previous.tests, tests) &&
          isDeepStrictEqual(previous.results, outcomes(checks)),
        '故障の検出結果が変わりました: ' + JSON.stringify(checks),
      );
    }
    return { request, tests, checks };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function probeTargets(trace: string, fault: ProbeFault | undefined) {
  const sites = new Map<string, { calls: number; copy: boolean }>();
  for (const row of trace.trim().split('\n').filter(Boolean)) {
    const event: unknown = JSON.parse(row);
    assertObject(event);
    assert(nonblank(event.site), '起動した行を特定できません');
    const data = sites.get(event.site) ?? { calls: 0, copy: false };
    data.calls++;
    data.copy ||= event.copied === true;
    sites.set(event.site, data);
  }
  const targets: { site: string; fault: ProbeFault }[] = [];
  for (const [site, { calls, copy }] of sites) {
    if (calls > 1) {
      targets.push({ site, fault: 'repeat' });
    }
    if (copy) {
      targets.push({ site, fault: 'copy' });
    }
    targets.push({ site, fault: 'output' }, { site, fault: 'value' });
  }
  const selected = fault ? targets.filter((item) => item.fault === fault) : targets;
  assert(selected.length, '故障を再現できません。対象の起動条件を確認してください');
  return selected;
}

const outcomes = (items: unknown[]) =>
  items.map((item) => {
    assertObject(item);
    return [item.fault, item.failed, item.isolated];
  });

function previousChecks(before: Record<string, unknown>, targets: { fault: ProbeFault }[]) {
  assert(Array.isArray(before.checks), '比較元に自動検査の記録がありません');
  const results = outcomes(before.checks);
  const expected = results.map(([fault]) => fault);
  const actual = targets.map((item) => item.fault);
  assert(
    isDeepStrictEqual(expected, actual),
    `故障の検出結果が変わりました。検査対象: ${expected.join(', ')} → ${actual.join(', ')}`,
  );
  return { tests: before.tests, results };
}

function validatedCommand(
  root: string,
  file: string,
  command: string[],
  globs: string[],
): [string, ...string[]] {
  const [script, ...args] = command;
  assert(
    script !== undefined && script !== '' && existsSync(resolve(root, script)),
    '子プロセスのスクリプトがありません',
  );
  const child = repoPath(root, script);
  assertRepoRelativePath(child);
  assertRepoRelativePath(file);
  assert(
    matchesAny(file, globs) && repoPath(root, file) === file && existsSync(join(root, file)),
    '対象テストを指定してください',
  );
  return [child, ...args];
}

function trackShellCopies(batch: string, env: NodeJS.ProcessEnv) {
  const bin = join(batch, 'bin');
  mkdirSync(bin);
  writeFileSync(join(batch, 'hits.copies'), '');
  const record = [
    'for dest do :; done',
    'case "$dest" in /*) ;; *) dest="$PWD/$dest";; esac',
    'printf "%s\\000" "$dest" >> "$bin/../hits.copies"',
    '',
  ];
  const install = (name: string, command: string[]) =>
    writeFileSync(join(bin, name), ['#!/bin/sh', 'bin=${0%/*}', ...command, ...record].join('\n'), {
      mode: 0o700,
    });
  install('cp', [
    'case "$PATH" in *"$bin:"*) ;; *) exit 127;; esac',
    'PATH=${PATH%%"$bin:"*}${PATH#*"$bin:"}',
    'command cp "$@" || exit "$?"',
  ]);
  install('absolute-cp', ['"$@" || exit "$?"']);
  env.PATH = bin + ':' + (env.PATH ?? '/usr/bin:/bin');
}

function probeEnvironment(batch: string, fault: ProbeTarget['fault'] | undefined) {
  const temporary = join(batch, 'tmp');
  mkdirSync(temporary);
  const env = withTemporaryDirectory(process.env, temporary);
  if (process.platform !== 'win32' && (fault === 'observe' || fault === 'copy')) {
    trackShellCopies(batch, env);
  }
  return env;
}
