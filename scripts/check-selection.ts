import assert from 'node:assert/strict';
import { readConfig } from '../src/config.ts';
import { selectQuality } from '../src/selection.ts';

const root = process.cwd();
const config = {
  ...readConfig(root),
  runner: 'bun' as const,
  globalChanges: [],
  dependencies: [],
  assurance: [],
  ignoredChanges: ['docs/note.md'],
};
const rows = (await Bun.stdin.text()).trim().split('\n');
assert.equal(rows.length, 64);
const seen = new Set<string>();

async function compare(row: string) {
  assert(/^(?:(?:true|false) ){6}(?:all|some|exempt|none)$/.test(row), row);
  const fields = row.split(' ');
  const lean = fields.pop();
  const key = fields.join(' ');
  assert(!seen.has(key), row);
  seen.add(key);
  const [forced, record, inputs, unknown, selected, exempt] = fields;
  const changed = [
    ...(inputs === 'true' ? ['package.json'] : []),
    ...(unknown === 'true' ? ['src/unknown.ts'] : []),
    ...(selected === 'true' ? ['src/used.ts'] : []),
    ...(exempt === 'true' ? ['docs/note.md'] : []),
  ];
  const { kind } = await selectQuality(
    {
      root,
      config,
      quality: ['tests/a.test.ts', 'tests/b.test.ts'],
      changes: {
        gitRootPath: root,
        mergeBaseCommit: 'base',
        changedInRootAndAncestorLockfiles: changed,
        otherChangedOutsideRoot: [],
        untracked: [],
        changedAncestorLockfiles: [],
        existingAncestorLockfiles: [],
      },
      verified: new Set(),
      fullRunRequested: forced === 'true',
    },
    {
      fullRunReason: record === 'true' ? '依存記録を使えない' : undefined,
      reach: () => Promise.resolve({ reached: new Map([['src/used.ts', ['tests/a.test.ts']]]) }),
    },
  );
  if (kind !== lean) {
    console.error({
      forced,
      record,
      inputs,
      unknown,
      selected,
      exempt,
      changed,
      lean,
      selectQuality: kind,
    });
    process.exitCode = 1;
  }
}

await Promise.all(rows.map(compare));
