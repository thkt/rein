import { expectOutputToContain } from './support/command-output.ts';
import {
  applyFeedback,
  tracedExecutionsInWrittenOrder,
  feedbackTraceFile,
  config as batchConfig,
  files as batchFiles,
  run as runFeedback,
} from './support/rein-batch.ts';
import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { mutatorVersion } from './support/rein-skill.ts';
import { baseEnv, commitFixture, fixture, git, header } from './support/runner-affected.ts';
import type { Fixture } from './support/runner-affected.ts';
import { expectSuccess } from './support/command-exit.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

function run(f: Fixture, args: string[]) {
  return runFeedback(
    f,
    args,
    {
      PATH: `${dirname(process.execPath)}:${baseEnv(f).PATH ?? ''}`,
      FEEDBACK_TRACE: feedbackTraceFile(f),
    },
    30000,
  );
}

const source =
  "import type { Generated } from '../generated/value.ts';\nexport type Value = number;\nexport const value: Generated = 1;\n";
const generated = 'export type Generated = number;\n';

for (const {
  origin,
  prefix,
  failureTrace,
  successTrace,
  checkPrefix,
  prepare,
  feedback,
  legacyExit,
} of [
  {
    origin: 'package script',
    prefix: ['typecheck', 'legacy'],
    failureTrace: ['typecheck'],
    successTrace: ['typecheck', 'legacy', 'quality'],
    checkPrefix: 'bun run typecheck && bun run check:legacy',
    prepare: [],
    feedback: 'bun run typecheck && bun run check:legacy && bun run check:affected',
    legacyExit: 7,
  },
  {
    origin: '既存prepare',
    prefix: ['generate', 'typecheck', 'legacy'],
    failureTrace: ['generate', 'typecheck'],
    successTrace: ['generate', 'typecheck', 'legacy', 'quality'],
    checkPrefix: 'bun run prepare:tests',
    prepare: [process.execPath, 'run', 'prepare:tests'],
    feedback: 'bun run check:affected',
    legacyExit: 1,
  },
]) {
  test(`Bunの型検査を${origin}から接続し、検査範囲と修正後の復帰を保つ`, async () => {
    const scripts = {
      typecheck:
        'bun scripts/trace.ts typecheck && bun check --no-script -p tsconfig.type-tests.json',
      'check:legacy': 'bun scripts/legacy.ts',
      'prepare:tests': 'bun scripts/generate.ts && bun run typecheck && bun run check:legacy',
      check: checkPrefix + ' && bun test ./test && bun scripts/trace.ts build',
    };
    const config = {
      ...batchConfig,
      assurance: ['test/assurance.test.ts'],
      prepare,
      bunArgs: ['--no-env-file'],
      testArgs: [],
      globalChanges: ['scripts/**', 'tsconfig*.json', 'prepare-input.json'],
      dependencies: [],
    };
    await fixture(
      {
        'package.json': JSON.stringify({
          private: true,
          type: 'module',
          packageManager: 'bun@1.4.4',
          scripts,
          devDependencies: { '@mizchi/mutator': mutatorVersion },
        }),
        '.gitignore': 'generated/\n',
        '.rein/config.json': JSON.stringify(config),
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            strict: true,
            noEmit: true,
            target: 'ES2025',
            module: 'Preserve',
            allowImportingTsExtensions: true,
            types: [],
          },
          include: ['src/**/*.ts'],
        }),
        'tsconfig.type-tests.json': JSON.stringify({
          extends: './tsconfig.json',
          include: ['src/**/*.ts', 'type-tests/**/*.ts', 'generated/**/*.ts'],
          exclude: ['outside/**'],
        }),
        'src/value.ts': source,
        'generated/value.ts': generated,
        'type-tests/contract.ts':
          "import type { Value } from '../src/value.ts';\nexport const compatible: Value = 1;\n",
        'outside/excluded.ts': 'export const excluded: number = "outside existing scope";\n',
        'prepare-input.json': '{"compatible":true}\n',
        'scripts/trace.ts':
          "import { appendFileSync } from 'node:fs';\nappendFileSync(process.env.FEEDBACK_TRACE!, process.argv[2] + '\\n');\n",
        'scripts/generate.ts':
          "import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';\n" +
          "appendFileSync(process.env.FEEDBACK_TRACE!, 'generate\\n');\n" +
          "mkdirSync('generated', { recursive: true });\n" +
          `writeFileSync('generated/value.ts', ${JSON.stringify(generated)});\n`,
        'scripts/legacy.ts':
          "import { appendFileSync, readFileSync } from 'node:fs';\n" +
          "appendFileSync(process.env.FEEDBACK_TRACE!, 'legacy\\n');\n" +
          "if (!JSON.parse(readFileSync('prepare-input.json', 'utf8')).compatible) { console.error('LEGACY_PREPARE_DIAGNOSTIC'); process.exit(7); }\n",
        'scripts/collect.ts': batchFiles['scripts/collect.ts'],
        'test/quality.test.ts':
          header +
          "import { appendFileSync } from 'node:fs';\nimport { value } from '../src/value.ts';\n" +
          "test('value', () => { appendFileSync(process.env.FEEDBACK_TRACE!, 'quality\\n'); expect(value).toBe(1); });\n",
        'test/assurance.test.ts':
          header +
          "import { appendFileSync, existsSync, unlinkSync, writeFileSync } from 'node:fs';\n" +
          "test('cleanup', () => { const trace = process.env.FEEDBACK_TRACE!; appendFileSync(trace, 'assurance\\n'); const resource = trace + '.resource'; writeFileSync(resource, 'temporary'); unlinkSync(resource); expect(existsSync(resource)).toBe(false); });\n",
      },
      async (f) => {
        const trace = feedbackTraceFile(f);
        await writeFile(trace, '');
        expectSuccess(run(f, ['run', 'check']));
        const originalChecks = await tracedExecutionsInWrittenOrder(f);
        expect(originalChecks.slice(0, prefix.length), '全体checkは前段を順に実行する').toEqual(
          prefix,
        );
        expect(
          originalChecks.slice(prefix.length).toSorted(),
          'テストファイルの順はBunが決めるので、並べ替えて比べる',
        ).toEqual(['assurance', 'build', 'quality']);

        expectSuccess(applyFeedback(f, feedback, run));
        const packageAfter: unknown = JSON.parse(
          await readFile(join(f.repo, 'package.json'), 'utf8'),
        );
        expect(packageAfter).toMatchObject({ scripts });
        expect(await readFile(join(f.repo, '.rein/config.json'), 'utf8')).toBe(
          JSON.stringify(config),
        );
        await writeFile(trace, '');
        const classified = expectSuccess(run(f, ['run', 'check:classification', '--json']));
        expect(await tracedExecutionsInWrittenOrder(f)).toEqual([]);
        expectOutputToContain(classified, 'test/quality.test.ts', 'test/assurance.test.ts');
        commitFixture(f.repo, 'configured typecheck');

        const validAloneButBreaksUnchangedUserInTsconfig = source.replace(
          'Value = number',
          'Value = string',
        );
        await writeFile(join(f.repo, 'src/value.ts'), validAloneButBreaksUnchangedUserInTsconfig);
        expectSuccess(run(f, ['check', '--no-script', 'src/value.ts']));

        const feedbackWith = async (input: string) => {
          await writeFile(join(f.repo, 'src/value.ts'), input);
          expect(git(f.repo, 'diff', '--name-only')).toBe('src/value.ts');
          await writeFile(trace, '');
          const checked = run(f, ['run', 'check:feedback']);
          expect(await readFile(join(f.repo, 'src/value.ts'), 'utf8')).toBe(input);
          return checked;
        };

        expectSuccess(await feedbackWith(source + '// normal\n'));
        expect(await tracedExecutionsInWrittenOrder(f)).toEqual(successTrace);

        const invalid = await feedbackWith(validAloneButBreaksUnchangedUserInTsconfig);
        expect(invalid.code, invalid.output).toBe(1);
        expectOutputToContain(invalid, 'type-tests/contract.ts', 'TS2322');
        expect(await tracedExecutionsInWrittenOrder(f)).toEqual(failureTrace);

        expectSuccess(await feedbackWith(source + '// repaired\n'));
        expect(await tracedExecutionsInWrittenOrder(f)).toEqual(successTrace);

        await writeFile(join(f.repo, 'prepare-input.json'), '{"compatible":false}\n');
        await writeFile(trace, '');
        const legacyFailed = run(f, ['run', 'check:feedback']);
        expect(legacyFailed.code, legacyFailed.output).toBe(legacyExit);
        expect(legacyFailed.output).toContain('LEGACY_PREPARE_DIAGNOSTIC');
        expect(await tracedExecutionsInWrittenOrder(f)).toEqual(prefix);
        await writeFile(join(f.repo, 'prepare-input.json'), '{"compatible":true}\n');
        await writeFile(trace, '');
        expectSuccess(run(f, ['run', 'check:feedback']));
        expect(await tracedExecutionsInWrittenOrder(f)).toEqual(successTrace);

        await writeFile(trace, '');
        expectSuccess(run(f, ['run', 'check']));
        const finalChecks = await tracedExecutionsInWrittenOrder(f);
        expect(finalChecks.slice(0, prefix.length)).toEqual(prefix);
        expect(finalChecks.slice(prefix.length).toSorted()).toEqual([
          'assurance',
          'build',
          'quality',
        ]);
      },
    );
  }, 60000);
}
