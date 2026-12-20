import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { nearestLockfiles } from '../src/lockfiles.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';
import { fixture } from './support/runner-affected.ts';

useDefaultTimeout();

test('子ディレクトリにロックファイルがなければ親のyarn.lockを見つける', async () => {
  await fixture({ 'yarn.lock': '', 'app/package.json': '{}' }, async ({ repo }) => {
    expect(nearestLockfiles(join(repo, 'app'), repo)).toEqual({
      directory: repo,
      files: [{ manager: 'yarn', path: '../yarn.lock' }],
    });
  });
});
