import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dependencyManifest, isRecord, nonblank } from './values.ts';

type Key = Record<string, unknown>;

function hasParser(value: unknown): value is {
  parseSync: (path: string, code: string, options: { preserveParens: boolean }) => unknown;
} {
  return isRecord(value) && typeof value.parseSync === 'function';
}

function mutationParser(root: string) {
  const mutator = createRequire(dependencyManifest(root, '@mizchi/mutator'));
  const core = createRequire(mutator.resolve('@mizchi/mutator-core'));
  const parser: unknown = core('oxc-parser');
  assert(hasParser(parser), '変異の構文解析器を読み込めません');
  const parse = parser.parseSync;
  return (rule: unknown, value: unknown) => {
    assert(nonblank(value), '変異の構造を確認できません');
    const code =
      rule === 'BlockStatement'
        ? 'export function candidate() ' + value
        : 'export default (' + value + ');';
    const result: unknown = parse('expression.ts', code, {
      preserveParens: false,
    });
    assert(
      isRecord(result) &&
        Array.isArray(result.errors) &&
        !result.errors.length &&
        isRecord(result.program),
      '変異の式を解析できません',
    );
    return result.program;
  };
}

function shape(parse: ReturnType<typeof mutationParser>, key: Key) {
  const identifiers = new Map<string, number>();
  const numbers = new Map<number, number>();
  const structure = JSON.stringify(
    [parse(key.rule, key.original), parse(key.rule, key.replacement)],
    (field, value: unknown) => {
      if (['start', 'end', 'raw'].includes(field)) {
        return undefined;
      }
      if (isRecord(value)) {
        if (value.type === 'Identifier' && nonblank(value.name)) {
          return ['identifier', identifiers.getOrInsert(value.name, identifiers.size)];
        }
        if (value.type === 'Literal' && typeof value.value === 'number') {
          return ['number', numbers.getOrInsert(value.value, numbers.size)];
        }
      }
      return value;
    },
  );
  return { structure, numbers: [...numbers.keys()] };
}

export function correspondingMutation(root: string, key: Key, keys: Key[]) {
  const parser = mutationParser(root);
  const current = shape(parser, key);
  const candidates = keys
    .filter((row) => row.rule === key.rule)
    .map((row) => ({ row, signature: shape(parser, row) }))
    .filter((row) => row.signature.structure === current.structure);
  const [match] = candidates;
  assert(
    candidates.length === 1 && match && nonblank(match.row.original),
    'HEAD の対応する変異を一意に特定できません',
  );
  return {
    original: match.row.original,
    detected: match.row.detected === true,
    retainsNumber: current.numbers.some((n, i) => n === match.signature.numbers[i]),
    numbersChanged: current.numbers.some((n, i) => n !== match.signature.numbers[i]),
  };
}
