import assert from 'node:assert/strict';
import { evaluateVerifications } from '../src/verification.ts';
import { fingerprint, preservedVersion, retainedEvidence } from '../src/verification-versions.ts';

const original = 'base\nold\ntest u\n';
const contents = new Map([
  ['a', original],
  ['append', original + 'test w\n'],
  ['prepend', "import 'w';\n" + original],
  ['middle', 'base\nchanged\ntest u\n'],
  ['b', 'test v\n'],
]);

function files(snapshot: string) {
  const result = new Map<string, Buffer>();
  for (const version of snapshot ? snapshot.split(',') : []) {
    const source = contents.get(version);
    assert(source !== undefined, version);
    const path = version === 'b' ? 'b' : 'a';
    assert(!result.has(path));
    result.set(path, Buffer.from(source));
  }
  return result;
}

function event(token: string, index: number) {
  const [kind, versions] = token.split(':');
  assert(
    kind !== undefined &&
      versions !== undefined &&
      ['edit', 'sibling', 'check', 'timeout'].includes(kind),
  );
  const current = files(versions);
  const edited = kind === 'edit' || kind === 'sibling';
  const first = current.entries().next().value;
  const detected = kind !== 'timeout';
  return {
    key: kind === 'sibling' ? String(index) : 'u',
    edited,
    detected,
    verdict: detected ? 'killed' : 'timedOut',
    paths: edited && first ? [first[0]] : [],
    snapshot: Object.fromEntries(
      Array.from(current, ([path, bytes]) => [path, fingerprint(bytes)]),
    ),
    preserved:
      kind === 'sibling' && first?.[0] === 'a'
        ? { a: preservedVersion(original, first[1].toString()) }
        : {},
  };
}

const seen = new Set<string>();
for (const row of (await Bun.stdin.text()).trim().split('\n')) {
  const [events, final, expected] = row.split('|');
  assert(events !== undefined && final !== undefined && expected !== undefined, row);
  const input = events + '|' + final;
  assert(!seen.has(input), row);
  seen.add(input);
  const tests = files(final);
  const entries = [
    { key: 'u', verdict: 'survived', snapshot: {} },
    ...events.split(' ').map(event),
  ];
  const [target] = evaluateVerifications(entries, (path, version) =>
    retainedEvidence(tests.get(path), version),
  );
  assert.deepEqual(target?.files, expected === '-' ? [] : [expected], row);
}
assert.equal(seen.size, 120);
