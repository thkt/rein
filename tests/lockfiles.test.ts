import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { nearestLockfiles } from '../src/lockfiles.ts';
import { fixture } from './support/runner-affected.ts';

test('子ディレクトリにロックファイルがなければ親のyarn.lockを見つける', async () => {
  await fixture({ 'yarn.lock': '', 'app/package.json': '{}' }, async ({ repo }) => {
    expect(nearestLockfiles(join(repo, 'app'), repo)).toEqual({
      directory: repo,
      files: [{ manager: 'yarn', path: '../yarn.lock' }],
    });
  });
});
