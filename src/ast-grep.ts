import { isRecord, readObject } from './values.ts';
import { packageScripts } from './inspect.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { PackageManager } from './installed.ts';

const astGrepPackage = '@ast-grep/cli';

const astGrepConfig = 'sgconfig.yml';

const astGrepDirectories = {
  ruleDirectory: 'ast-grep/rules',
  testDirectory: 'ast-grep/rule-tests',
};

const astGrepScanBeforeFeedback = 'ast-grep scan && ';

const lintCommands = {
  npm: {
    install: ['install', '--save-dev', '--save-exact', astGrepPackage],
  },
  pnpm: {
    install: [
      'add',
      '--save-dev',
      '--save-exact',
      `--allow-build=${astGrepPackage}`,
      astGrepPackage,
    ],
  },
  bun: {
    install: ['add', '--dev', '--exact', '--trust', astGrepPackage],
  },
} satisfies Record<PackageManager, unknown>;

export function initAstGrep(root: string, manager: PackageManager) {
  if (existsSync(join(root, astGrepConfig))) {
    return { created: false };
  }
  const feedback = packageScripts(root)['check:feedback'];
  assert(typeof feedback === 'string', 'package.jsonのscriptsにcheck:feedbackがありません');
  const installed = spawnSync(manager, lintCommands[manager].install, {
    cwd: root,
    stdio: ['ignore', 2, 2],
  });
  assert(installed.status === 0, `${astGrepPackage}を入れられません。何も足していません`);
  const packagePath = join(root, 'package.json');
  const pkg = readObject(packagePath);
  const scripts = {
    ...(isRecord(pkg.scripts) ? pkg.scripts : {}),
    'check:feedback': astGrepScanBeforeFeedback + feedback,
  };
  writeFileSync(packagePath, `${JSON.stringify({ ...pkg, scripts }, null, 2)}\n`);
  const { ruleDirectory, testDirectory } = astGrepDirectories;
  mkdirSync(join(root, ruleDirectory), { recursive: true });
  mkdirSync(join(root, testDirectory), { recursive: true });
  writeFileSync(
    join(root, astGrepConfig),
    `ruleDirs:\n  - ${ruleDirectory}\ntestConfigs:\n  - testDir: ${testDirectory}\n`,
  );
  return { created: true, ...astGrepDirectories };
}
