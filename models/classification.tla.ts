import { classifyTests } from '../src/classification-policy.ts';

type Group = 'empty' | 'a' | 'b' | 'both' | 'reverse' | 'duplicate' | 'outside';
let collected: Group = 'both';
let configured: Group = 'empty';
let dependency: Group = 'empty';
let single = false;

export function collect(actual: Group, one: boolean) {
  collected = actual;
  single = one;
}

export function configure(assurance: Group) {
  configured = assurance;
}

export function depend(targets: Group) {
  dependency = targets;
}

function files(group: Group) {
  if (group === 'empty') return [];
  if (group === 'both') return ['a', 'b'];
  if (group === 'reverse') return ['b', 'a'];
  if (group === 'duplicate') return ['a', 'a'];
  if (group === 'outside') return ['a', 'x'];
  return [group];
}

export function exactPartition() {
  const expected = single ? ['a'] : ['a', 'b'];
  const actual = files(collected);
  const slow = files(configured);
  const targets = files(dependency);
  const result = classifyTests(expected, actual, slow, [{ tests: ['a'] }, { tests: targets }]);
  const valid =
    (single ? collected === 'a' : collected === 'both' || collected === 'reverse') &&
    configured !== 'duplicate' &&
    [...slow, ...targets].every((file) => expected.includes(file));
  if (typeof result === 'string') return !valid;
  return (
    valid &&
    result.all.join('') === expected.join('') &&
    result.assurance.join('') === slow.join('') &&
    result.quality.length + result.assurance.length === actual.length &&
    actual.every((file) => result.quality.includes(file) !== result.assurance.includes(file))
  );
}
