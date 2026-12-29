import { setupReinIgnore } from './installed.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { bunfigHasUnsupportedMutationSettings } from './bunfig.ts';
import { classification } from './classification.ts';
import { readConfig } from './config.ts';
import type { FeedbackConfig } from './config.ts';
import pkg from '../package.json' with { type: 'json' };
import { inspect } from './inspect.ts';
import type { ManagedInspection } from './inspect.ts';
import { callsOperation } from './installed.ts';
import type { PackageManager } from './installed.ts';
import { commandRunner } from './command.ts';

const mutatorVersion = pkg.devDependencies['@mizchi/mutator'];

export function install(root: string, inspected: ManagedInspection, packages: string[]) {
  assert(packages.length > 0, '--package NAME@固定バージョンを指定してください');
  const installed = { ...inspected.dependencies, ...inspected.devDependencies };
  const requested = new Map<string, string>();
  for (const spec of packages) {
    const match = /^(oxlint|oxfmt|fallow)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(spec);
    assert(match, `自動導入はoxlint・oxfmt・fallowの固定バージョンだけに対応します: ${spec}`);
    const [, name = '', version] = match;
    assert(version !== undefined && version !== '');
    assert(
      !requested.has(name) || requested.get(name) === version,
      `複数のバージョンが指定されています: ${name}`,
    );
    const current = installed[name];
    assert(
      current === undefined || current === version,
      `既存のバージョンを置換しません: ${name}=${current}`,
    );
    requested.set(name, version);
  }
  const missing = [...requested].filter(([name]) => installed[name] === undefined);
  if (missing.length === 0) {
    console.log('指定した固定バージョンは導入済みです。変更しません');
    return;
  }
  addDevDependencies(root, inspected.packageManager, missing);
}

function addDevDependencies(
  root: string,
  packageManager: PackageManager,
  packages: [string, string][],
) {
  const specs = packages.map(([name, version]) => `${name}@${version}`);
  const pnpmWorkspaceRoot =
    packageManager === 'pnpm' && existsSync(join(root, 'pnpm-workspace.yaml'))
      ? ['--workspace-root']
      : [];
  const args = [
    ...{
      bun: ['add', '--dev', '--exact'],
      npm: ['install', '--save-dev', '--save-exact'],
      pnpm: ['add', '--save-dev', '--save-exact'],
    }[packageManager],
    ...pnpmWorkspaceRoot,
    ...specs,
  ];
  console.log(`導入: ${packageManager} ${args.join(' ')}`);
  const result = spawnSync(packageManager, args, { cwd: root, stdio: 'inherit' });
  assert(
    !result.error && result.status === 0,
    `依存導入未完了: ${specs.join(', ')}; ${String(result.error ?? result.signal ?? result.status)}。部分変更を保持しています。package.jsonとlockfileを確認してください`,
  );
  const after = inspect(root);
  assert(
    packages.every(([name, version]) => after.devDependencies[name] === version),
    '導入後のdevDependenciesが指定した固定バージョンと一致しません',
  );
  return after;
}

const mutator = '@mizchi/mutator';

function needsMutator(config: FeedbackConfig, inspected: ManagedInspection) {
  if (!config.mutation) {
    return false;
  }
  const declared = [inspected.devDependencies[mutator], inspected.dependencies[mutator]];
  const different = declared.find((version) => version !== undefined && version !== mutatorVersion);
  assert(
    different === undefined,
    `既存のバージョンを置換しません: ${mutator}=${different}。${mutatorVersion}にそろえるか、.rein/config.jsonのmutationをfalseにしてください`,
  );
  return declared.every((version) => version === undefined);
}

export function reconcileCommands(
  config: FeedbackConfig,
  scripts: Record<string, string>,
  feedback?: string,
) {
  const commands: Record<string, string> = {};
  function propose(name: string, command: string) {
    commands[name] = command;
    const current = scripts[name];
    if (current === command) {
      return;
    }
    if (feedback === undefined) {
      console.log(
        `package.jsonは変更しません。差分: ${name}: ${current ?? '(未定義)'} → ${command}`,
      );
    } else {
      const optOut =
        name === 'mutation'
          ? '。.rein/config.jsonのmutationをfalseにすると、mutationを接続しません'
          : '';
      assert(current === undefined, `既存コマンドと衝突しています: ${name}${optOut}`);
    }
  }
  function connect(name: string, operation: string) {
    const command = 'rein ' + operation;
    const current = scripts[name];
    propose(name, callsOperation(current, operation) ? current : command);
  }
  connect('check:affected', 'affected');
  connect('check:classification', 'classification');
  if (config.mutation) {
    connect('mutation', 'mutation');
  }
  if (feedback !== undefined) {
    propose('check:feedback', feedback);
  } else if (scripts['check:feedback'] === undefined) {
    console.log('package.jsonは変更しません。差分: check:feedback: (未定義)');
  }
  return commands;
}

export function feedbackExample(manager: PackageManager) {
  return `対象にある自動修正なしの静的検査の後にcheck:affectedを実行します。静的検査がない場合の例: --feedback-command '${manager} run check:affected'
            対象のlintとtypecheckを使う例: --feedback-command '${manager} run lint && ${manager} run typecheck && ${manager} run check:affected'`;
}

export async function apply(
  root: string,
  inspected: ManagedInspection,
  feedback: string,
  retryCommand: string,
) {
  assert(
    feedback,
    `--feedback-commandに診断用コマンドを指定してください。\n${feedbackExample(inspected.packageManager)}`,
  );
  const config = readConfig(root);
  assert(
    !(config.runner === 'bun' && config.mutation && bunfigHasUnsupportedMutationSettings(root)),
    'bunfig.tomlが[install]と[lint]以外の設定を持つため、mutationを接続できません。テストが頼るpreloadは、bunfig.tomlの[test]から.rein/config.jsonのbunArgsへ、--preload=./<根からの相対パス>の形で移してください。移せなければ、.rein/config.jsonのmutationをfalseにしてください',
  );
  const run = commandRunner(retryCommand);
  await classification(root, config, run);
  const commands = reconcileCommands(config, inspected.scripts, feedback);

  const installMutator = needsMutator(config, inspected);
  const current = installMutator
    ? addDevDependencies(root, inspected.packageManager, [[mutator, mutatorVersion]])
    : inspected;
  const nextPackage = { ...current.pkg, scripts: { ...current.scripts, ...commands } };
  if (JSON.stringify(nextPackage) !== JSON.stringify(current.pkg)) {
    writeFileSync(join(root, 'package.json'), `${JSON.stringify(nextPackage, null, 2)}\n`);
  }
  setupReinIgnore(root, false);
  console.log(JSON.stringify({ scripts: commands }));

  console.log('package scriptsを設定しました');
  console.log(
    '導入したブランチでcheck:affectedとcheck:feedbackを実行し、check:affectedが全qualityで成功してassuranceを実行しないこと、check:feedbackが全段通ることを確かめてください',
  );
  if (config.mutation) {
    console.log(
      'mutationを接続しました。qualityが読むソースを1つ選び、mutation <そのパス>を実行して、一覧のJSONを読めることを確かめてください',
    );
  }
  console.log('静的検査・通常check・CIの接続は導入担当が完了してください');
}
