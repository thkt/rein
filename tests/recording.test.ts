import { expectPartialQuality, recordEveryQuality } from './support/quality-records.ts';
import { expectOutputToContain, expectOutputNotToContain } from './support/command-output.ts';
import { expect, test } from 'bun:test';
import { appendFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  config,
  files,
  fixture,
  header,
  installed,
  installedFixture,
  run,
} from './support/rein-batch.ts';
import { recordedInputs } from '../src/records.ts';
import { reusableFixture } from './support/runner-affected.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

const base = {
  'package.json': files['package.json'],
  '.rein/config.json': files['.rein/config.json'],
  'scripts/collect.ts': files['scripts/collect.ts'],
};

const expectJapaneseViaMojibakeProofEscapes =
  "expect(value).toBe('\\u65e5\\u672c\\u8a9e\\ud83c\\udf38');";
const json = '{"value":"日本語🌸","count":7,"nested":{"enabled":true}}\n';
const expectJson = `${expectJapaneseViaMojibakeProofEscapes} expect(data.count).toBe(7); expect(data.nested.enabled).toBe(true);`;

test('依存を記録する実行でも、UnicodeとJSONを読むテストの結果を変えず、読んだファイルの変更でそのテストだけを選ぶ', async () => {
  await installedFixture(
    {
      ...base,
      'src/text.ts': "export const value = '日本語🌸';\n",
      'data/value.json': json,
      'test/text.test.ts': `${header}import { value } from '../src/text.ts';
test('text', () => { console.log('RAN_TEXT'); ${expectJapaneseViaMojibakeProofEscapes} });\n`,
      'data/settings.toml': 'name = "feedback"\n',
      'test/toml.test.ts': `${header}import settings from '../data/settings.toml';
test('toml', () => { console.log('RAN_TOML'); expect(settings.name).toBe('feedback'); });\n`,
      'test/json-static.test.ts': `${header}import data from '../data/value.json';
const { value } = data;
test('json static', () => { console.log('RAN_JSON_STATIC'); ${expectJson} });\n`,
      'test/json-dynamic.test.ts': `${header}const { default: data } = await import('../data/value.json');
const { value } = data;
test('json dynamic', () => { console.log('RAN_JSON_DYNAMIC'); ${expectJson} });\n`,
      'test/json-extensionless.test.ts': `${header}import data from '../data/value';
const { value } = data;
test('json extensionless', () => { console.log('RAN_JSON_EXTENSIONLESS'); ${expectJson} });\n`,
      'test/json-dynamic-extensionless.test.ts': `${header}const { default: data } = await import('../data/value');
const { value } = data;
test('json dynamic extensionless', () => { console.log('RAN_JSON_DYNAMIC_EXTENSIONLESS'); ${expectJson} });\n`,
    },
    async (f) => {
      await recordEveryQuality(f, 'quality選択: 6');

      await writeFile(join(f.repo, 'data/value.json'), `${json}\n`);
      const jsonChanged = expectSuccess(run(f, ['run', 'check:affected']));
      expect(jsonChanged.output).toContain('RAN_JSON_STATIC');
      expect(jsonChanged.output).toContain('RAN_JSON_DYNAMIC');
      expect(jsonChanged.output).toContain('RAN_JSON_EXTENSIONLESS');
      expect(jsonChanged.output).toContain('RAN_JSON_DYNAMIC_EXTENSIONLESS');
      expectOutputNotToContain(jsonChanged, 'RAN_TEXT', 'RAN_TOML');
      expect(jsonChanged.output).toContain('quality選択: 4');
      expect(jsonChanged.output).not.toContain('quality全件の理由:');

      await writeFile(join(f.repo, 'data/settings.toml'), 'name = "feedback"\n\n');
      const tomlChanged = expectSuccess(run(f, ['run', 'check:affected']));
      expectPartialQuality(tomlChanged, 5, ['RAN_TOML'], ['RAN_TEXT']);

      await writeFile(
        join(f.repo, 'src/text.ts'),
        "export const value = '日本語🌸';\n// changed\n",
      );
      const textChangedKeepingJsonChange = expectSuccess(run(f, ['run', 'check:affected']));
      expectOutputToContain(textChangedKeepingJsonChange, 'RAN_TEXT', 'quality選択: 6');
      expect(
        textChangedKeepingJsonChange.output,
        'JSONの変更を戻していれば、記録のhashと食い違って全件になる',
      ).not.toContain('quality全件の理由:');
    },
  );
});

test('テストがnode:fsをmockしていても、依存の記録の読み書きを製品の読み込みとして観測させない', async () => {
  await installedFixture(
    {
      ...base,
      'test/state.txt': 'fixture only, no credential\n',
      'test/metadata.ts': `import { statSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
export async function inspect(mode) {
  const path = import.meta.dir + '/state.txt';
  if (mode === 'metadata') return { present: statSync(path).isFile() };
  if (mode === 'read-sync') return readFileSync(path, 'utf8');
  return await readFile(path, 'utf8');
}
`,
      'test/boundary.ts': "export { inspect } from './metadata.ts';\n",
      'test/observe.ts': `import { mock } from 'bun:test';
import * as fs from 'node:fs';
import * as promises from 'node:fs/promises';
const syncRead = fs.readFileSync;
const asyncRead = promises.readFile;
const reads = [];
mock.module('node:fs', () => ({ ...fs, readFileSync(...args) {
  reads.push({ api: 'node:fs.readFileSync', path: String(args[0]) });
  return syncRead(...args);
} }));
mock.module('node:fs/promises', () => ({ ...promises, readFile(...args) {
  reads.push({ api: 'node:fs/promises.readFile', path: String(args[0]) });
  return asyncRead(...args);
} }));
const { inspect } = await import('./boundary.ts');
const value = await inspect(process.argv[2]);
console.log(JSON.stringify({ value, reads }));
`,
      'test/observation.test.ts': `${header}import { spawnSync } from 'node:child_process';
function observe(mode) {
  const child = spawnSync(process.execPath, ['--no-env-file', 'observe.ts', mode], {
    cwd: import.meta.dir, encoding: 'utf8', env: { ...process.env },
  });
  expect(child.status, child.stderr).toBe(0);
  return JSON.parse(child.stdout);
}
const state = import.meta.dir + '/state.txt';
test('metadata lookup is the control not observed as a read', () => {
  expect(observe('metadata')).toEqual({ value: { present: true }, reads: [] });
});
test('sync read is a control observed as a read', () => {
  expect(observe('read-sync')).toEqual({
    value: 'fixture only, no credential\\n',
    reads: [{ api: 'node:fs.readFileSync', path: state }],
  });
});
test('async read is a control observed as a read', () => {
  expect(observe('read-async')).toEqual({
    value: 'fixture only, no credential\\n',
    reads: [{ api: 'node:fs/promises.readFile', path: state }],
  });
});
`,
    },
    async (f) => {
      await recordEveryQuality(f, 'quality選択: 1');
    },
  );
});

test('テストが起動した子のBunが読むJSONを変えると、起動したテストだけを選ぶ', async () => {
  await installedFixture(
    {
      ...base,
      'src/child-data.json': '{"value":2}\n',
      'src/child.ts': "import data from './child-data';\nconsole.log(data.value);\n",
      'test/spawn.test.ts': `${header}import { spawnSync } from 'node:child_process';
test('spawns', () => {
  console.log('RAN_SPAWN');
  const child = spawnSync(process.execPath, ['src/child.ts'], { env: process.env, encoding: 'utf8' });
  expect(child.stdout.trim()).toBe('2');
});\n`,
      'test/other.test.ts': `${header}test('other', () => { console.log('RAN_OTHER'); expect(1).toBe(1); });\n`,
    },
    async (f) => {
      await recordEveryQuality(f, 'quality選択: 2');

      await writeFile(join(f.repo, 'src/child-data.json'), '{"value":2}\n\n');
      const result = expectSuccess(run(f, ['run', 'check:affected']));
      expectPartialQuality(result, 1, ['RAN_SPAWN'], ['RAN_OTHER']);
    },
  );
});

test('テストが起動したBunのプログラムがdetachedで起動した子は、プログラムの終了の後もファイルを書き、そのテストは通る', async () => {
  await installedFixture(
    {
      ...base,
      'src/launcher.ts': `import { spawn } from 'node:child_process';
spawn(process.execPath, ['src/writer.ts', process.argv[2]], { detached: true, stdio: 'ignore' }).unref();\n`,
      'src/writer.ts': `import { writeFileSync } from 'node:fs';
await Bun.sleep(300);
writeFileSync(process.argv[2], 'written');\n`,
      'test/detached.test.ts': `${header}import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
test('detached', async () => {
  const marker = process.env.DETACHED_MARKER;
  const launcher = spawnSync(process.execPath, ['src/launcher.ts', marker], { env: process.env });
  expect(launcher.status).toBe(0);
  const deadline = Date.now() + 2000;
  while (!existsSync(marker) && Date.now() < deadline) await Bun.sleep(50);
  console.log('RAN_DETACHED');
  expect(existsSync(marker)).toBe(true);
});\n`,
    },
    async (f) => {
      await writeFile(join(f.repo, 'seed.txt'), 'seed\n');
      const result = run(f, ['run', 'check:affected'], {
        DETACHED_MARKER: join(f.signalsOutsideRepo, 'detached.txt'),
      });
      expect(result.code, result.output).toBe(0);
      expect(result.output).toContain('RAN_DETACHED');
    },
  );
});

test('同じモジュールを読む2つのテストは、片方のテストの変更ではもう片方を選ばず、モジュールの変更では両方を選ぶ', async () => {
  await installedFixture(
    {
      ...base,
      'src/shared.ts': 'export const value = 3;\n',
      'test/first.test.ts': `${header}test('first', async () => { console.log('RAN_FIRST'); expect((await import('../src/shared.ts')).value).toBe(3); });\n`,
      'test/second.test.ts': `${header}test('second', async () => { console.log('RAN_SECOND'); expect((await import('../src/shared.ts')).value).toBe(3); });\n`,
      'test/third.test.ts': `${header}test('third', () => { console.log('RAN_THIRD'); expect(1).toBe(1); });\n`,
    },
    async (f) => {
      await recordEveryQuality(f, 'quality選択: 3');

      await writeFile(
        join(f.repo, 'test/second.test.ts'),
        `${header}test('second', async () => { console.log('RAN_SECOND'); expect((await import('../src/shared.ts')).value).toBe(3); });\n// changed\n`,
      );
      const testChanged = expectSuccess(run(f, ['run', 'check:affected']));
      expect(testChanged.output).toContain('RAN_SECOND');
      expectOutputNotToContain(testChanged, 'RAN_FIRST', 'RAN_THIRD', 'quality全件の理由:');

      await writeFile(join(f.repo, 'src/shared.ts'), 'export const value = 3;\n// changed\n');
      const moduleChanged = expectSuccess(run(f, ['run', 'check:affected']));
      expectOutputToContain(moduleChanged, 'RAN_FIRST', 'RAN_SECOND');
      expect(moduleChanged.output).not.toContain('RAN_THIRD');
      expect(moduleChanged.output).toContain('quality選択: 2');
      expect(moduleChanged.output).not.toContain('quality全件の理由:');
    },
  );
});

test('qualityがassuranceのテストファイルをimportしていても成功し、assuranceの変更でimportしているqualityだけを選ぶ', async () => {
  const assurance = `${header}export const resource = 1;\ntest('cleanup', () => expect(resource).toBe(1));\n`;
  await installedFixture(
    {
      ...base,
      '.rein/config.json': JSON.stringify({
        ...config,
        assurance: ['test/assurance.test.ts'],
      }),
      'test/assurance.test.ts': assurance,
      'test/uses.test.ts': `${header}import { resource } from './assurance.test.ts';\ntest('uses', () => { console.log('RAN_USES'); expect(resource).toBe(1); });\n`,
      'test/other.test.ts': `${header}test('other', () => { console.log('RAN_OTHER'); expect(1).toBe(1); });\n`,
    },
    async (f) => {
      await recordEveryQuality(f, 'quality選択: 2');

      await writeFile(join(f.repo, 'test/assurance.test.ts'), `${assurance}// changed\n`);
      const changed = expectSuccess(run(f, ['run', 'check:affected']));
      expectPartialQuality(changed, 1, ['RAN_USES'], ['RAN_OTHER']);
    },
  );
});

const importedQualityFixture = reusableFixture(installedFixture, {
  ...base,
  'src/late.ts': 'export const late = 1;\n',
  'src/deep.ts': 'export const helper = 1;\n',
  'test/helper.test.ts': `${header}export const { helper } = await import('../src/' + (process.env.UNSET ?? 'deep') + '.ts');\ntest('helper', () => expect(helper).toBe(1));\n`,
  'test/user.test.ts': `${header}const { helper } = await import('./' + (process.env.UNSET ?? 'helper') + '.test.ts');\nconst { late } = await import('../src/' + (process.env.UNSET ?? 'late') + '.ts');\ntest('user', () => { console.log('RAN_USER'); expect(helper + late).toBe(2); });\n`,
  'test/plain.test.ts': `${header}test('plain', () => { console.log('RAN_PLAIN'); expect(1).toBe(1); });\n`,
});

test('qualityが別のqualityのテストファイルをimportしていても、その後に読むモジュールの変更でimportした側を選ぶ', async () => {
  await importedQualityFixture(async (f) => {
    await recordEveryQuality(f, 'quality選択: 3');

    await writeFile(join(f.repo, 'src/late.ts'), 'export const late = 1;\n// changed\n');
    const changed = expectSuccess(run(f, ['run', 'check:affected']));
    expectPartialQuality(changed, 1, ['RAN_USER'], ['RAN_PLAIN']);
  });
});

for (const path of ['src/deep.ts', 'test/helper.test.ts']) {
  test(`importされたテストファイルが読む${path}の変更で、importされた側とimportした側の両方を選ぶ`, async () => {
    await importedQualityFixture(async (f) => {
      await recordEveryQuality(f, 'quality選択: 3');
      await appendFile(join(f.repo, path), '// changed\n');
      const both = expectSuccess(run(f, ['run', 'check:affected']));
      expectPartialQuality(both, 2, ['RAN_USER'], ['RAN_PLAIN']);
    });
  });
}

test('名前がテストの規則に合わないテストファイルも、依存を記録して関連選択に使う', async () => {
  await installedFixture(
    {
      ...base,
      '.rein/config.json': JSON.stringify({ ...config, testGlobs: ['checks/*.ts'] }),
      'scripts/collect.ts':
        "import { readdirSync } from 'node:fs'; console.log(JSON.stringify(readdirSync('checks').map(p => 'checks/' + p)));\n",
      'src/input.ts': 'export const value = 1;\n',
      'checks/login.ts': `${header}const { value } = await import('../src/' + (process.env.UNSET ?? 'input') + '.ts');\ntest('login', () => { console.log('RAN_LOGIN'); expect(value).toBe(1); });\n`,
      'checks/other.ts': `${header}test('other', () => { console.log('RAN_OTHER'); expect(1).toBe(1); });\n`,
    },
    async (f) => {
      await recordEveryQuality(f, 'quality選択: 2');

      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 1;\n// changed\n');
      const changed = expectSuccess(run(f, ['run', 'check:affected']));
      expectPartialQuality(changed, 1, ['RAN_LOGIN'], ['RAN_OTHER']);
    },
  );
});

test('利用者がBUN_OPTIONSで指定したpreloadを、依存を記録する実行でも有効にする', async () => {
  await installedFixture(
    {
      ...base,
      'preload.ts': "Reflect.set(globalThis, 'userPreloaded', true);\n",
      'test/preloaded.test.ts': `${header}test('preloaded', () => { expect(Reflect.get(globalThis, 'userPreloaded')).toBe(true); });\n`,
    },
    async (f) => {
      await writeFile(join(f.repo, 'seed.txt'), 'seed\n');
      expectFailure(run(f, ['run', 'check:affected']));
      const result = run(f, ['run', 'check:affected'], {
        BUN_OPTIONS: `--preload=${join(f.repo, 'preload.ts')}`,
      });
      expect(result.code, result.output).toBe(0);
      expect(result.output).toContain('quality選択: 1');
    },
  );
});

test('空白を含むパスのrepoでも共有の記録器で依存を保存する', async () => {
  await fixture(
    {
      ...base,
      'test/a.test.ts': `${header}test('a', () => expect(1).toBe(1));\n`,
    },
    async (initial) => {
      const repo = join(initial.repo, '..', 'with space');
      await rename(initial.repo, repo);
      const f = { ...initial, repo };
      installed(f);
      await writeFile(join(repo, 'seed.txt'), 'seed\n');
      expectSuccess(run(f, ['run', 'check:affected']));
      expect(await Bun.file(join(repo, '.rein/records/records.json')).text()).toContain(
        'test/a.test.ts',
      );
    },
  );
});

test('記録器はBunのtext指定を保ち、ソースを文字列で読んだテストを選ぶ', async () => {
  await installedFixture(
    {
      ...files,
      'test/a.test.ts': `${header}import source from '../src/input.ts' with { type: 'text' };
test('source', () => {
  console.log('RAN_SOURCE');
  expect(source).toContain('export const value');
});\n`,
      'test/b.test.ts': `${header}test('other', () => { console.log('RAN_OTHER'); });\n`,
    },
    async (f) => {
      await recordEveryQuality(f);
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
      const result = expectSuccess(run(f, ['run', 'check:affected']));
      expectPartialQuality(result, 1, ['RAN_SOURCE'], ['RAN_OTHER']);
    },
  );
});

for (const [name, expression] of [
  [
    'fetchにfile: URLの文字列を渡す',
    "await (await fetch(new URL('../data/input.txt', import.meta.url).href)).text()",
  ],
  [
    'fetchにfile: URLのRequestを渡す',
    "await (await fetch(new Request(new URL('../data/input.txt', import.meta.url)))).text()",
  ],
  [
    'fetchにfile:のURLを渡す',
    "await (await fetch(new URL('../data/input.txt', import.meta.url))).text()",
  ],
  ['?rawを付けてimportする', "(await import('../data/input.txt?raw')).default"],
  [
    'pathsの別名と?rawを使ってimportする',
    "(await import(['@', 'data', 'input.txt?raw'].join('/'))).default",
  ],
  [
    '実行時に決まるパスでテキストをimportする',
    "(await import(['..', 'data', 'input.txt'].join('/'))).default",
  ],
] as const) {
  test(`${name}テストを、同じ入力を読む別のテストがあっても選ぶ`, async () => {
    await expectReaderSelected(`expect(${expression}).toBe('before');`);
  });
}

for (const [specifier, input] of [
  ["'../data/LICENSE?raw'", 'data/LICENSE'],
  ["['..', 'data', 'LICENSE'].join('/')", 'data/LICENSE'],
  ["'../data/LICENSE-2.0?raw'", 'data/LICENSE-2.0'],
  ["['..', 'data', 'baseline._old?x=/../..'].join('/')", 'data/baseline._old'],
] as const) {
  test(`英字で始まる拡張子がないファイルを${specifier}でimportするテストを、同じ入力を読む別のテストがあっても選ぶ`, async () => {
    await expectReaderSelected(
      `expect((await import(${specifier}, { with: { type: 'text' } })).default).toBe('before');`,
      input,
    );
  });
}

test('記録のための確認で例外が起きても、テストのfetchとimportの結果を変えない', async () => {
  await installedFixture(
    {
      ...base,
      'data/LICENSE': 'text',
      'data/value.txt': 'value',
      'test/errors.test.ts': `${header}import { mock } from 'bun:test';
const target = new URL('../data/value.txt', import.meta.url).href;
const { URL: NativeURL, Request: NativeRequest } = globalThis;
test('replaced globals', async () => {
  Object.assign(globalThis, { URL: undefined, Request: undefined });
  const result = await fetch(target).then((response) => response.text(), String);
  Object.assign(globalThis, { URL: NativeURL, Request: NativeRequest });
  expect(result).toBe('value');
});
test('unresolvable import', async () => {
  const specifier = ['..', 'data', 'LICENSE', 'deep'].join('/');
  const error = await import(specifier).catch((reason) => reason);
  expect(error.code).toBe('ERR_MODULE_NOT_FOUND');
});
test('mocked long path', async () => {
  const specifier = '/' + 'z'.repeat(300);
  mock.module(specifier, () => ({ value: 1 }));
  expect((await import(specifier)).value).toBe(1);
});\n`,
    },
    async (f) => {
      await recordEveryQuality(f, 'quality選択: 1');
    },
  );
});

test('拡張子を省いたimportでは、解決したファイルだけを依存記録に残す', async () => {
  await installedFixture(
    {
      ...base,
      'src/input.ts': 'export const value = 1;\n',
      'test/omitted.test.ts': `${header}import { value } from '../src/input';
test('omitted', () => expect(value).toBe(1));\n`,
    },
    async (f) => {
      await recordEveryQuality(f, 'quality選択: 1');
      expect(recordedInputs(f.repo)).toEqual(new Set(['src/input.ts', 'test/omitted.test.ts']));
    },
  );
});

test('事前読み込みでfetchをmockにしたプロジェクトでも、依存を記録する実行でmockのまま使える', async () => {
  await installedFixture(
    {
      ...base,
      'mocked.ts':
        "import { mock } from 'bun:test';\nglobalThis.fetch = mock(async () => 'mocked');\n",
      'test/fetch.test.ts': `${header}test('fetch', async () => {
  expect(await fetch('https://example.com')).toBe('mocked');
  expect(fetch).toHaveBeenCalledTimes(1);
});\n`,
    },
    async (f) => {
      await recordEveryQuality(f, 'quality選択: 1', {
        BUN_OPTIONS: `--preload=${join(f.repo, 'mocked.ts')}`,
      });
    },
  );
});

test('toMatchFileSnapshotで比べるテストを、同じ入力を読む別のテストがあっても選ぶ', async () => {
  await expectReaderSelected("await compare(expect('before'));");
});

async function expectReaderSelected(
  assertion: string,
  input = 'data/input.txt',
  contents = (value: string) => value,
) {
  await installedFixture(
    {
      ...base,
      'tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["./*"] } } }',
      [input]: contents('before'),
      'test/support/deep/compare.ts':
        "export const compare = (actual) => actual.toMatchFileSnapshot('../data/input.txt');\n",
      'test/reader.test.ts': `${header}import { compare } from './support/deep/compare.ts';
test('reader', async () => { console.log('RAN_READER'); ${assertion} });\n`,
      'test/shared.test.ts': `${header}import { readFileSync } from 'node:fs';
test('shared', () => { console.log('RAN_SHARED'); expect(readFileSync('${input}', 'utf8')).not.toBe(''); });\n`,
      'test/other.test.ts': `${header}test('other', () => { console.log('RAN_OTHER'); expect(1).toBe(1); });\n`,
    },
    async (f) => {
      await recordEveryQuality(f, 'quality選択: 3');

      await writeFile(join(f.repo, input), contents('after'));
      const changed = expectFailure(run(f, ['run', 'check:affected']));
      expectOutputToContain(changed, 'RAN_READER', 'RAN_SHARED', '(fail) reader');
      expectOutputNotToContain(changed, 'RAN_OTHER', 'quality全件の理由:', 'record-modules.ts');
    },
  );
}

test('クエリを付けて実行時に読むモジュールの変更で、読んだテストだけを選ぶ', async () => {
  await expectReaderSelected(
    "expect((await import(['..', 'src', 'input.ts?fresh=1'].join('/'))).default).toBe('before');",
    'src/input.ts',
    (value) => `export default '${value}';\n`,
  );
});

test('読めないfile: URLや文字列にできない値をfetchに渡しても、依存を記録する実行で同期的に例外を投げない', async () => {
  await installedFixture(
    {
      ...base,
      'test/invalid.test.ts': `${header}test('invalid', async () => {
  const inputs = ['file://host/a.txt', 'file:///a%2Fb.txt', '/a.txt', Object.create(null)];
  const results = inputs.map((input) => fetch(input));
  const settled = await Promise.allSettled(results);
  expect(settled.map(({ status }) => status)).toEqual(inputs.map(() => 'rejected'));
});\n`,
    },
    async (f) => {
      await recordEveryQuality(f, 'quality選択: 1');
    },
  );
});
