import { expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

const transpiler = new Bun.Transpiler({ loader: 'ts' });

function supportImports(source: string, prefix: './support/' | './') {
  return transpiler
    .scanImports(source)
    .map(({ path }) => path)
    .filter((path) => path.startsWith(prefix) && !path.slice(prefix.length).includes('/'))
    .map((path) => path.slice(prefix.length));
}

test('import を辿るときは、指定した接頭辞の直下のファイルだけを返し、テンプレートリテラルの中の行は数えない', () => {
  const source = [
    "import { useGeneratedSkill } from './support/rein-skill.ts';",
    'const body = `',
    "import { state } from './state.ts';",
    '`;',
  ].join('\n');
  expect(supportImports(source, './support/')).toEqual(['rein-skill.ts']);
  expect(supportImports(source, './')).toEqual([]);
});

function reachesSkill(module: string, seen = new Set<string>()): boolean {
  if (module === 'rein-skill.ts') {
    return true;
  }
  if (seen.has(module)) {
    return false;
  }
  seen.add(module);
  const source = readFileSync(join(import.meta.dir, 'support', module), 'utf8');
  return supportImports(source, './').some((imported) => reachesSkill(imported, seen));
}

const testFiles = readdirSync(import.meta.dir)
  .filter((name) => name.endsWith('.test.ts'))
  .map((name) => ({ name, source: readFileSync(join(import.meta.dir, name), 'utf8') }));

test('生成したスキルを読むテストは最初のbeforeAllより前にuseGeneratedSkillを呼ぶ', () => {
  const users = testFiles.filter(({ source }) =>
    supportImports(source, './support/').some((imported) => reachesSkill(imported)),
  );
  const names = users.map(({ name }) => name);
  expect(names).toContain('config.test.ts');
  expect(names).toContain('standalone.test.ts');
  for (const { name, source } of users) {
    expect(source.match(/^(?:useGeneratedSkill\(\);$|beforeAll\()/m)?.[0], name).toBe(
      'useGeneratedSkill();',
    );
  }
});

test('テストはスキルの生成やテストの登録より前にuseDefaultTimeoutを呼ぶ', () => {
  expect(testFiles.map(({ name }) => name)).toContain('records-model.test.ts');
  for (const { name, source } of testFiles) {
    expect(
      source.match(
        /^(?:useDefaultTimeout\(\);$|useGeneratedSkill\(\);$|beforeAll\(|test\(|describe\()/m,
      )?.[0],
      name,
    ).toBe('useDefaultTimeout();');
  }
});
