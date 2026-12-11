import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { mutationPreloadPath, recorderPath, runtimePath } from '../src/installed.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

const repoRoot = resolve(import.meta.dir, '..');
const oxlint = join(repoRoot, 'node_modules/.bin/oxlint');

const unusedAndUndefinedConfig = {
  env: { node: true },
  rules: {
    'no-unused-vars': [
      'warn',
      {
        varsIgnorePattern: '^$',
        argsIgnorePattern: '^$',
        caughtErrorsIgnorePattern: '^$',
        destructuredArrayIgnorePattern: '^$',
        ignoreRestSiblings: false,
      },
    ],
  },
  overrides: [{ files: ['**/*.mjs'], rules: { 'no-undef': 'warn' } }],
};

test('導入先に置く生成物は、使わない名前と未定義のglobalを見るOxlintで診断が0件になる。導入するエージェントが、生成物のために導入先のlintの設定を変えずに済むため', () => {
  const directory = mkdtempSync(join(tmpdir(), 'rein-installed-lint-'));
  try {
    const installed = [runtimePath, recorderPath, mutationPreloadPath];
    for (const path of installed) {
      expect(readFileSync(join(repoRoot, path), 'utf8'), path).not.toBe('');
    }
    const configPath = join(directory, 'oxlintrc.json');
    writeFileSync(configPath, JSON.stringify(unusedAndUndefinedConfig));
    const result = spawnSync(oxlint, ['--config', configPath, '--format', 'json', ...installed], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(result.error, result.stderr).toBeUndefined();
    const report: unknown = JSON.parse(result.stdout);
    expect(report, result.stdout).toMatchObject({
      diagnostics: [],
      number_of_files: installed.length,
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
