import { mutationOutcome, type Judged } from './mutation-comparison.ts';
import assert from 'node:assert/strict';
import type { MteReport } from '@mizchi/mutator';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { isFile } from './config.ts';
import { recordsDirectoryName } from './record-changes.ts';
import { readObject, assertObject, isRecord } from './values.ts';

const childProcessReason = 'possibly reached in a child process';

interface MteMutant extends Pick<
  MteReport['files'][string]['mutants'][number],
  'id' | 'mutatorName' | 'replacement' | 'location' | 'status'
> {
  statusReason?: unknown;
}

function offset(lineStarts: number[], { line, column }: { line: number; column: number }) {
  const start = lineStarts[line - 1];
  assert(start !== undefined, `mutatorの報告の行がソースにありません: ${line}`);
  return start + column - 1;
}

export function readJudged(file: string, path: string): Judged[] {
  assert(
    existsSync(file),
    'mutatorが報告を書かずに終わりました。標準エラーのmutatorの診断を確かめてください（壊す前のテストの失敗など）',
  );
  const report = readObject(file);
  assertObject(report.files);
  const entry = report.files[path];
  if (entry === undefined) {
    return [];
  }
  assertObject(entry);
  assert(typeof entry.source === 'string' && Array.isArray(entry.mutants));
  const { source } = entry;
  const mutants: unknown[] = entry.mutants;
  assertMteMutants(mutants);
  const starts = [0, ...Array.from(source.matchAll(/\n/g), (match) => match.index + 1)];
  return mutants.map((mutant) => {
    const range = {
      start: offset(starts, mutant.location.start),
      end: offset(starts, mutant.location.end),
    };
    return {
      item: {
        key: mutant.id,
        path,
        line: mutant.location.start.line,
        rule: mutant.mutatorName,
        original: source.slice(range.start, range.end),
        replacement: mutant.replacement,
        ...(typeof mutant.statusReason === 'string' &&
        mutant.statusReason.startsWith(childProcessReason)
          ? { childProcess: true as const }
          : {}),
      },
      range,
      source,
      status: mutant.status,
      outcome: mutationOutcome(mutant.status) ?? {
        reason: `mutatorが判定を返しませんでした（${mutant.status}${typeof mutant.statusReason === 'string' ? `: ${mutant.statusReason}` : ''}）`,
      },
    };
  });
}

export function previousDetections(root: string, path: string, file: string | undefined) {
  if (file === undefined) {
    return undefined;
  }
  const input = resolve(root, file);
  assert(isFile(input), `比較元のmutation.jsonを読めません: ${file}`);
  const saved = realpathSync(input);
  const output = join(root, recordsDirectoryName, 'mutator', 'report');
  assert(
    !existsSync(output) || !saved.startsWith(realpathSync(output) + sep),
    '比較元をmutatorの出力先から別の場所にコピーしてください',
  );
  const entries = readJudged(saved, path);
  assert(
    new Set(entries.map(({ item }) => item.key)).size === entries.length,
    '比較元の壊し方の鍵が重複しています',
  );
  const before = entries.filter(({ status }) => status === 'Killed');
  assert(before.length > 0, `比較元に${path}で検出した壊し方がありません`);
  assert(
    before[0]?.source === readFileSync(join(root, path), 'utf8'),
    `比較元と実装が異なります: ${path}`,
  );
  return before;
}

function assertMteMutants(mutants: unknown[]): asserts mutants is MteMutant[] {
  for (const value of mutants) {
    assertObject(value);
    assert(
      typeof value.id === 'string' &&
        typeof value.mutatorName === 'string' &&
        typeof value.replacement === 'string' &&
        typeof value.status === 'string' &&
        isRecord(value.location),
      'mutatorの報告の壊し方の形が想定と違います',
    );
    const { start, end } = value.location;
    assert(isRecord(start) && isRecord(end));
    assert(
      typeof start.line === 'number' &&
        typeof start.column === 'number' &&
        typeof end.line === 'number' &&
        typeof end.column === 'number',
    );
  }
}
