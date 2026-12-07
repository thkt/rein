import assert from 'node:assert/strict';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { legacyConfigDiagnostic } from './config.ts';
import { defaultBase, gitOutput } from './git.ts';
import { packageManagers } from './installed.ts';
import { nearestLockfiles } from './lockfiles.ts';
import type { PackageManager } from './installed.ts';
import { optionalObject, isRecord, readObject, errorMessage, stringRecord } from './values.ts';

/** rootを含むGit checkoutのルート。gitはリンクを解決したパスを返すため、比べる側も解決したパスを使う。 */
export function gitRoot(root: string) {
  const top = gitOutput(root, ['rev-parse', '--show-toplevel']);
  assert(top !== undefined, '--repoはGit checkoutの中のディレクトリを指定してください');
  return realpathSync(top);
}

type Inherited = { lockfiles: string[]; declared: unknown };
type DetectedManager =
  | { packageManager: PackageManager; inherited?: Inherited }
  | { packageManager: null; reason: string };

const rejectedManager = (reason: string) => ({ packageManager: null, reason });

/** rootの宣言とlockfileを優先する。どちらもなければいちばん近い祖先のlockfileと宣言を使う。 */
export function detectPackageManager(
  root: string,
  top: string,
  localDeclaration: unknown,
): DetectedManager {
  let declared = localDeclaration;
  const { directory, files } = nearestLockfiles(root, typeof declared === 'string' ? root : top);
  let source = 'package.json';
  let where = '';
  let inherited: Inherited | undefined;
  if (directory !== root && files.length) {
    const local = relative(root, directory).split(sep).join('/');
    source = local + '/package.json';
    const manifest = join(directory, 'package.json');
    declared = undefined;
    if (existsSync(manifest)) {
      try {
        declared = readObject(manifest).packageManager;
      } catch (error) {
        assert.fail(`${source}を読めません: ${errorMessage(error)}`);
      }
    }
    where = `（${local}で判定）`;
    inherited = { lockfiles: files.map((file) => file.path), declared };
  }
  const names = files.map((file) => file.manager);
  if (typeof declared === 'string') {
    const name = declared.split('@')[0];
    if (!name) {
      return rejectedManager(
        `${source}のpackageManagerの値「${declared}」からpackage managerを読み取れません`,
      );
    }
    names.unshift(name);
  }
  const [hint, ...others] = new Set(names);
  if (hint === undefined) {
    return rejectedManager(
      'package managerを判定できません。package.jsonのpackageManagerかlockfileが必要です',
    );
  }
  if (others.length > 0) {
    return rejectedManager(
      `package managerの指定が競合しています: ${[hint, ...others].join(', ')}${where}`,
    );
  }
  const packageManager = packageManagers.find((manager) => manager === hint);
  return packageManager === undefined
    ? rejectedManager(
        `${hint}には対応していません。対応するのは${packageManagers.join('・')}です${where}`,
      )
    : { packageManager, inherited };
}

export function packageScripts(root: string): Record<string, unknown> {
  const pkg = optionalObject(join(root, 'package.json'));
  return isRecord(pkg?.scripts) ? pkg.scripts : {};
}

export function inspect(root: string) {
  const pkg = readObject(join(root, 'package.json'));
  const scripts = stringRecord(pkg.scripts ?? {});
  const devDependencies = stringRecord(pkg.devDependencies ?? {});
  const dependencies = stringRecord(pkg.dependencies ?? {});
  // 設定はGitのルートにも置かれる。rootがその下なら、ルートの分は../で始まるパスになる。
  const top = gitRoot(root);
  const manager = detectPackageManager(root, top, pkg.packageManager);
  const inherited = manager.packageManager === null ? undefined : manager.inherited;
  const configFiles = [...new Set([root, top])].flatMap((directory) =>
    readdirSync(directory, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() &&
          /(?:config|lock|mise|bunfig|\.rein\.json|eslint|prettier|biome|oxlint|oxfmt|fallow)/.test(
            entry.name,
          ),
      )
      .map((entry) => relative(root, join(directory, entry.name))),
  );
  const workflow = join(top, '.github/workflows');
  if (existsSync(workflow)) {
    configFiles.push(...readdirSync(workflow).map((name) => relative(root, join(workflow, name))));
  }
  const comparison = defaultBase(root);
  const legacy = legacyConfigDiagnostic(root);
  return {
    packageManager: manager.packageManager,
    // 祖先のlockfileで判定したときの、そのlockfileのパス。rootで判定したときはnullである。
    packageManagerFrom: inherited?.lockfiles ?? null,
    base: comparison.base,
    scripts,
    devDependencies,
    dependencies,
    // 判定に使った祖先のlockfileは、Gitのルートより近い祖先にあっても返す。
    configFiles: [...new Set([...configFiles, ...(inherited?.lockfiles ?? [])])].sort(),
    runtime: pkg.engines ?? pkg.packageManager ?? inherited?.declared ?? null,
    tools: Object.keys({ ...dependencies, ...devDependencies }).filter((name) =>
      /eslint|prettier|biome|oxlint|oxfmt|fallow|typescript|vitest/.test(name),
    ),
    diagnostics: [
      ...(manager.packageManager === null ? [manager.reason] : []),
      ...(comparison.base === null ? [`比較元を決められません。${comparison.reason}`] : []),
      ...(legacy === undefined ? [] : [legacy]),
    ],
    pkg,
    manager,
  };
}

export type ManagedInspection = ReturnType<typeof inspectManaged>;

export function inspectManaged(root: string) {
  const inspected = inspect(root);
  const { manager } = inspected;
  if (manager.packageManager === null) {
    assert.fail(`package managerを選択できません: ${manager.reason}`);
  }
  return { ...inspected, packageManager: manager.packageManager };
}
