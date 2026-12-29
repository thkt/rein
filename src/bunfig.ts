import { join } from 'node:path';
import { serialize } from 'node:v8';
import { existingText, isRecord, sha256, tryRead } from './values.ts';

export function bunfigHasUnsupportedMutationSettings(root: string) {
  const settings = Bun.TOML.parse(existingText(join(root, 'bunfig.toml')) ?? '');
  return Object.entries(settings).some(
    ([key, value]) =>
      key !== 'install' && key !== 'lint' && !(isRecord(value) && Object.keys(value).length === 0),
  );
}

export function bunfigBasis(root: string) {
  return (
    tryRead(() => {
      const text = existingText(join(root, 'bunfig.toml'));
      if (text === undefined) {
        return 'missing';
      }
      const settings = Object.entries(Bun.TOML.parse(text)).filter(([key]) => key !== 'lint');
      return sha256(serialize(settings));
    }) ?? crypto.randomUUID()
  );
}
