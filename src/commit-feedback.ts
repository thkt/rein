import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { inventory, listFiles } from './commit-fingerprint.ts';
import { gitOutput } from './git.ts';
import { optionalObject, errorMessage } from './values.ts';
import { detectPackageManager, packageScripts } from './inspect.ts';
import { configName } from './config.ts';

const outputLimit = 64 * 1024 * 1024;
const keptHeadLength = 2000;
const keptTailLength = 8000;
const reasonOutputLimit = keptHeadLength + keptTailLength;

export function targets(top: string, snapshot?: 'index' | 'commit') {
  const files = snapshot ? inventory(top, snapshot === 'index') : undefined;
  const paths =
    files?.paths ??
    new Set(
      (gitOutput(top, [...listFiles, '--', configName, `*/${configName}`]) ?? '').split('\0'),
    );
  const directories = [...paths]
    .filter(
      (path) =>
        (path === configName || path.endsWith('/' + configName)) && existsSync(join(top, path)),
    )
    .map((path) => dirname(dirname(path)))
    .filter(
      (directory) =>
        typeof packageScripts(join(top, directory))['check:feedback'] === 'string' &&
        hookEnabled(top, directory),
    )
    .sort();
  return { directories, files };
}

function hookEnabled(top: string, directory: string) {
  const config = optionalObject(join(top, directory, configName));
  return config?.commitHook !== false;
}

function shortenedOutput(output: string, root: string, manager: string) {
  if (output.length <= reasonOutputLimit) {
    return output;
  }
  const omitted = output.length - reasonOutputLimit;
  const omission = `[check:feedbackの出力のうち、途中の${omitted}文字を省きました。全体は${root}で${manager} run check:feedbackを実行すると見られます]`;
  return [output.slice(0, keptHeadLength), omission, output.slice(-keptTailLength)].join('\n');
}

export function checkDirectory(
  top: string,
  directory: string,
  failures: string[],
  notices: string[],
) {
  const skip = (reason: string) => {
    notices.push(`rein commit hook: ${directory}のcheck:feedbackを実行しません: ${reason}`);
    return false;
  };
  const root = join(top, directory);
  const pkg = optionalObject(join(root, 'package.json'));
  let detected;
  try {
    detected = detectPackageManager(root, top, pkg?.packageManager);
  } catch (error) {
    return skip(errorMessage(error));
  }
  if (detected.packageManager === null) {
    return skip(detected.reason);
  }
  const manager = detected.packageManager;
  const result = spawnSync(manager, ['run', 'check:feedback'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: outputLimit,
  });
  if (result.error !== undefined && 'code' in result.error && result.error.code === 'ENOENT') {
    return skip(`${manager}を起動できません: ${result.error.message}`);
  }
  if (result.status === 0) {
    return true;
  }
  const output = [result.stdout, result.stderr, result.error?.message]
    .filter((part) => typeof part === 'string' && part.length > 0)
    .join('\n');
  failures.push(
    `${directory}: check:feedbackが失敗しました\n${shortenedOutput(output, root, manager)}`,
  );
  return false;
}

function touches(paths: Set<string>, directory: string) {
  if (directory === '.') {
    return paths.size > 0;
  }
  const prefix = `${directory}/`;
  return paths
    .values()
    .some(
      (path) =>
        path.startsWith(prefix) || prefix.startsWith(path.endsWith('/') ? path : `${path}/`),
    );
}

export function checkingDirectories(
  top: string,
  directories: string[],
  touched: Set<string> | undefined,
  beforeFailures?: string[],
) {
  if (touched === undefined || directories.every((directory) => touches(touched, directory))) {
    return directories;
  }
  const status = gitOutput(
    top,
    [
      'status',
      '--porcelain=v1',
      '-z',
      '--no-renames',
      ...(beforeFailures ? ['--untracked-files=all'] : []),
    ],
    { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  );
  if (status === undefined) {
    return directories;
  }
  const paths = new Set(touched);
  const entries = new Set(status.split('\0'));
  for (const entry of entries) {
    if (entry === '') {
      continue;
    }
    const path = entry.slice(3);
    paths.add(path);
    if (
      beforeFailures &&
      (/^[A-Z]{2}/.test(entry) || (entry.startsWith('D ') && entries.has(`?? ${path}`))) &&
      directories.some((directory) => directory === '.' || path.startsWith(`${directory}/`))
    ) {
      beforeFailures.push(
        `ステージと作業ツリーの内容が異なります: ${JSON.stringify(path)}。差分を確認し、両者を揃えてからcommitを単独で実行してください`,
      );
      return [];
    }
  }
  return directories.filter((directory) => touches(paths, directory));
}
