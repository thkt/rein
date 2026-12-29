import { rm, symlink, writeFile } from 'node:fs/promises';
import { openVerified, verifiedPath } from '../src/records.ts';
import { fixture } from './support/runner-affected.ts';
import { expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readConfig } from '../src/config.ts';
import { selectQuality } from '../src/selection.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

const quality = ['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts'];
const assurance = ['tests/slow.test.ts'];
const notQualityTest = 'tests/elsewhere.test.ts';
const sources = ['src/one.ts', 'src/two.ts'];
const missing = 'src/gone.ts';
const ancestorLockfile = '../bun.lock';
const globals = [
  'package.json',
  'tsconfig.json',
  '.rein/config.json',
  'bun.lock',
  'package-lock.json',
  'pnpm-lock.yaml',
];
const fullInputs = [...globals, 'config/shared.json', ancestorLockfile];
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
  ...globals,
  'config/shared.json',
  mutantsRecord,
]);

const defaults = readConfig(join(import.meta.dir, '..'));
const qualitySubset = fc.subarray(quality);
const optionalQualitySubset = fc.option(qualitySubset, { nil: undefined });

const input = fc.record({
  forced: fc.constantFrom(false, false, false, true),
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
    reached: fc.option(fc.dictionary(fc.constantFrom(...candidates), qualitySubset), {
      nil: undefined,
    }),
    alwaysSelected: optionalQualitySubset,
    unrecorded: optionalQualitySubset,
    reachingOnlyAssurance: fc.option(fc.subarray(candidates), { nil: undefined }),
    omittedWhenFullRunKnown: fc.boolean(),
  }),
});

type Generated<T> = T extends fc.Arbitrary<infer Value> ? Value : never;
type Input = Generated<typeof input>;

function reachability({
  reached,
  alwaysSelected,
  unrecorded,
  reachingOnlyAssurance,
}: Input['reach']) {
  return {
    reached: reached && new Map(Object.entries(reached)),
    alwaysSelected,
    unrecorded,
    reachingOnlyAssurance: reachingOnlyAssurance && new Set(reachingOnlyAssurance),
  };
}

function expectedOf(generated: Input) {
  const { runner, changed, verified, dependencies, failing = [] } = generated;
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
  const inputs = generated.forced ? [] : changed.filter(fullCause);
  const deleted = generated.forced ? [] : changed.filter(missingCause);
  const fullRunKnown = inputs.length + deleted.length > 0;
  const reach = generated.reach;
  const returned = !(fullRunKnown && reach.omittedWhenFullRunKnown);
  const reachedBy = (path: string) => (returned ? (reach.reached?.[path] ?? []) : []);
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
  const all =
    generated.forced ||
    fullRunKnown ||
    generated.fullRunReason !== undefined ||
    unreached.some((path) => !exempt(path));
  const files = all ? quality : quality.filter((file) => chosen.has(file));
  if (all) {
    return { kind: 'all', files, inputs, deleted } as const;
  }
  if (files.length) {
    return { kind: 'some', files } as const;
  }
  return { kind: unreached.length ? 'exempt' : 'none', files } as const;
}

function examples(runner: Input['runner']): [Input][] {
  const base: Input = {
    runner,
    forced: true,
    changed: [],
    untracked: [],
    verified: [],
    outside: [],
    dependencies: [],
    fullRunReason: undefined,
    failing: undefined,
    reach: {
      reached: {},
      alwaysSelected: [],
      unrecorded: [],
      reachingOnlyAssurance: [],
      omittedWhenFullRunKnown: false,
    },
  };
  return [
    [{ ...base, forced: false, changed: [missing] }],
    [
      {
        ...base,
        forced: false,
        changed: [ignored],
        dependencies: [{ inputs: [ignored], tests: quality }],
      },
    ],
    [{ ...base, forced: false, changed: [missing], verified: [missing] }],
    ...[ignored, mutantsRecord, ...assurance].map((path): [Input] => [
      { ...base, changed: [path] },
    ]),
    ...globals.map((path): [Input] => [
      {
        ...base,
        forced: false,
        changed: [path],
        dependencies: [{ inputs: [path], tests: quality.slice(0, 1) }],
      },
    ]),
  ];
}

test('変更が届くqualityはすべて選ばれ、届く先の分からない変更があれば全件が選ばれる', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rein-selection-properties-'));
  try {
    for (const path of existing) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), '');
    }
    await fc.assert(
      fc.property(input, async (generated) => {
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
              gitRootPath: root,
              mergeBaseCommit: 'base',
              changedInRootAndAncestorLockfiles: generated.changed,
              otherChangedOutsideRoot: generated.outside,
              untracked: generated.untracked,
              changedAncestorLockfiles: generated.changed.includes(ancestorLockfile)
                ? [ancestorLockfile]
                : [],
              existingAncestorLockfiles: [ancestorLockfile],
            },
            verified: new Set(generated.verified),
            fullRunRequested: generated.forced,
          },
          {
            fullRunReason: generated.fullRunReason,
            failing: new Set(generated.failing),
            reach(_changes, fullRunKnown) {
              return Promise.resolve(
                fullRunKnown && generated.reach.omittedWhenFullRunKnown
                  ? undefined
                  : reachability(generated.reach),
              );
            },
          },
        );
        const expected = expectedOf(generated);
        const files = 'files' in selected ? selected.files : [];
        expect(selected.kind).toBe(expected.kind);
        if (selected.kind === 'all' && expected.kind === 'all') {
          expect(selected.reasons.deleted).toEqual(expected.deleted);
          expect(selected.reasons.inputs).toEqual(expected.inputs);
        }
        if (generated.forced && selected.kind === 'all') {
          expect(selected.reasons.record).toBe('REIN_FULLの指定');
          expect([
            ...selected.reasons.deleted,
            ...selected.reasons.unreached,
            ...selected.reasons.untracked,
          ]).toEqual([]);
        }
        expect(files).toEqual(expected.files);
      }),
      { numRuns: 30_000, examples: [...examples('bun'), ...examples('vitest')] },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('全件確認は保存時の差分がすべて残る間だけ、分岐点・実行条件・パス別の内容を照合して使える', async () => {
  await fixture({ 'src/one.ts': 'start' }, async ({ repo }) => {
    const loop = 'src/loop';
    await symlink('loop', join(repo, loop));
    const content = fc.constantFrom('one', 'two', null);
    const step = fc.record({
      base: fc.boolean(),
      config: fc.boolean(),
      changed: fc.shuffledSubarray(sources),
      inputs: fc.tuple(content, content),
      save: fc.boolean(),
    });
    const deleted: Generated<typeof step> = {
      base: true,
      config: true,
      changed: sources,
      inputs: [null, 'one'],
      save: true,
    };
    await fc.assert(
      fc.property(fc.array(step, { minLength: 2, maxLength: 10 }), async (steps) => {
        await rm(verifiedPath(repo), { force: true });
        let saved: (typeof steps)[number] | undefined;
        for (const event of steps) {
          await writeFile(join(repo, 'package.json'), JSON.stringify({ private: event.config }));
          for (const [index, file] of sources.entries()) {
            const value = event.inputs[index];
            if (value === null) {
              await rm(join(repo, file), { force: true });
            } else {
              await writeFile(join(repo, file), String(value));
            }
          }
          const state = openVerified(repo, 'bun', {
            gitRootPath: repo,
            mergeBaseCommit: String(event.base),
            changedInRootAndAncestorLockfiles: [...event.changed, loop],
            otherChangedOutsideRoot: [],
            untracked: [],
            changedAncestorLockfiles: [],
            existingAncestorLockfiles: [],
          });
          const expected = sources.filter(
            (path, i) =>
              saved?.base === event.base &&
              saved.changed.every((file) => event.changed.includes(file)) &&
              saved.changed.includes(path) &&
              saved.config === event.config &&
              saved.inputs[i] === event.inputs[i],
          );
          expect(state.unchanged).toEqual(new Set(expected));
          if (event.save) {
            state.save();
            expect(await Bun.file(verifiedPath(repo)).text()).not.toContain(loop);
            saved = event;
          }
        }
      }),
      {
        examples: [
          [
            [
              deleted,
              { ...deleted, changed: ['src/two.ts'], save: false },
              { ...deleted, changed: sources.toReversed(), save: false },
              { ...deleted, changed: ['src/two.ts'] },
              { ...deleted, changed: sources.toReversed(), save: false },
              { ...deleted, changed: [] },
              { ...deleted, save: false },
            ],
          ],
          [
            [
              deleted,
              { ...deleted, save: false },
              { ...deleted, inputs: ['one', 'one'], save: false },
              deleted,
            ],
          ],
        ],
      },
    );
  });
});
