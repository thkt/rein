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
  return (code: string) => {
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
  const expression = (rule: unknown, value: unknown) => {
    assert(nonblank(value), '変異の構造を確認できません');
    const code =
      rule === 'BlockStatement'
        ? 'export function candidate() ' + value
        : 'export default (' + value + ');';
    return parse(code);
  };
  return signature([expression(key.rule, key.original), expression(key.rule, key.replacement)]);
}

function signature(nodes: unknown) {
  const identifiers = new Map<string, number>();
  const numbers = new Map<number, number>();
  const structure = JSON.stringify(nodes, (field, value: unknown) => {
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
  });
  return { structure, numbers: [...numbers.keys()] };
}

function enclosing(parse: ReturnType<typeof mutationParser>, source: string, expression: unknown) {
  if (!nonblank(expression)) {
    return undefined;
  }
  const offset = source.indexOf(expression);
  if (offset < 0 || offset !== source.lastIndexOf(expression)) {
    return undefined;
  }
  const { body } = parse(source);
  assert(Array.isArray(body), '実装の構文を確認できません');
  for (const node of body) {
    if (
      isRecord(node) &&
      typeof node.start === 'number' &&
      typeof node.end === 'number' &&
      node.start <= offset &&
      node.end >= offset + expression.length
    ) {
      return source.slice(node.start, node.end);
    }
  }
  return undefined;
}

export function unchangedStatement(
  root: string,
  head: string,
  current: string,
  expression: unknown,
) {
  const parse = mutationParser(root);
  const statement = enclosing(parse, head, expression);
  return statement !== undefined && statement === enclosing(parse, current, expression);
}

export function correspondingMutation(
  root: string,
  key: Key,
  keys: Key[],
  head: string,
  source: string,
) {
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
  const old = enclosing(parser, head, match.row.original);
  const next = enclosing(parser, source, key.original);
  const sameContext =
    old !== undefined &&
    next !== undefined &&
    !source.includes(old) &&
    signature(parser(old)).structure === signature(parser(next)).structure;
  return {
    uncertain: !sameContext,
    original: match.row.original,
    detected: match.row.detected === true,
    retainsNumber: current.numbers.some((n, i) => n === match.signature.numbers[i]),
    numbersChanged: current.numbers.some((n, i) => n !== match.signature.numbers[i]),
  };
}
