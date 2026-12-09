import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { isRecord } from './support/json.ts';
import releasePinsKeptApartFromBuilds from './fixtures/distribution-0.6.4.json';
import { files, header, installedFixture, run } from './support/rein-batch.ts';
import {
  bunFailedLine,
  bunPassedLine,
  git,
  internalRecordFile,
} from './support/runner-affected.ts';
import { useGeneratedSkill } from './support/rein-skill.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();
useGeneratedSkill();

const runtime = 'scripts/rein/runtime.mjs';

test('配布物と導入版の全ファイルが0.6.4のSHA-256と一致する', async () => {
  const root = resolve(import.meta.dir, '..');
  const plugin = 'plugins/setup-rein';
  const skill = join(plugin, 'skills/setup-rein');
  const paths = [join(plugin, 'hooks/commit-hook.mjs')];
  for (const dir of [join(skill, 'scripts'), join(skill, 'references'), 'scripts/rein']) {
    const entries = await readdir(join(root, dir), { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        paths.push(relative(root, join(entry.parentPath, entry.name)));
      }
    }
  }
  const actual = Object.fromEntries(
    await Promise.all(
      paths.map(
        async (path) =>
          [
            path,
            createHash('sha256')
              .update(await readFile(join(root, path)))
              .digest('hex'),
          ] as const,
      ),
    ),
  );
  expect(actual).toEqual(releasePinsKeptApartFromBuilds);
});

test('同じ依存記録作成手順とリリース変更で、配布物へのコメント追記だけを検出する', async () => {
  await installedFixture(
    {
      ...files,
      '.gitignore': 'scripts/rein/\n',
      'release-mode': 'off',
      'expected.sha256': releasePinsKeptApartFromBuilds[runtime],
      'test/a.test.ts':
        header +
        `
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
test('release checksum', () => {
  const actual = createHash('sha256').update(readFileSync('${runtime}')).digest('hex');
  const digest = readFileSync('expected.sha256', 'utf8');
  if (readFileSync('release-mode', 'utf8') === 'on') expect(actual).toBe(digest);
});`,
    },
    async (f) => {
      const file = join(f.repo, runtime);
      const original = await readFile(file, 'utf8');
      const head = git(f.repo, 'rev-parse', 'HEAD');
      for (const changed of [false, true]) {
        await rm(join(f.repo, '.rein-records'), { recursive: true, force: true });
        await writeFile(
          file,
          changed ? original + '\n// Release checksum negative control\n' : original,
        );
        await writeFile(join(f.repo, 'release-mode'), 'warm');
        const first = run(f, ['run', 'check:affected']);
        expect(first.code, first.output).toBe(0);
        const record: unknown = JSON.parse(await readFile(internalRecordFile(f.repo), 'utf8'));
        expect(
          isRecord(record) && isRecord(record.tests) && Object.keys(record.tests).toSorted(),
        ).toEqual(['test/a.test.ts', 'test/b.test.ts']);
        await writeFile(join(f.repo, 'release-mode'), 'on');
        expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(head);
        expect(git(f.repo, 'status', '--porcelain')).toBe('M release-mode');
        const second = run(f, ['run', 'check:affected']);
        expect(second.code, second.output).toBe(changed ? 1 : 0);
        expect(second.output).toContain(
          changed ? bunFailedLine('release checksum') : bunPassedLine('release checksum'),
        );
        expect(second.output).not.toContain('依存記録が古いため採用しません');
        expect(second.output).not.toContain(bunPassedLine('b'));
      }
    },
  );
});
