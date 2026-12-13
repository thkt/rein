import { expect, test } from 'bun:test';
import { selectBunQuality } from '../src/bun.ts';
import { commandRunner } from '../src/command.ts';
import { readConfig } from '../src/config.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

const root = import.meta.dir + '/..';
const defaults = readConfig(root);
const paths = ['a', 'b'];
const quality: [string, string] = ['first.test.ts', 'second.test.ts'];
const everySubsetOfPaths = [[], ['a'], ['b'], ['a', 'b']];
const missingRecordOrEverySubset = [undefined, ...everySubsetOfPaths];

test('記録と明示対応の和集合、記録のない候補、全件へ広げる理由が一致する', async () => {
  const cases = missingRecordOrEverySubset.flatMap((first) =>
    missingRecordOrEverySubset.flatMap((second) =>
      everySubsetOfPaths.flatMap((left) =>
        everySubsetOfPaths.map((right) => [
          { test: quality[0], recorded: first, mapped: left },
          { test: quality[1], recorded: second, mapped: right },
        ]),
      ),
    ),
  );
  expect(cases).toHaveLength(400);
  await Promise.all(
    cases.map(async (rows) => {
      const config = {
        ...defaults,
        dependencies: rows
          .filter((row) => row.mapped.length > 0)
          .map((row) => ({ inputs: row.mapped, tests: [row.test] })),
      };
      const previous = new Map(
        rows.flatMap(({ test: file, recorded }) =>
          recorded === undefined ? [] : [[file, new Set(recorded)] as const],
        ),
      );
      const selected = await selectBunQuality(
        {
          root,
          config,
          quality,
          changes: {
            gitRootPath: root,
            mergeBaseCommit: 'base',
            changedInRootAndAncestorLockfiles: paths,
            otherChangedOutsideRoot: [],
            untracked: ['b'],
            changedAncestorLockfiles: [],
            existingAncestorLockfiles: [],
          },
          run: commandRunner('', ''),
          verified: new Set(),
          fullRunRequested: false,
        },
        previous,
      );
      const reached = (row: (typeof rows)[number], path: string) =>
        row.mapped.includes(path) || row.recorded?.includes(path) === true;
      const unknown = paths.filter((path) => !rows.some((row) => reached(row, path)));
      const files = rows
        .filter(
          (row) =>
            (row.recorded === undefined && row.mapped.length === 0) ||
            paths.some((path) => reached(row, path)),
        )
        .map((row) => row.test);
      const details = { assuranceReach: [], verified: [], ignoredButUsed: [] };
      const expected = unknown.length
        ? {
            kind: 'all' as const,
            files: quality,
            ...details,
            reasons: {
              inputs: [],
              deleted: [],
              unreached: unknown.filter((path) => path === 'a'),
              untracked: unknown.filter((path) => path === 'b'),
              reachConfirmed: rows.every(
                (row) => row.recorded !== undefined || row.mapped.length > 0,
              ),
            },
          }
        : { kind: 'some' as const, files, ...details };
      expect(selected, JSON.stringify(rows)).toEqual(expected);
    }),
  );
});
