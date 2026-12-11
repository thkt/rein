import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  generatedVersion,
  installedFiles,
  changedPlacements,
  writePlaced,
  packageManagerToken,
  versionLine,
} from '../src/installed.ts';
import { scanPaths } from '../src/classification.ts';
import { readConfig } from '../src/config.ts';
import { readJson, isRecord } from '../src/values.ts';

const repoRoot = resolve(import.meta.dir, '..');
const banner =
  '// 生成元: thkt/rein scripts/build.ts。直接編集せず、正本を変更して再生成してください\n';
const pluginDirectory = 'plugins/setup-rein';
const skill = `${pluginDirectory}/skills/setup-rein`;
const commitHookPath = 'hooks/commit-hook.mjs';

async function bundle(entry: string, target: 'bun' | 'node', define: Record<string, string> = {}) {
  const { outputs } = await Bun.build({
    entrypoints: [join(repoRoot, entry)],
    root: repoRoot,
    tsconfig: join(repoRoot, 'tsconfig.json'),
    format: 'esm',
    target,
    define,
  });
  const [output] = outputs;
  assert(outputs.length === 1 && output);
  const withoutCommentsBunInserted = new Bun.Transpiler({
    loader: 'js',
    target,
    trimUnusedImports: true,
    tsconfig: { compilerOptions: {} },
  }).transform(await output.text());
  return withoutCommentsBunInserted;
}

export async function generate() {
  const pkg: unknown = readJson(join(repoRoot, 'package.json'));
  assert(isRecord(pkg));
  const plugin: unknown = readJson(join(repoRoot, pluginDirectory, '.claude-plugin/plugin.json'));
  assert(isRecord(plugin));
  const version = String(plugin.version);
  assert(/^\d+\.\d+\.\d+$/.test(version), `plugin.jsonのversionを読めません: ${version}`);
  const header = banner + versionLine(version);
  assert(generatedVersion(header) !== undefined, '生成物の先頭行からバージョンを読めません');
  const match = /^bun@(\d+\.\d+\.\d+)$/.exec(String(pkg.packageManager));
  assert(
    match?.[1] !== undefined && match[1] !== '',
    'package.jsonのpackageManagerからBunのバージョンを読めません',
  );
  assert(isRecord(pkg.devDependencies));
  const mutator = String(pkg.devDependencies['@mizchi/mutator']);
  assert(
    /^\d+\.\d+\.\d+$/.test(mutator),
    `package.jsonのdevDependenciesから@mizchi/mutatorの固定バージョンを読めません: ${mutator}`,
  );
  const files = new Map<string, string>();
  files.set(
    'scripts/setup.mjs',
    header +
      (await bundle('src/setup.ts', 'bun', {
        minimumBun: JSON.stringify(match[1]),
        mutatorVersion: JSON.stringify(mutator),
      })),
  );
  const runtime = await bundle('src/runtime.ts', 'node', {
    targetPackageManager: JSON.stringify(packageManagerToken),
  });
  assert(runtime.includes(packageManagerToken), 'runtimeにpackage managerの置換箇所がありません');
  files.set('scripts/runtime.mjs', header + runtime);
  for (const name of ['record-modules.ts', 'mutation-preload.ts']) {
    files.set(`scripts/${name}`, header + readFileSync(join(repoRoot, 'src', name), 'utf8'));
  }
  return files;
}

export async function generateCommitHook() {
  return banner + (await bundle('src/commit-hook.ts', 'node'));
}

function syncFiles(root: string, check: boolean, files: Iterable<readonly [string, string]>) {
  const stale: string[] = [];
  for (const { path, target, body } of changedPlacements(root, files)) {
    stale.push(path);
    if (!check) {
      writePlaced(target, body);
    }
  }
  return stale;
}

function sync(root: string, check: boolean, files: Map<string, string>) {
  const stale = syncFiles(root, check, files);
  const extra = scanPaths(
    'scripts/',
    (prefix) => {
      const directory = resolve(root, prefix);
      return existsSync(directory) ? readdirSync(directory, { withFileTypes: true }) : [];
    },
    () => true,
  ).filter((path) => !files.has(path));
  return { stale, extra };
}

function syncInstalled(root: string, check: boolean, files: Map<string, string>) {
  const expected = installedFiles(
    (path) => files.get(path) ?? readFileSync(join(root, skill, path), 'utf8'),
    'bun',
    'bun',
    readConfig(root).mutation,
  );
  return syncFiles(root, check, expected);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  if (args.some((arg) => arg !== '--check')) {
    console.error(`未対応の引数: ${JSON.stringify(args)}`);
    process.exit(1);
  }
  const files = await generate();
  const { stale, extra } = sync(join(repoRoot, skill), check, files);
  const hook = `${pluginDirectory}/${commitHookPath}`;
  stale.push(...syncFiles(repoRoot, check, [[hook, await generateCommitHook()]]));
  for (const path of stale) {
    console.error(`${check ? '正本と食い違う生成物' : '生成'}: ${path}`);
  }
  for (const path of extra) {
    console.error(`生成対象外のファイル: ${path}`);
  }
  if (extra.length > 0 || (check && stale.length > 0)) {
    console.error(
      check
        ? '生成物が正本と一致しません。bun run build:reinで再生成してください'
        : '生成対象外のファイルを確認してください',
    );
    process.exitCode = 1;
  }
  const installed = syncInstalled(repoRoot, check, files);
  for (const path of installed) {
    console.error(`${check ? '生成物と食い違う導入版' : '生成'}: ${path}`);
  }
  if (check && installed.length > 0) {
    console.error('導入版を更新してください: bun run build:rein');
    process.exitCode = 1;
  }
}
