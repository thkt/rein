import type { AffectedChanges } from './changes.ts';
import { saveRecordFile, treeState, verifiedPath } from './records.ts';
import { readObject, errorMessage, stringRecord, tryRead } from './values.ts';

const verifiedVersion = 1;

export function openVerified(root: string, changes: AffectedChanges) {
  const state = tryRead(() =>
    treeState(root, changes.changedInRootAndAncestorLockfiles, changes.existingAncestorLockfiles),
  );
  if (!state) {
    return { unchanged: new Set<string>(), save: () => {} };
  }
  const { hashes, basis } = state;
  const recorded = tryRead(() => {
    const data = readObject(verifiedPath(root));
    return data.version === verifiedVersion &&
      data.comparison === changes.mergeBaseCommit &&
      data.basis === basis
      ? stringRecord(data.files)
      : undefined;
  });
  const readable = [...hashes].filter(([, hash]) => hash !== 'unreadable');
  return {
    unchanged: new Set(
      readable.filter(([path, hash]) => recorded?.[path] === hash).map(([path]) => path),
    ),
    save() {
      try {
        const files = Object.fromEntries(readable);
        const content = {
          version: verifiedVersion,
          comparison: changes.mergeBaseCommit,
          basis,
          files,
        };
        saveRecordFile(root, 'verified.json', content);
      } catch (error) {
        console.log(
          `全件で確かめた中身を記録できませんでした。次の実行で全件の理由が残ることがあります: ${errorMessage(error)}`,
        );
      }
    },
  };
}
