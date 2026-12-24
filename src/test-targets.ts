import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { classification } from './classification.ts';
import { readConfig } from './config.ts';
import type { FeedbackConfig } from './config.ts';
import type { Run } from './command.ts';
import { gitRoot } from './inspect.ts';
import { errorMessage, isRecord, nearestFile, tryRead } from './values.ts';

type TestTargetOptions = {
  tsconfigs: string[];
  linter: string | undefined;
  lintPaths: string[];
};

const outputLimit = 1 << 30;

function execute(
  command: string,
  args: string[],
  cwd: string,
  ignore?: { stream: 'stdout' | 'stderr'; message: string },
) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: outputLimit });
  assert(!result.error, `${command}を起動できません: ${errorMessage(result.error)}`);
  const ignored = ignore !== undefined && result[ignore.stream].includes(ignore.message);
  if (!ignored) {
    assert(
      result.status === 0 || (ignore !== undefined && result.status === 1),
      `${[command, ...args].join(' ')}が終了${result.status ?? 'シグナル'}で終わりました\n${result.stdout}${result.stderr}`,
    );
  }
  return { stdout: result.stdout, stderr: result.stderr, ignored, status: result.status };
}

function commandJson(bin: string, name: string, args: string[], repo: string): unknown {
  const { stdout: text } = execute(bin, args, repo);
  try {
    return JSON.parse(text);
  } catch (error) {
    const source = [name, ...args].join(' ');
    throw new Error(`${source}の出力をJSONとして読めません: ${errorMessage(error)}\n${text}`, {
      cause: error,
    });
  }
}

const canonical = (path: string) => (existsSync(path) ? realpathSync(path) : path);

function listedFiles(stdout: string) {
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => isAbsolute(line))
    .map(canonical);
}

function projectFile(base: string, path: string) {
  const target = resolve(base, path);
  return statSync(target, { throwIfNoEntry: false })?.isDirectory() === true
    ? join(target, 'tsconfig.json')
    : target;
}

function referencedProjects(tsc: string, project: string, repo: string) {
  const shown = commandJson(tsc, 'tsc', ['--showConfig', '-p', project], repo);
  const references = isRecord(shown) && Array.isArray(shown.references) ? shown.references : [];
  return references.flatMap((reference: unknown) => {
    if (!isRecord(reference) || typeof reference.path !== 'string') {
      return [];
    }
    return [projectFile(dirname(project), reference.path)];
  });
}

function tscProjects(tsc: string, repo: string, tsconfigs: string[]) {
  const projects = new Set(tsconfigs.map((path) => projectFile(repo, path)));
  for (const project of projects) {
    for (const reference of referencedProjects(tsc, project, repo)) {
      projects.add(reference);
    }
  }
  return [...projects];
}

function typecheck(
  repo: string,
  top: string,
  config: FeedbackConfig,
  tsconfigs: string[],
  tests: string[],
) {
  if (tsconfigs.length === 0) {
    return { unchecked: '型検査のtsconfigが指定されていません' };
  }
  const tsc = nearestFile(repo, 'node_modules/.bin/tsc', top);
  if (tsc === undefined && config.runner !== 'bun') {
    return {
      unchecked:
        'node_modules/.bin/tscがなく、runnerがbunでないため、型検査の対象は確かめられません',
    };
  }
  const projects =
    tsc === undefined
      ? [...new Set(tsconfigs.map((path) => projectFile(repo, path)))]
      : tscProjects(tsc, repo, tsconfigs);
  const flags = tsc === undefined ? ['check', '--no-script', '-b'] : [];
  const included = new Set<string>();
  for (const project of projects) {
    const { stdout } = execute(tsc ?? 'bun', [...flags, '--listFilesOnly', '-p', project], repo);
    for (const path of listedFiles(stdout)) {
      included.add(path);
    }
  }
  return {
    checker: tsc === undefined ? 'bun check' : 'tsc',
    tsconfigs: projects.map((project) => relative(repo, project)),
    outside: tests.filter((path) => !included.has(canonical(join(repo, path)))),
  };
}

const ignoreMessages = new Map([
  ['oxlint', 'No files found to lint'],
  ['biome', 'These paths were provided but ignored'],
  ['eslint', 'File ignored because'],
]);

function linted(linter: string, ignored: string, bin: string, path: string, repo: string) {
  if (linter === 'oxlint') {
    return !oxlintReport(bin, repo, [path], ignored).excluded;
  }
  const args = linter === 'biome' ? ['lint', path] : [path];
  const { ignored: excluded } = execute(bin, args, repo, {
    stream: linter === 'biome' ? 'stderr' : 'stdout',
    message: ignored,
  });
  if (excluded || linter !== 'eslint') {
    return !excluded;
  }
  return hasActiveRule(commandJson(bin, 'eslint', ['--print-config', path], repo));
}

function hasActiveRule(config: unknown) {
  const rules = isRecord(config) && isRecord(config.rules) ? config.rules : {};
  return Object.values(rules).some((rule) => {
    const severity: unknown = Array.isArray(rule) ? rule[0] : rule;
    return severity !== 'off' && severity !== 0;
  });
}

function bunLint(repo: string, lintPaths: string[], tests: string[]) {
  const flags = ['lint', '--no-script'];
  const { stdout } = execute(
    process.execPath,
    [...flags, '--list-files', '--', ...lintPaths],
    repo,
  );
  const listed = new Set(listedFiles(stdout));
  const included = (path: string) => {
    if (!listed.has(canonical(join(repo, path)))) {
      return false;
    }
    const config = commandJson(process.execPath, 'bun', [...flags, `--print-config=${path}`], repo);
    const oxlintConfig = isRecord(config) && 'categories' in config;
    return oxlintConfig || hasActiveRule(config);
  };
  return { linter: 'bun lint', outside: tests.filter((path) => !included(path)) };
}

function oxlintReport(bin: string, repo: string, paths: string[], message: string) {
  const { stdout, stderr, status } = execute(bin, ['--format=json', '--', ...paths], repo, {
    stream: 'stdout',
    message,
  });
  const excluded = stdout.startsWith(message);
  const json = excluded ? stdout.slice(stdout.indexOf('\n') + 1) : stdout;
  const report = tryRead((): unknown => JSON.parse(json));
  const diagnostics = isRecord(report) ? report.diagnostics : undefined;
  const violations = Array.isArray(diagnostics) && diagnostics.length > 0;
  assert(
    status === 0 || excluded || (status === 1 && violations),
    `${bin}が終了${status ?? 'シグナル'}で終わりました\n${stdout}${stderr}`,
  );
  return {
    excluded,
    count: isRecord(report) && Array.isArray(diagnostics) ? report.number_of_files : undefined,
  };
}

function oxlintTargets(bin: string, repo: string, paths: string[], message: string) {
  if (
    paths.length < 2 ||
    paths.some((path) => /[\r\n\\]/.test(path)) ||
    Buffer.byteLength(paths.join('\0')) > 128 * 1024
  ) {
    return undefined;
  }
  const { count, excluded } = oxlintReport(bin, repo, paths, message);
  if (excluded) {
    return count === 0 ? new Set<string>() : undefined;
  }
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > paths.length) {
    return undefined;
  }
  const requested = new Set(paths);
  if (count === paths.length) {
    return requested;
  }
  const list = execute(bin, ['--debug=files', '--', ...paths], repo, { stream: 'stdout', message });
  if (list.status !== 0) {
    return undefined;
  }
  const included = new Set(
    list.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((path) => relative(repo, resolve(repo, path))),
  );
  return included.size === count && [...included].every((path) => requested.has(path))
    ? included
    : undefined;
}

function lint(repo: string, top: string, options: TestTargetOptions, tests: string[]) {
  const { linter, lintPaths } = options;
  if (linter === undefined) {
    return { unchecked: 'lintのコマンドが指定されていません' };
  }
  if (linter === 'bun') {
    return bunLint(repo, lintPaths, tests);
  }
  const ignored = ignoreMessages.get(linter);
  if (ignored === undefined) {
    return {
      unchecked: `${linter}の対象は確かめられません。確かめられるのはoxlint・ESLint・Biome・bunです`,
    };
  }
  const bin = nearestFile(repo, `node_modules/.bin/${linter}`, top);
  if (bin === undefined) {
    return {
      unchecked: `node_modules/.bin/${linter}が見つからないため、lintの対象は確かめられません`,
    };
  }
  const roots = lintPaths.map((path) => resolve(repo, path));
  const covered = (path: string) => {
    const absolute = join(repo, path);
    return roots.some((root) => absolute === root || absolute.startsWith(root + sep));
  };
  const candidates = tests.filter(covered);
  const included =
    (linter === 'oxlint' ? oxlintTargets(bin, repo, candidates, ignored) : undefined) ??
    new Set(candidates.filter((path) => linted(linter, ignored, bin, path, repo)));
  return {
    linter,
    outside: tests.filter((path) => !included.has(path)),
  };
}

export async function testTargets(repo: string, options: TestTargetOptions, run: Run) {
  assert(
    options.linter === undefined || options.lintPaths.length > 0,
    '--linterを指定するときは、lintのコマンドが検査するパスを--lint-pathで1つ以上指定してください',
  );
  assert(
    options.linter !== undefined || options.lintPaths.length === 0,
    '--lint-pathは--linterと一緒に指定してください',
  );
  for (const path of [...options.tsconfigs, ...options.lintPaths]) {
    assert(!isAbsolute(path), `--repoからの相対パスで指定してください: ${path}`);
  }
  const config = readConfig(repo);
  const { all } = await classification(repo, config, run);
  const top = gitRoot(repo);
  console.log(
    JSON.stringify({
      typecheck: typecheck(repo, top, config, options.tsconfigs, all),
      lint: lint(repo, top, options, all),
    }),
  );
}
