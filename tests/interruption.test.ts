import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { alive, forceKill, waitFor } from './support/rein-cancellation.ts';
import {
  bunArgsOfGeneratedAffected,
  baseEnv,
  config,
  files,
  header,
  seededFixture,
  run,
} from './support/rein-batch.ts';
import { useGeneratedSkill } from './support/rein-skill.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();
useGeneratedSkill();

function testWritingPidThenHangingUnderBatchSignals(name: string) {
  return `${header}import { writeFileSync } from 'node:fs';
test('${name}', async () => {
  if (process.env.BATCH_SIGNALS) {
    writeFileSync(process.env.BATCH_SIGNALS + '/${name}.pid', String(process.pid));
    await new Promise(() => {});
  }
  expect(1).toBe(1);
}, 30000);\n`;
}

function workerPids(directory: string) {
  return ['b', 'c']
    .map((name) => join(directory, `${name}.pid`))
    .filter(existsSync)
    .map((path) => Number(readFileSync(path, 'utf8')));
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test(`生成入口の${signal}取消は起動済みworkerを終了し、一括候補の成功記録を採用しない`, async () => {
    await seededFixture(
      {
        ...files,
        '.rein.json': JSON.stringify({ ...config, bunWorkers: 2 }),
        'test/a.test.ts':
          header +
          "import { writeFileSync } from 'node:fs'; test('a', () => { expect(1).toBe(1); if (process.env.BATCH_SIGNALS) writeFileSync(process.env.BATCH_SIGNALS + '/a.done', 'done'); });\n",
        'test/b.test.ts': testWritingPidThenHangingUnderBatchSignals('b'),
        'test/c.test.ts': testWritingPidThenHangingUnderBatchSignals('c'),
      },
      async (f) => {
        await writeFile(join(f.repo, 'new-input.txt'), 'unknown input\n');
        const command = spawn(process.execPath, bunArgsOfGeneratedAffected, {
          cwd: f.repo,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...baseEnv(f), BATCH_SIGNALS: f.signalsOutsideRepo },
        });
        let output = '';
        for (const stream of [command.stdout, command.stderr]) {
          stream.on('data', (data: Buffer) => {
            output += data.toString();
          });
        }
        let result: { code: number | null; signal: NodeJS.Signals | null } | undefined;
        const ended = new Promise<void>((done, fail) => {
          command.once('close', (code, received) => {
            result = { code, signal: received };
            done();
          });
          command.once('error', fail);
        });
        try {
          await waitFor(
            () =>
              existsSync(join(f.signalsOutsideRepo, 'a.done')) &&
              existsSync(join(f.signalsOutsideRepo, 'b.pid')),
            () => `取消前の成功対照と実行中テストが揃いません: ${output}`,
          );
          const pids = workerPids(f.signalsOutsideRepo);
          expect(pids.length).toBeGreaterThan(0);
          expect(pids.every(alive)).toBe(true);
          command.kill(signal);
          await waitFor(
            () => result !== undefined,
            () => `取消が完了しません: ${output}`,
          );
          expect(result?.code, output).not.toBe(0);
          await waitFor(
            () => workerPids(f.signalsOutsideRepo).every((pid) => !alive(pid)),
            () => '生成入口の終了後もworkerが残っています',
            1000,
          );
          await unlink(join(f.repo, 'new-input.txt'));
          await writeFile(join(f.repo, 'src/input.ts'), files['src/input.ts']);
          await writeFile(
            join(f.repo, 'test/d.test.ts'),
            `${header}test('d', () => expect(1).toBe(1));\n`,
          );
          const retried = run(f, ['run', 'check:affected']);
          expect(retried.code, retried.output).toBe(0);
          expect(retried.output).toContain('quality選択: 4');
          expect(retried.output).toContain('依存記録がありません');
        } finally {
          if (command.pid !== undefined) {
            forceKill(-command.pid);
          }
          await ended;
        }
      },
    );
  }, 20000);
}
