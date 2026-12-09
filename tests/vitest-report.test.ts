import { expect, test } from 'bun:test';
import { failedVitestFiles } from '../src/vitest-report.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

const root = '/work/copy/repo';

const report = JSON.stringify({
  numFailedTestSuites: 3,
  numTotalTests: 4,
  success: false,
  testResults: [
    {
      assertionResults: [{ fullName: 'a', status: 'passed', title: 'a', failureMessages: [] }],
      name: `${root}/test/a.test.ts`,
      status: 'passed',
      message: '',
    },
    {
      assertionResults: [
        { fullName: 'b', status: 'failed', title: 'b', failureMessages: ['expected 1 to be 2'] },
      ],
      name: `${root}/test/b.test.ts`,
      status: 'failed',
      message: '',
    },
    {
      assertionResults: [{ fullName: 'c', status: 'pending', title: 'c', failureMessages: [] }],
      name: `${root}/test/c.test.ts`,
      status: 'failed',
      message: '',
    },
    {
      assertionResults: [],
      name: `${root}/test/d.test.ts`,
      status: 'failed',
      message: "Cannot find module '../src/missing.ts' imported from test/d.test.ts",
    },
  ],
});

test('Vitestの報告からは、assertionResultsにfailedを持つファイルと、読み込みで落ちてmessageを持つファイルだけを落ちたテストファイルとし、通ったファイルと--bail=1で止められたファイルは数えない', () => {
  expect(failedVitestFiles(report, root)).toEqual(['test/b.test.ts', 'test/d.test.ts']);
});

test('Vitestの報告がJSONでないか、testResultsが配列でないか、ファイルの名前が写しの中のパスでなければ、エラーで止まる', () => {
  expect(() => failedVitestFiles('not json', root)).toThrow(SyntaxError);
  expect(() => failedVitestFiles(JSON.stringify({ testResults: {} }), root)).toThrow(
    'VitestのtestResultsが配列ではありません',
  );
  expect(() =>
    failedVitestFiles(
      JSON.stringify({
        testResults: [
          { assertionResults: [], name: '/elsewhere/x.test.ts', status: 'failed', message: 'x' },
        ],
      }),
      root,
    ),
  ).toThrow('写しの外のテストファイルです: /elsewhere/x.test.ts');
});
