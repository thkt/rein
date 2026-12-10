import { join } from 'node:path';
import { existingText } from './values.ts';

export function bunfigHasSettingsOutsideInstall(root: string) {
  let lastHeaderIsInstall: boolean | undefined;
  for (const raw of existingText(join(root, 'bunfig.toml'))?.split(/\r?\n/) ?? []) {
    const line = raw.trim();
    const header = /^\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/.exec(line);
    if (header) {
      lastHeaderIsInstall = /^install(?:\.|$)/.test(header[1] ?? '');
    } else if (line !== '' && !line.startsWith('#')) {
      const isDottedInstallKey = line.startsWith('install.');
      if (!(lastHeaderIsInstall ?? isDottedInstallKey)) {
        return true;
      }
    }
  }
  return false;
}
