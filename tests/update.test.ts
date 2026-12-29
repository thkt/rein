import assert from 'node:assert/strict';
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { setup, snapshot } from './support/rein-batch.ts';
import { baseEnv, checkoutFixture, fixture, header } from './support/runner-affected.ts';
import type { Fixture } from './support/runner-affected.ts';
import { mutatorVersion } from './support/rein-skill.ts';
import { expectSuccess } from './support/command-exit.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

const packageWithoutScripts = {
  private: true,
  type: 'module',
  packageManager: 'bun@1.4.4',
  devDependencies: { '@mizchi/mutator': mutatorVersion },
};
const feedbackConfig = {
  runner: 'bun',
  base: 'main',
  collect: [process.execPath, 'scripts/collect.ts'],
  testGlobs: ['test/*.test.ts'],
};
const files = {
  'package.json': JSON.stringify({ ...packageWithoutScripts, scripts: { check: 'bun test test' } }),
  '.rein/config.json': JSON.stringify(feedbackConfig),
  'scripts/collect.ts':
    "import { readdirSync } from 'node:fs'; console.log(JSON.stringify(readdirSync('test').map(p => 'test/' + p)));\n",
  'test/a.test.ts': header + "test('a', () => { expect(1).toBe(1); });\n",
};

function run(f: Fixture, args: string[]) {
  const result = spawnSync(process.execPath, [setup, ...args, '--repo', f.repo], {
    cwd: f.repo,
    encoding: 'utf8',
    timeout: 30000,
    env: baseEnv(f),
  });
  expect(result.error).toBeUndefined();
  return { code: result.status, output: result.stdout + result.stderr };
}

test('applyはcheckのscriptがなくても成功し、AGENTS.mdとCLAUDE.mdを作らない', async () => {
  const pkg = JSON.stringify({ ...packageWithoutScripts, scripts: {} });
  await checkoutFixture({ ...files, 'package.json': pkg }, async (f) => {
    expectSuccess(run(f, ['apply', '--feedback-command', 'bun run check:affected']));
    const after = await snapshot(f.repo);
    expect(after['AGENTS.md']).toBeUndefined();
    expect(after['CLAUDE.md']).toBeUndefined();
  });
});

test('applyは既存のcheckと指示ファイルを保って検査を接続する', async () => {
  const instructions = { 'AGENTS.md': '# Project\n', 'CLAUDE.md': '# Claude\n' };
  await fixture({ ...files, ...instructions }, async (f) => {
    expectSuccess(run(f, ['apply', '--feedback-command', 'bun run check:affected']));
    const after = await snapshot(f.repo);
    const manifest = after['package.json'];
    assert(typeof manifest === 'string');
    expect(after).toEqual({
      ...files,
      ...instructions,
      '.rein/.gitignore': '*\n!.gitignore\n!config.json\n',
      'package.json': manifest,
    });
    expect(JSON.parse(manifest)).toHaveProperty('scripts', {
      check: 'bun test test',
      'check:affected': 'rein affected',
      'check:classification': 'rein classification',
      'check:feedback': 'bun run check:affected',
      mutation: 'rein mutation',
    });
  });
});

test('apply --updateはpackage scriptsを変更せず差分だけを表示する', async () => {
  await fixture(files, async (f) => {
    const changedPackage = await withScripts(f, {
      check: 'bun test test',
      'check:affected': 'echo custom',
    });

    const result = expectSuccess(run(f, ['apply', '--update']));
    expect(result.output).toContain('.rein/.gitignore');
    expect(await Bun.file(join(f.repo, '.rein/.gitignore')).exists()).toBe(false);
    expect(result.output).toContain('check:affected: echo custom →');
    expect(result.output).toContain('check:classification: (未定義) →');
    expect(result.output).toContain('check:feedback: (未定義)');
    expect(result.output).toContain(
      'package.jsonは変更しません。差分: mutation: (未定義) → rein mutation',
    );
    expect(await readFile(join(f.repo, 'package.json'), 'utf8')).toBe(changedPackage);
  });
});

async function withScripts(f: Fixture, scripts: Record<string, string>) {
  const body = `${JSON.stringify({ ...packageWithoutScripts, scripts })}\n`;
  await writeFile(join(f.repo, 'package.json'), body);
  return body;
}

test('別名のコマンドをreinと誤認して接続せず、既存のscriptを保つ', async () => {
  await fixture(files, async (f) => {
    const body = await withScripts(f, {
      check: 'bun test test',
      'check:affected': 'other-rein affected',
    });
    const result = run(f, ['apply', '--feedback-command', 'bun run check:affected']);
    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain('既存コマンドと衝突しています: check:affected');
    expect(await readFile(join(f.repo, 'package.json'), 'utf8')).toBe(body);
  });
});
