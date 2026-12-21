type Runtime = Record<string, string>;

function matchingRuntime(actual: Record<string, unknown>, expected: Runtime) {
  return (
    Object.keys(actual).length === Object.keys(expected).length &&
    Object.entries(expected).every(
      ([key, value]) => Object.hasOwn(actual, key) && actual[key] === value,
    )
  );
}

export function receiptStatus(
  legacy: boolean,
  receipts: () => string[],
  read: (file: string) => Record<string, unknown>,
  expected: Runtime,
) {
  if (legacy) {
    return 'legacy';
  }
  const files = receipts();
  if (files.length === 0) {
    return 'missing';
  }
  for (const file of files) {
    const actual = read(file);
    if (!matchingRuntime(actual, expected)) {
      return { mismatch: actual };
    }
  }
  return 'verified';
}
