import { expect, test } from 'bun:test';
import { matchesAny, matchingGlobs } from '../src/config.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

test('先頭のglobに一致した後も、後続のglobを含めてパスごとに判定する', () => {
  const globs = ['src/**/*.ts', 'test/[a]?.js'];
  const paths = [
    'src/a.ts',
    'test/[a]1.js',
    'src/lib/b.ts',
    'test/a1.js',
    'test/[a]/.js',
    'src/aXts',
    'test/[a]2.js',
  ];
  expect(paths.filter((path) => matchesAny(path, globs))).toEqual([
    'src/a.ts',
    'test/[a]1.js',
    'src/lib/b.ts',
    'test/[a]2.js',
  ]);
});

test('同じ配列のglobを差し替えたり削除したりすると現在の指定だけに一致する', () => {
  const globs = ['*.ts'];
  const matching = () => ['a.ts', 'src/a.ts', 'a.js'].filter((path) => matchesAny(path, globs));
  expect(matching()).toEqual(['a.ts']);
  globs[0] = '*.js';
  expect(matching()).toEqual(['a.js']);
  globs.pop();
  expect(matching()).toEqual([]);
});

test('同じ配列でmatchesAnyが早期一致した後も、matchingGlobsは一致する全globを入力順に返す', () => {
  const globs = ['src/**', 'docs/**', 'src/a.ts', 'src/*.ts'];
  expect(matchesAny('src/a.ts', globs)).toBe(true);
  expect(matchingGlobs('src/a.ts', globs)).toEqual(['src/**', 'src/a.ts', 'src/*.ts']);
  expect(matchingGlobs('README.md', globs)).toEqual([]);
});
