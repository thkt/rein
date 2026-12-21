export function classifyTests(
  expected: string[],
  actual: string[],
  configured: string[],
  dependencies: { tests: string[] }[],
) {
  const files = new Set(expected);
  if (
    actual.length !== expected.length ||
    new Set(actual).size !== files.size ||
    !actual.every((path) => files.has(path))
  ) {
    return 'mismatch';
  }
  const assurance = new Set(configured);
  if (assurance.size !== configured.length) {
    return 'assurance指定が重複しています';
  }
  if (!assurance.isSubsetOf(files)) {
    return 'assuranceに存在しないテストか集合外の指定があります';
  }
  if (!dependencies.every((item) => item.tests.every((path) => files.has(path)))) {
    return '依存対応に集合外のテストがあります';
  }
  return { all: expected, quality: [...files.difference(assurance)], assurance: [...assurance] };
}
