import { expect, test } from 'bun:test';
import { matchesAny, matchingGlobs } from '../src/config.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

type Matcher = RegExp | Bun.Glob;

const measuring = process.env.MEASURE_GLOBS === '1';
const misses = Array.from({ length: 20 }, (_, i) => `src/pkg${i}/**/*.test.ts`);
const paths = Array.from({ length: 10000 }, (_, i) => `src/lib/f${i}.ts`);
const cases = [
  { name: '単一', patterns: misses.slice(0, 1), hits: 0, created: 1 },
  {
    name: '早期一致',
    patterns: ['src/**/*.ts', ...misses.slice(1)],
    hits: paths.length,
    created: 1,
  },
  { name: '多数不一致', patterns: misses, hits: 0, created: 20 },
];

function observeMatchers(run: () => void, record: (matcher: Matcher) => void) {
  const regexp = globalThis.RegExp;
  const glob = Bun.Glob;
  function observe<T extends Matcher>(matcher: T) {
    record(matcher);
    return matcher;
  }
  try {
    globalThis.RegExp = new Proxy(regexp, {
      construct: (target, args: Parameters<RegExpConstructor>) => observe(new target(...args)),
      apply: (target, _receiver, args: Parameters<RegExpConstructor>) => observe(target(...args)),
    });
    Bun.Glob = new Proxy(glob, {
      construct: (target, args: ConstructorParameters<typeof Bun.Glob>) =>
        observe(new target(...args)),
    });
    run();
  } finally {
    Bun.Glob = glob;
    globalThis.RegExp = regexp;
  }
}

function countMatchers(name: string, run: () => void) {
  let count = 0;
  observeMatchers(run, () => {
    count++;
  });
  if (measuring) {
    console.log(name, 'RegExp + Bun.Glob', count);
  }
  return count;
}

for (const { name, patterns, hits, created } of cases) {
  test(`${name}で同じ設定の変換結果を再利用する`, () => {
    if (measuring) {
      const times = Array.from({ length: 9 }, () => {
        const globs = [...patterns];
        const start = performance.now();
        const matched = paths.filter((path) => matchesAny(path, globs));
        const elapsed = performance.now() - start;
        expect(matched).toHaveLength(hits);
        return elapsed;
      });
      console.log(name, 'median ms', times.toSorted((a, b) => a - b)[4]);
    }

    const original = globalThis.RegExp;
    let regexpCount = 0;
    let regexpMatched: string[] = [];
    observeMatchers(
      () => {
        const globs = [...patterns];
        regexpMatched = paths.filter((path) => matchesAny(path, globs));
      },
      (matcher) => {
        if (matcher instanceof original) {
          regexpCount++;
        }
      },
    );
    if (measuring) {
      console.log(name, 'RegExp', regexpCount);
    }
    expect(regexpMatched).toHaveLength(hits);
    const baseline = paths.length * (hits ? 1 : patterns.length);
    expect(regexpCount).toBeLessThan(baseline);

    const globs = [...patterns];
    let matched: string[] = [];
    const count = countMatchers(name, () => {
      matched = paths.filter((path) => matchesAny(path, globs));
    });
    expect(matched).toHaveLength(hits);
    expect(count).toBe(created);
  }, 60000);

  test(`${name}でRegExpとBun.Globの生成を合わせて比較する`, () => {
    const globs = patterns.map((pattern) => `${name}/${pattern}`);
    const inputs = paths.map((path) => `${name}/${path}`);
    let count = 0;
    let matched: string[] = [];
    let matching: string[][] = [];
    let matchesAnyCount = 0;
    observeMatchers(
      () => {
        matched = inputs.filter((input) => matchesAny(input, globs));
        matchesAnyCount = count;
        matching = inputs.map((input) => matchingGlobs(input, globs));
      },
      () => {
        count++;
      },
    );
    expect(matched.length).toBe(hits);
    if (!matchesAnyCount || measuring) {
      console.log(name, 'RegExp + Bun.Glob', matchesAnyCount || '生成経路未観測');
    }
    if (matchesAnyCount) {
      expect(matchesAnyCount).toBeLessThan(inputs.length * (hits ? 1 : globs.length));
    }
    if (measuring) {
      console.log(name, 'RegExp + Bun.Glob', count);
    }
    expect(matched).toHaveLength(hits);
    expect(matching).toEqual(inputs.map(() => globs.slice(0, hits ? 1 : 0)));
    expect(count).toBe(globs.length);
  }, 60000);
}

test('固有の設定を手放した後の照合器の残存数を記録する', async () => {
  const refs: WeakRef<Matcher>[] = [];
  for (const size of [100, 1000, 10000]) {
    const prefixes = Array.from({ length: size }, (_, i) => `retain/${size}/${i}`);
    const observed = refs.length;
    let matched: string[] = [];
    observeMatchers(
      () => {
        matched = prefixes.flatMap((prefix) => {
          const globs = [`${prefix}/**/*.ts`];
          return [`${prefix}/a.ts`, `${prefix}/sub/b.ts`].filter((path) => matchesAny(path, globs));
        });
      },
      (matcher) => refs.push(new WeakRef(matcher)),
    );
    expect(matched.length).toBe(size * 2);
    expect(matched).toHaveLength(size * 2);
    expect(refs.length - observed, '照合器の生成経路を観測できない').toBeGreaterThanOrEqual(size);
    await Bun.sleep(1);
    Bun.gc(true);
    const retained = refs.filter((ref) => ref.deref() !== undefined).length;
    console.log(
      size,
      '設定追加後の累計残存数/生成数',
      refs.length ? `${retained}/${refs.length}` : '生成経路未観測',
    );
    expect(retained).toBeLessThan(refs.length / 10);
  }
}, 60000);
