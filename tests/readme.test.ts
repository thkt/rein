import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { useDefaultTimeout } from './support/default-timeout.ts';
import { isRecord } from './support/json.ts';
import { pluginSkills, skillDirectories } from './support/rein-skill.ts';

useDefaultTimeout();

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

test('旧設定の診断が指す変更履歴の見出しが存在する', async () => {
  const config = await readFile(join(repoRoot, 'src/config.ts'), 'utf8');
  const anchor = /CHANGELOG\.md#([a-z0-9-]+)/.exec(config)?.[1];
  assert(anchor !== undefined);
  const changelog = await readFile(join(repoRoot, 'CHANGELOG.md'), 'utf8');
  expect(headingAnchors(changelog).has(anchor)).toBe(true);
});

test('READMEは導入と更新のコマンドをmarketplaceの定義どおりに示す', async () => {
  const marketplace: unknown = JSON.parse(
    await readFile(join(repoRoot, '.claude-plugin/marketplace.json'), 'utf8'),
  );
  assert(isRecord(marketplace) && Array.isArray(marketplace.plugins));
  const plugins: unknown[] = marketplace.plugins;
  const [plugin] = plugins;
  assert(isRecord(plugin));
  expect(plugin).toMatchObject({ name: 'rein', source: './' });
  const manifest: unknown = JSON.parse(
    await readFile(join(repoRoot, String(plugin.source), '.claude-plugin/plugin.json'), 'utf8'),
  );
  expect(manifest).toMatchObject({ name: plugin.name });
  const readme = await readFile(join(repoRoot, 'README.md'), 'utf8');
  const id = `${String(plugin.name)}@${String(marketplace.name)}`;
  for (const command of [
    'agy plugin install ./rein',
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

test('旧版からの移行では未完了の確認を再導入より先に案内し、旧ジョブを実行例にしない', async () => {
  const readme = await readFile(join(repoRoot, 'README.md'), 'utf8');
  const guide = readme.split('## 旧版からの移行')[1]?.split('\n## 更新する')[0];
  assert(guide !== undefined);
  const [before, after] = guide.split('### 再インストール');
  for (const word of [
    'pending-pr.json',
    'launch.json',
    '再投稿',
    '旧版',
    'improve finish',
    'improve pr',
    'run tests',
    'CI',
    'tack',
  ]) {
    expect(before).toContain(word);
  }
  expect(after).toContain('完全な SHA');
  expect(readme).not.toMatch(/^rein improve (run|pr|finish|findings)\b/m);
});
