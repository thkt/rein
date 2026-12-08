import { existsSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { packageManagers } from './installed.ts';

const names = {
  bun: 'bun.lock',
  npm: 'package-lock.json',
  yarn: 'yarn.lock',
  pnpm: 'pnpm-lock.yaml',
};
export const lockfileNames = packageManagers.map((manager) => names[manager]);

export function nearestLockfiles(
  root: string,
  top: string,
  ancestor?: (manager: string, path: string) => boolean,
) {
  for (let directory = root; ; directory = dirname(directory)) {
    const files = Object.entries(names).flatMap(([manager, name]) => {
      const absolute = join(directory, name);
      const path = relative(root, absolute).split(sep).join('/');
      const found = directory !== root && ancestor ? ancestor(manager, path) : existsSync(absolute);
      return found ? [{ manager, path }] : [];
    });
    if (files.length || directory === top || !directory.startsWith(top + sep)) {
      return { directory, files };
    }
  }
}
