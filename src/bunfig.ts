import { join } from 'node:path';
import { existingText, isRecord } from './values.ts';

export function bunfigHasUnsupportedMutationSettings(root: string) {
  const settings = Bun.TOML.parse(existingText(join(root, 'bunfig.toml')) ?? '');
  return Object.entries(settings).some(
    ([key, value]) =>
      key !== 'install' && key !== 'lint' && !(isRecord(value) && Object.keys(value).length === 0),
  );
}
