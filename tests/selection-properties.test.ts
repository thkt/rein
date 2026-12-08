import { expect, test } from 'bun:test';
import fc from 'fast-check';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { commandRunner } from '../src/command.ts';
import { readConfig } from '../src/config.ts';
import { selectQuality } from '../src/selection.ts';

const quality = ['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts'];
const assurance = ['tests/slow.test.ts'];
const notQualityTest = 'tests/elsewhere.test.ts';
const sources = ['src/one.ts', 'src/two.ts'];
const missing = 'src/gone.ts';
const ancestorLockfile = '../bun.lock';
const fullInputs = ['package.json', 'config/shared.json', ancestorLockfile];
const ignored = 'docs/note.md';
const mutantsRecord = 'mutator.accepted.json';
const candidates = [
  ...quality,
  ...assurance,
  ...sources,
  missing,
  ...fullInputs,
  ignored,
  mutantsRecord,
];
const existing = new Set([
  ...quality,
  ...assurance,
  ...sources,
  'package.json',
  'config/shared.json',
  mutantsRecord,
]);

const defaults = readConfig(join(import.meta.dir, '..'));
const qualitySubset = fc.subarray(quality);
const optionalQualitySubset = fc.option(qualitySubset, { nil: undefined });

const input = fc.record({
  runner: fc.constantFrom('bun' as const, 'vitest' as const),
  changed: fc.oneof(fc.constant<string[]>([mutantsRecord]), fc.shuffledSubarray(candidates)),
  untracked: fc.subarray(candidates),
  verified: fc.subarray(candidates),
  outside: fc.constantFrom<string[]>([], ['../other/shared.ts']),
  dependencies: fc.array(
    fc.record({
      inputs: fc.subarray(candidates, { minLength: 1 }),
      tests: fc.subarray([...quality, ...assurance], { minLength: 1 }),
    }),
    { maxLength: 3 },
  ),
  fullRunReason: fc.option(fc.constant('依存記録を使えない'), { nil: undefined }),
  failing: fc.option(fc.subarray([...quality, notQualityTest]), { nil: undefined }),
  reach: fc.record({
    reached: fc.option(fc.tuple(...candidates.map(() => optionalQualitySubset)), {
      nil: undefined,
    }),
    alwaysSelected: optionalQualitySubset,
    unrecorded: optionalQualitySubset,
    reachingOnlyAssurance: fc.option(fc.subarray(candidates), { nil: undefined }),
    omittedWhenFullRunKnown: fc.boolean(),
  }),
});

type Input = typeof input extends fc.Arbitrary<infer Value> ? Value : never;

function reachability({
  reached,
  alwaysSelected,
  unrecorded,
  reachingOnlyAssurance,
}: Input['reach']) {
  return {
    ...(reached === undefined
      ? {}
      : {
          reached: new Map(
            candidates.flatMap((path, index) => {
              const files = reached[index];
              return files === undefined ? [] : [[path, files] as const];
            }),
          ),
        }),
    ...(alwaysSelected === undefined ? {} : { alwaysSelected }),
    ...(unrecorded === undefined ? {} : { unrecorded }),
    ...(reachingOnlyAssurance === undefined
      ? {}
      : { reachingOnlyAssurance: new Set(reachingOnlyAssurance) }),
  };
}

function expectedOf(generated: Input) {
  const { runner, changed, verified, outside, dependencies, failing = [] } = generated;
  const explicit = (path: string) =>
    dependencies.filter((entry) => entry.inputs.includes(path)).flatMap((entry) => entry.tests);
  const direct = (path: string) => [...(quality.includes(path) ? [path] : []), ...explicit(path)];
  const declared = (path: string) =>
    (path === ignored || path === mutantsRecord) && direct(path).length === 0;
  const fullCause = (path: string) => fullInputs.includes(path) && !verified.includes(path);
  const missingCause = (path: string) =>
    runner === 'vitest' &&
    !fullInputs.includes(path) &&
    !declared(path) &&
    !existing.has(path) &&
    !verified.includes(path);
  const fullRunKnown = changed.some((path) => fullCause(path) || missingCause(path));
  const onlyMutantsRecord =
    changed.length === 1 &&
    changed[0] === mutantsRecord &&
    declared(mutantsRecord) &&
    !(runner === 'vitest' && outside.length > 0) &&
    failing.length === 0;
  const reach = generated.reach;
  const returned = !(fullRunKnown && reach.omittedWhenFullRunKnown);
  const reachedBy = (path: string) =>
    returned ? (reach.reached?.[candidates.indexOf(path)] ?? []) : [];
  const always = returned ? (reach.alwaysSelected ?? reach.unrecorded ?? []) : [];
  const reachedQuality = (path: string) =>
    [...direct(path), ...reachedBy(path)].filter((file) => quality.includes(file));
  const exempt = (path: string) =>
    declared(path) ||
    (assurance.includes(path) && explicit(path).length === 0) ||
    (explicit(path).length === 0 &&
      returned &&
      (reach.reachingOnlyAssurance ?? []).includes(path)) ||
    verified.includes(path);
  const unreached = changed.filter((path) => reachedQuality(path).length === 0);
  const chosen = new Set([...changed.flatMap(reachedQuality), ...always, ...failing]);
  return {
    onlyMutantsRecord,
    mustRunAll:
      fullRunKnown ||
      generated.fullRunReason !== undefined ||
      unreached.some((path) => !exempt(path)),
    allowed: quality.filter((file) => chosen.has(file)),
    unreachedNotExempt: unreached.filter((path) => !exempt(path)),
  };
}

test('変更が届くqualityはすべて選ばれ、届く先の分からない変更があれば全件が選ばれる', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rein-selection-properties-'));
  try {
    for (const path of existing) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), '');
    }
    await fc.assert(
      fc.asyncProperty(input, async (generated) => {
        let reachCalls = 0;
        const selected = await selectQuality(
          {
            root,
            config: {
              ...defaults,
              runner: generated.runner,
              assurance,
              globalChanges: ['config/**'],
              ignoredChanges: ['docs/**'],
              dependencies: generated.dependencies,
            },
            quality,
            changes: {
              mergeBaseCommit: 'base',
              changedInRootAndAncestorLockfiles: generated.changed,
              otherChangedOutsideRoot: generated.outside,
              untracked: generated.untracked,
              changedAncestorLockfiles: generated.changed.includes(ancestorLockfile)
                ? [ancestorLockfile]
                : [],
              existingAncestorLockfiles: [ancestorLockfile],
            },
            run: commandRunner('', ''),
            verified: new Set(generated.verified),
            fullRunRequested: false,
          },
          {
            ...(generated.fullRunReason === undefined
              ? {}
              : { fullRunReason: generated.fullRunReason }),
            ...(generated.failing === undefined ? {} : { failing: new Set(generated.failing) }),
            reach(_changes, fullRunKnown) {
              reachCalls += 1;
              return Promise.resolve(
                fullRunKnown && generated.reach.omittedWhenFullRunKnown
                  ? undefined
                  : reachability(generated.reach),
              );
            },
          },
        );
        const expected = expectedOf(generated);
        if (expected.onlyMutantsRecord) {
          expect(selected, '記録ファイルだけの変更は例外になる').toEqual({
            kind: 'exempt',
            ignored: [],
            mutantsRecord: [mutantsRecord],
            assurance: [],
            assuranceReach: [],
            verified: [],
          });
          expect(reachCalls, '記録ファイルだけの変更では届く先を照会しない').toBe(0);
          return;
        }
        const files = 'files' in selected ? selected.files : [];
        if (selected.kind === 'all') {
          expect(files, '全件の結果はqualityの全部を選ぶ').toEqual(quality);
        } else {
          expect(files, '一部の結果は届いたqualityだけを選ぶ').toEqual(expected.allowed);
          expect(expected.mustRunAll, '全件の理由があれば全件を選ぶ').toBe(false);
          expect(
            expected.unreachedNotExempt,
            '全件でない結果では、qualityに届かない変更がどれも例外に当たる',
          ).toEqual([]);
        }
      }),
      { numRuns: 20_000 },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
