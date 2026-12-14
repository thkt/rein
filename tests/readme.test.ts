import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { expectFailure, expectSuccess } from './support/command-exit.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';
import { isRecord } from './support/json.ts';
import { files, installedFixture, run } from './support/rein-batch.ts';
import { pluginSkills, skillDirectories, useGeneratedSkill } from './support/rein-skill.ts';
import {
  addOrigin,
  fakeAgent,
  fakeGh,
  finishing,
  passingTest,
  readyToRun,
  reportFile,
  resultFile,
} from './support/improve.ts';

useDefaultTimeout();
useGeneratedSkill();

const repoRoot = resolve(import.meta.dir, '..');

function headingAnchors(markdown: string) {
  const anchors = new Set<string>();
  const seen = new Map<string, number>();
  let fenced = false;
  for (const line of markdown.split('\n')) {
    if (line.trimStart().startsWith('```')) {
      fenced = !fenced;
      continue;
    }
    const heading = fenced ? null : /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (heading) {
      const slug = String(heading[1])
        .toLowerCase()
        .replaceAll(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '')
        .replaceAll(' ', '-');
      const count = seen.get(slug) ?? 0;
      seen.set(slug, count + 1);
      anchors.add(count === 0 ? slug : `${slug}-${count}`);
    }
  }
  return anchors;
}

async function relativeLinks(file: string) {
  const body = await readFile(file, 'utf8');
  return body
    .matchAll(/\]\(([^)\s]+)\)/g)
    .map((match) => String(match[1]))
    .filter((link) => !/^[a-z]+:/.test(link))
    .map((link) => {
      const [path = '', anchor] = link.split('#');
      return { file, link, target: path === '' ? file : join(dirname(file), path), anchor };
    })
    .toArray();
}

test('見出しのアンカーは、GitHubと同じく小文字にして記号を除き、空白をハイフンにし、コードブロックの行を見出しにしない', () => {
  expect(
    headingAnchors(
      '# `check:affected`の「理由」 A・B\n```sh\n# コメント\n```\n## 同じ見出し\n## 同じ見出し\n',
    ),
  ).toEqual(new Set(['checkaffectedの理由-ab', '同じ見出し', '同じ見出し-1']));
});

test('SKILL.md・README・CHANGELOGの相対リンクは、実在するファイルとその見出しを指す', async () => {
  const sources = [
    ...(await skillDirectories()).map((name) => join(pluginSkills, name, 'SKILL.md')),
    join(repoRoot, 'README.md'),
    join(repoRoot, 'CHANGELOG.md'),
  ];
  const links = (await Promise.all(sources.map(relativeLinks))).flat();
  for (const { file, link, target } of links) {
    expect(existsSync(target), `${relative(repoRoot, file)} -> ${link}`).toBe(true);
  }
  const anchored = links.filter((link) => link.anchor !== undefined);
  expect(anchored.length).toBeGreaterThan(0);
  const anchorsOf = new Map(
    await Promise.all(
      Array.from(
        new Set(anchored.map((link) => link.target)),
        async (target) => [target, headingAnchors(await readFile(target, 'utf8'))] as const,
      ),
    ),
  );
  for (const { file, link, target, anchor } of anchored) {
    expect(
      anchorsOf.get(target)?.has(decodeURIComponent(String(anchor))),
      `${relative(repoRoot, file)} -> ${link}`,
    ).toBe(true);
  }
});

test('READMEは導入と更新のコマンドをmarketplaceの定義どおりに示す', async () => {
  const marketplace: unknown = JSON.parse(
    await readFile(join(repoRoot, '.claude-plugin/marketplace.json'), 'utf8'),
  );
  assert(isRecord(marketplace) && Array.isArray(marketplace.plugins));
  const plugins: unknown[] = marketplace.plugins;
  const [plugin] = plugins;
  assert(isRecord(plugin));
  expect(plugin).toMatchObject({ name: 'rein', source: './plugins/rein' });
  const manifest: unknown = JSON.parse(
    await readFile(join(repoRoot, String(plugin.source), '.claude-plugin/plugin.json'), 'utf8'),
  );
  expect(manifest).toMatchObject({ name: plugin.name });
  const readme = await readFile(join(repoRoot, 'README.md'), 'utf8');
  const id = `${String(plugin.name)}@${String(marketplace.name)}`;
  for (const command of [
    'agy plugin install ./rein/plugins/rein',
    '/rein:setup-rein',
    '/rein:improve-tests',
    `claude plugin install ${id}`,
    `codex plugin add ${id}`,
    `claude plugin marketplace update ${String(marketplace.name)}`,
    `claude plugin update ${id}`,
    `codex plugin marketplace upgrade ${String(marketplace.name)}`,
  ]) {
    expect(readme).toContain(command);
  }
});

test('定期実行の各例は、対象の手順を渡し、finishが成功を返せば通り、結果がなければ止まる', async () => {
  const guide = await readFile(join(repoRoot, 'README.md'), 'utf8');
  const examples = guide
    .split('\n')
    .filter((line) => line.startsWith('bun scripts/rein/runtime.mjs improve run '));
  expect(examples).toHaveLength(3);
  await installedFixture({ ...files, 'src/input.test.ts': passingTest }, async (f) => {
    addOrigin(f);
    const gh = await fakeGh(f, readyToRun);
    const agent = await fakeAgent(f);
    for (const [kind, command] of [
      ['tests', 'claude -p --permission-mode bypassPermissions'],
      ['tests', 'codex exec --sandbox danger-full-access'],
      ['lint', 'claude -p --permission-mode bypassPermissions'],
    ] as const) {
      const example = examples.find(
        (line) => line.endsWith(` -- ${command}`) && line.includes(` run ${kind} `),
      );
      assert(example !== undefined);
      const [runtime] = example.split(' -- ');
      assert(
        runtime !== undefined && runtime.startsWith('bun scripts/rein/runtime.mjs improve run '),
      );
      const args = [
        ...runtime.slice('bun '.length).replaceAll("'", '').split(' '),
        '--',
        'agent',
        ...command.split(' ').slice(1),
      ];
      const report = kind === 'lint' ? ['--body-file', await reportFile(f)] : [];
      expectSuccess(
        run(f, args, {
          ...gh.env,
          AGENT_FINISH: finishing([kind, '--exit', '0', ...report]),
        }),
      );
      const modules = kind === 'tests' ? 'モジュール: src/input.ts' : '';
      const prompt = (await agent.args()).at(-1);
      expect(prompt).toContain(`finish ${kind}`);
      expect(prompt).not.toContain('improve start');
      if (modules) {
        expect(prompt).toContain(modules);
      }
      expect(expectFailure(run(f, args, gh.env)).stderr).toContain('improve finish');
      expect(existsSync(resultFile(f))).toBe(false);
    }
  });
});
