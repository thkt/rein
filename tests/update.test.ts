import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { generatedVersion } from '../src/installed.ts';
import { writeConfig, setup, snapshot } from './support/rein-batch.ts';
import { baseEnv, commitFixture, fixture, git, header } from './support/runner-affected.ts';
import type { Fixture } from './support/runner-affected.ts';
import { mutatorVersion, pluginManifest, useGeneratedSkill } from './support/rein-skill.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();
useGeneratedSkill();

const runtimePath = 'scripts/rein/runtime.mjs';
const recorderPath = 'scripts/rein/record-modules.ts';
const placed = [runtimePath, recorderPath, 'package.json', '.rein.json'];

const installedVersionLinePattern = /^export const reinVersion = '(\d+)\.(\d+)\.(\d+)';$/m;

test('旧形式の生成物は2行目のバージョンだけを読む', () => {
  expect(generatedVersion('// 生成元: thkt/rein\r\n// バージョン: 0.6.4\r\n')).toBe('0.6.4');
  expect(generatedVersion('\n\n// バージョン: 99.0.0\n')).toBeUndefined();
});

const pluginVersion = pluginManifest().version;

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
  '.rein.json': JSON.stringify(feedbackConfig),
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

async function contents(f: Fixture) {
  const entries = await Promise.all(
    placed.map(async (path) => [path, await readFile(join(f.repo, path), 'utf8')] as const),
  );
  return Object.fromEntries(entries);
}

function olderInstallFixture(body: (f: Fixture, current: Record<string, string>) => Promise<void>) {
  return fixture(files, async (f) => {
    expectSuccess(run(f, ['apply', '--feedback-command', 'bun run check:affected']));
    const current = await contents(f);
    for (const path of [runtimePath, recorderPath]) {
      const older = `${current[path] ?? ''}// older version\n`;
      await writeFile(join(f.repo, path), older);
    }
    commitFixture(f.repo, 'installed from an older version');
    await body(f, current);
  });
}

test('applyは関連実行をcheck:affectedの名前で接続し、test:affectedを接続しない', async () => {
  await fixture(files, async (f) => {
    expectSuccess(run(f, ['apply', '--feedback-command', 'bun run check:affected']));
    expect(JSON.parse(await readFile(join(f.repo, 'package.json'), 'utf8'))).toHaveProperty(
      'scripts',
      {
        check: 'bun test test',
        'check:affected': 'bun scripts/rein/runtime.mjs affected',
        'check:classification': 'bun scripts/rein/runtime.mjs classification',
        'check:feedback': 'bun run check:affected',
        mutation: 'bun scripts/rein/runtime.mjs mutation',
      },
    );
  });
});

test('apply --updateはコミット済みの古い生成物を最新へ置き換え、再実行では変更しない', async () => {
  await olderInstallFixture(async (f, current) => {
    const before = await contents(f);

    const conflict = expectFailure(
      run(f, ['apply', '--feedback-command', 'bun run check:affected']),
    );
    expect(conflict.output).toContain(
      `配置済みファイルと衝突しています: ${runtimePath}, ${recorderPath}`,
    );
    expect(await contents(f)).toEqual(before);

    expectSuccess(run(f, ['apply', '--update']));
    expect(await contents(f)).toEqual(current);

    const withSameVersionAndContent = expectSuccess(run(f, ['apply', '--update']));
    expect(withSameVersionAndContent.output).toContain(
      `生成物は最新です（${pluginVersion}）。変更しません`,
    );
    expect(await contents(f)).toEqual(current);
  });
});

test('applyが配置する実行部と記録器の先頭に、plugin.jsonのversionと同じバージョンがある', async () => {
  await fixture(files, async (f) => {
    expectSuccess(run(f, ['apply', '--feedback-command', 'bun run check:affected']));
    const current = await contents(f);
    for (const path of [runtimePath, recorderPath]) {
      expect((current[path] ?? '').split('\n')[0], path).toBe(
        `export const reinVersion = '${pluginVersion}';`,
      );
    }
  });
});

for (const { name, runner, eol } of [
  { name: '', runner: 'bun', eol: '\n' },
  { name: '実行部だけを配置するVitestのrepoでも、', runner: 'vitest', eol: '\n' },
  { name: '改行をCRLFへ変えるcheckoutでも、', runner: 'bun', eol: '\r\n' },
]) {
  test(`apply --updateは、${name}配置済みのバージョンがプラグインのバージョンより新しければ、どのファイルも書き換えず、プラグインの更新を案内して非ゼロ終了する`, async () => {
    await olderInstallFixture(async (f, current) => {
      await writeConfig(f, { ...feedbackConfig, runner });
      const newer = (current[runtimePath] ?? '')
        .replace(
          installedVersionLinePattern,
          (_, major: string, minor: string, patch: string) =>
            `export const reinVersion = '${major}.${minor}.${Number(patch) + 1}';`,
        )
        .replaceAll('\n', eol);
      await writeFile(join(f.repo, runtimePath), newer);
      commitFixture(f.repo, 'installed from a newer version');
      if (eol === '\r\n') {
        await writeFile(join(f.repo, recorderPath), 'local edit');
      }
      const before = await contents(f);

      const updated = expectFailure(run(f, ['apply', '--update']));
      const installed = installedVersionLinePattern
        .exec(newer.replaceAll('\r', ''))
        ?.slice(1)
        .join('.');
      expect(installed).not.toBe(pluginVersion);
      expect(updated.output).toContain(
        `配置済みの生成物が、このプラグインのバージョン（${pluginVersion}）より新しいため、どのファイルも更新しません。プラグインを更新してから再実行してください: ${runtimePath}（${installed}）`,
      );
      expect(await contents(f), 'ほかの生成物も書き換えない').toEqual(before);
    });
  });
}

test('Vitestの更新ではNode.jsの指定と既存のscriptsを保ち、reinだけをBunで起動する差分を示す', async () => {
  const scripts = {
    'check:classification': 'node scripts/rein/runtime.mjs classification',
    'check:affected': 'node scripts/rein/runtime.mjs affected',
    mutation: 'node scripts/rein/runtime.mjs mutation',
    'check:feedback': 'npm run check:affected',
  };
  const pkg = JSON.stringify({ ...packageWithoutScripts, scripts, engines: { node: '20.x' } });
  await fixture(
    {
      ...files,
      'package.json': pkg,
      '.rein.json': JSON.stringify({ ...feedbackConfig, runner: 'vitest' }),
      '.node-version': '20.20.2',
    },
    async (f) => {
      const updated = expectSuccess(run(f, ['apply', '--update']));
      for (const operation of ['classification', 'affected', 'mutation']) {
        expect(updated.output).toContain(
          'node scripts/rein/runtime.mjs ' +
            operation +
            ' → bun --no-env-file scripts/rein/runtime.mjs ' +
            operation,
        );
      }
      expect(await readFile(join(f.repo, 'package.json'), 'utf8')).toBe(pkg);
      expect(await readFile(join(f.repo, '.node-version'), 'utf8')).toBe('20.20.2');
    },
  );
});

test('apply --updateは旧版・版なし・先頭以外に版を書いた生成物を配置し直す', async () => {
  await fixture(files, async (f) => {
    expectSuccess(run(f, ['apply', '--feedback-command', 'bun run check:affected']));
    const current = await contents(f);
    for (const version of [
      "export const reinVersion = '0.0.1';",
      '',
      "\nexport const reinVersion = '99.0.0';",
    ]) {
      for (const path of [runtimePath, recorderPath]) {
        const rewritten = (current[path] ?? '').replace(installedVersionLinePattern, version);
        expect(rewritten, path).not.toBe(current[path]);
        await writeFile(join(f.repo, path), rewritten);
      }
      commitFixture(f.repo, 'installed from another version');

      const updated = expectSuccess(run(f, ['apply', '--update']));
      expect(updated.output).toContain('生成物を更新しました');
      expect(await contents(f)).toEqual(current);
    }
  });
});

test('applyは内容が食い違う生成物を拒否し、不足する生成物もpackage.jsonも変更しない', async () => {
  await olderInstallFixture(async (f) => {
    await unlink(join(f.repo, runtimePath));
    await writeFile(join(f.repo, 'package.json'), files['package.json']);
    const before = await snapshot(f.repo);

    const result = run(f, ['apply', '--feedback-command', 'bun run check:affected']);
    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain(`配置済みファイルと衝突しています: ${recorderPath}`);
    expect(await snapshot(f.repo)).toEqual(before);
  });
});

test('apply --updateは未コミットの変更がある生成物があれば、どのファイルも変更せず対象を示す', async () => {
  await olderInstallFixture(async (f) => {
    await writeFile(join(f.repo, runtimePath), '// edited by hand\n');
    const before = await contents(f);

    const result = expectFailure(run(f, ['apply', '--update']));
    expect(result.output).toContain(runtimePath);
    expect(result.output).not.toContain(recorderPath);
    expect(await contents(f)).toEqual(before);
  });
});

test('apply --updateはGitが無視する未追跡の生成物も上書きしない', async () => {
  await olderInstallFixture(async (f) => {
    git(f.repo, 'rm', '--cached', recorderPath);
    await writeFile(join(f.repo, '.gitignore'), recorderPath + '\n');
    commitFixture(f.repo, 'ignore recorder');
    await writeFile(join(f.repo, recorderPath), 'local changes\n');
    const before = await contents(f);
    const result = expectFailure(run(f, ['apply', '--update']));
    expect(result.output).toContain('Gitが無視するファイルは退避');
    expect(result.output).toContain(recorderPath);
    expect(await contents(f)).toEqual(before);
  });
});

test('apply --updateは未追跡の生成物があれば全体を止め、存在しなければ配置する', async () => {
  await olderInstallFixture(async (f, current) => {
    git(f.repo, 'rm', '--cached', recorderPath);
    const before = await contents(f);
    const result = expectFailure(run(f, ['apply', '--update']));
    expect(result.output).toContain(recorderPath);
    expect(await contents(f)).toEqual(before);
    await unlink(join(f.repo, recorderPath));
    expect(run(f, ['apply', '--update']).code).toBe(0);
    expect(await contents(f)).toEqual(current);
  });
});

test('apply --updateはpackage scriptsを変更せず差分だけを表示する', async () => {
  await olderInstallFixture(async (f) => {
    const changedPackage = await withScripts(f, {
      check: 'bun test test',
      'check:affected': 'echo custom',
    });

    const result = expectSuccess(run(f, ['apply', '--update']));
    expect(result.output).toContain('check:affected: echo custom →');
    expect(result.output).toContain('check:classification: (未定義) →');
    expect(result.output).toContain('check:feedback: (未定義)');
    expect(result.output).toContain(
      'package.jsonは変更しません。差分: mutation: (未定義) → bun scripts/rein/runtime.mjs mutation',
    );
    expect(await readFile(join(f.repo, 'package.json'), 'utf8')).toBe(changedPackage);
  });
});

const legacyScripts = {
  check: 'bun test test',
  'check:classification': 'bun scripts/rein/runtime.mjs classification',
  'check:feedback': 'bun run lint && bun run test:affected',
};

async function withScripts(f: Fixture, scripts: Record<string, string>) {
  const body = `${JSON.stringify({ ...packageWithoutScripts, scripts })}\n`;
  await writeFile(join(f.repo, 'package.json'), body);
  return body;
}

for (const { wrapping, affected } of [
  { wrapping: '包んでいない', affected: 'bun scripts/rein/runtime.mjs affected' },
  {
    wrapping: '環境変数の読み込みで包んだ',
    affected: 'dotenv -e .env.sample -- bun scripts/rein/runtime.mjs affected',
  },
]) {
  test(`apply --updateは${wrapping}改名前のtest:affectedを変更せず、check:affectedへ移す差分を表示する`, async () => {
    await olderInstallFixture(async (f) => {
      const legacyPackage = await withScripts(f, { ...legacyScripts, 'test:affected': affected });

      const result = expectSuccess(run(f, ['apply', '--update']));
      const lines = result.output.split('\n');
      expect(lines).toContain(
        `package.jsonは変更しません。差分: check:affected: (未定義) → ${affected}`,
      );
      expect(lines).toContain(
        `改名前のscriptは変更しません。差分: test:affected: ${affected} → (削除。check:affectedへ改名)`,
      );
      expect(lines).toContain(
        '改名前のscriptは変更しません。差分: check:feedback: bun run lint && bun run test:affected → bun run lint && bun run check:affected',
      );
      expect(result.output).not.toContain('check:classification:');
      expect(await readFile(join(f.repo, 'package.json'), 'utf8')).toBe(legacyPackage);
    });
  });
}

test('apply --updateは、test:affectedを呼ぶscriptをすべて示し、名前の一部が重なるだけの呼出しは示さない', async () => {
  await olderInstallFixture(async (f) => {
    await withScripts(f, {
      check: 'bun test test',
      'check:classification': 'bun scripts/rein/runtime.mjs classification',
      'check:feedback': 'bun run lint',
      'check:quick': 'bun run test:affected && echo done',
      'test:affected': 'bun scripts/rein/runtime.mjs affected',
      'test:unit': 'bun run test:affected:unit && bun run e2e-test:affected',
    });

    const result = expectSuccess(run(f, ['apply', '--update']));
    expect(result.output.split('\n')).toContain(
      '改名前のscriptは変更しません。差分: check:quick: bun run test:affected && echo done → bun run check:affected && echo done',
    );
    expect(result.output).not.toContain('差分: check:feedback');
    expect(result.output).not.toContain('差分: test:unit');
  });
});

test('apply --updateは、生成するコマンドを含まないcheck:affectedがあっても、包んだ改名前の値を移す先に示す', async () => {
  await olderInstallFixture(async (f) => {
    const wrapped = 'dotenv -e .env.sample -- bun scripts/rein/runtime.mjs affected';
    await withScripts(f, {
      ...legacyScripts,
      'check:affected': 'echo todo',
      'test:affected': wrapped,
    });

    const result = expectSuccess(run(f, ['apply', '--update']));
    expect(result.output.split('\n')).toContain(
      `package.jsonは変更しません。差分: check:affected: echo todo → ${wrapped}`,
    );
  });
});

test('applyは、包んだ改名前のtest:affectedの値をcheck:affectedへ接続し、残る名前を示す', async () => {
  const wrapped = 'dotenv -e .env.sample -- bun scripts/rein/runtime.mjs affected';
  await fixture(
    {
      ...files,
      'package.json': JSON.stringify({
        ...packageWithoutScripts,
        scripts: { check: 'bun test test', 'test:affected': wrapped },
      }),
    },
    async (f) => {
      const applied = expectSuccess(
        run(f, ['apply', '--feedback-command', 'bun run check:affected']),
      );
      expect(JSON.parse(await readFile(join(f.repo, 'package.json'), 'utf8'))).toMatchObject({
        scripts: { 'check:affected': wrapped, 'test:affected': wrapped },
      });
      expect(applied.output.split('\n')).toContain(
        `改名前のscriptは変更しません。差分: test:affected: ${wrapped} → (削除。check:affectedへ改名)`,
      );
    },
  );
});

test('apply --updateは、test:affectedを呼ぶだけのcheck:affectedを書き換えの差分に出さず、前後のhookの改名を示す', async () => {
  await olderInstallFixture(async (f) => {
    const affected = 'bun scripts/rein/runtime.mjs affected';
    await withScripts(f, {
      check: 'bun test test',
      'check:affected': 'bun run test:affected',
      'check:classification': 'bun scripts/rein/runtime.mjs classification',
      'check:feedback': 'bun run check:affected',
      'pretest:affected': 'bun run codegen',
      'test:affected': affected,
    });

    const result = expectSuccess(run(f, ['apply', '--update']));
    const lines = result.output.split('\n');
    expect(lines).toContain(
      `package.jsonは変更しません。差分: check:affected: bun run test:affected → ${affected}`,
    );
    expect(lines).toContain(
      '改名前のscriptは変更しません。差分: pretest:affected: bun run codegen → (precheck:affectedへ改名)',
    );
    expect(result.output).not.toContain('→ bun run check:affected');
  });
});

test('applyは、--feedback-commandがtest:affectedを呼んでいれば、書き換えの差分を示す', async () => {
  await fixture(files, async (f) => {
    const applied = run(f, [
      'apply',
      '--feedback-command',
      'bun run lint && bun run test:affected',
    ]);
    expect(applied.code, applied.output).toBe(0);
    expect(applied.output.split('\n')).toContain(
      '改名前のscriptは変更しません。差分: check:feedback: bun run lint && bun run test:affected → bun run lint && bun run check:affected',
    );
  });
});

test('apply --updateは生成するコマンドを含まないtest:affectedを、改名の差分に出さない', async () => {
  await olderInstallFixture(async (f) => {
    const ownPackage = await withScripts(f, {
      check: 'bun test test',
      'check:affected': 'bun scripts/rein/runtime.mjs affected',
      'check:classification': 'bun scripts/rein/runtime.mjs classification',
      'check:feedback': 'bun run check:affected',
      'test:affected': 'vitest related',
    });

    const result = expectSuccess(run(f, ['apply', '--update']));
    expect(result.output).not.toContain('test:affected');
    expect(await readFile(join(f.repo, 'package.json'), 'utf8')).toBe(ownPackage);
  });
});

test('runnerをBunからVitestへ変えて更新しても配置済みの記録器を残す', async () => {
  await fixture(files, async (f) => {
    expectSuccess(run(f, ['apply', '--feedback-command', 'bun run check:affected']));
    const recorder = await readFile(join(f.repo, recorderPath), 'utf8');
    commitFixture(f.repo, 'Bun runner installed');
    await writeConfig(f, { ...feedbackConfig, runner: 'vitest' });
    expectSuccess(run(f, ['apply', '--update']));
    expect(await readFile(join(f.repo, recorderPath), 'utf8')).toBe(recorder);
  });
});

test('mutationがfalseでもapplyと更新で改善の手順を置かない', async () => {
  const withoutMutation = {
    ...files,
    'package.json': JSON.stringify({
      private: true,
      type: 'module',
      packageManager: 'bun@1.4.4',
      scripts: { check: 'bun test test' },
    }),
    '.rein.json': JSON.stringify({ ...feedbackConfig, mutation: false }),
  };
  await fixture(withoutMutation, async (f) => {
    expectSuccess(run(f, ['apply', '--feedback-command', 'bun run check:affected']));
    expect(existsSync(join(f.repo, 'scripts/rein/improve-tests.md'))).toBe(false);
    const path = join(f.repo, 'scripts/rein/improve-lint.md');
    expect(existsSync(path)).toBe(false);
    commitFixture(f.repo, 'installed');
    expectSuccess(run(f, ['apply', '--update']));
    expect(existsSync(path)).toBe(false);
  });
});
