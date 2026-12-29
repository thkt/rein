import { matchesAny, mutantsRecordFile, type FeedbackConfig } from './config.ts';
import { lockfileNames } from './lockfiles.ts';

const fullRunGlobs = ['package.json', ...lockfileNames, 'tsconfig.json', '.rein/config.json'];

export function planChanges(
  config: FeedbackConfig,
  tests: Set<string>,
  paths: string[],
  ancestorLockfiles: string[] = [],
) {
  const globals = [...fullRunGlobs, ...config.globalChanges];
  return paths.map((path) => {
    const rules = config.dependencies.filter((rule) => matchesAny(path, rule.inputs));
    const mapped = rules.flatMap((rule) => rule.tests);
    const test = tests.has(path);
    const global = ancestorLockfiles.includes(path) || matchesAny(path, globals);
    const ignored = matchesAny(path, config.ignoredChanges);
    const declared = !global && !test && !mapped.length && (ignored || path === mutantsRecordFile);
    const targets = mapped.filter((file) => tests.has(file));
    const missingTarget = targets.length !== mapped.length;
    return {
      path,
      rules,
      global,
      ignored,
      declared,
      traceImports: !test && !global,
      targets: test ? [path, ...targets] : targets,
      missingTarget,
    };
  });
}

type Targets = { path: string; targets: string[]; ignored: boolean };

export function selectCandidates<T extends Targets>(
  tests: string[],
  changes: T[],
  always: Iterable<string>,
  reached?: Map<string, string[]>,
) {
  const selected = new Set(always);
  const unresolved: T[] = [];
  const ignoredButUsed: string[] = [];
  for (const change of changes) {
    const { path, targets, ignored } = change;
    const files = [...targets, ...(reached?.get(path) ?? [])];
    if (!files.length) {
      unresolved.push(change);
    } else if (ignored) {
      ignoredButUsed.push(path);
    }
    for (const file of files) {
      selected.add(file);
    }
  }
  return { files: tests.filter((file) => selected.has(file)), unresolved, ignoredButUsed };
}

export function selectFromInventory(
  config: FeedbackConfig | undefined,
  available: Set<string>,
  changes: string[],
  regularFile: (path: string) => boolean,
) {
  const tests = [...available];
  const all = { kind: 'all', tests };
  if (config?.runner !== 'bun') {
    return all;
  }
  const plan = planChanges(config, available, changes);
  const unsafe = plan.some(
    ({ path, global, missingTarget }) =>
      global ||
      path === 'bun.lockb' ||
      missingTarget ||
      !regularFile(path) ||
      (!available.has(path) && matchesAny(path, config.testGlobs)),
  );
  const assurance = new Set(config.assurance);
  if (unsafe || !assurance.isSubsetOf(available)) {
    return all;
  }
  const always = tests.filter((path) => assurance.has(path) || !matchesAny(path, config.testGlobs));
  const { files, unresolved } = selectCandidates(tests, plan, always);
  return unresolved.length || files.length === tests.length ? all : { kind: 'some', tests: files };
}
