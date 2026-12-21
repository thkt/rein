export function canReplace(current: string | null, expected: string | null) {
  return current === expected;
}

export function keepEdits(exitCode: number | string | null | undefined) {
  return exitCode === undefined || exitCode === 0;
}

export function reverseEdit<T>(before: T, after: T) {
  return { expected: after, replacement: before };
}
