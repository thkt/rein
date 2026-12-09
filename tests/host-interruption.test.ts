import { expect, test } from 'bun:test';
import { unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  affectedRuntimeArgvUnderBun,
  cancelWithoutLeftovers,
} from './support/rein-cancellation.ts';
import { config, files, header, run, seededFixture } from './support/rein-batch.ts';
import { expectSuccess } from './support/command-exit.ts';
import { useGeneratedSkill } from './support/rein-skill.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();
useGeneratedSkill();

test('ホストがプロセスグループを強制終了しても、Bunのleaderとworkerが残らず、次の実行は関連選択へ戻る', async () => {
  await seededFixture(
    {
      ...files,
      '.rein.json': JSON.stringify({ ...config, bunWorkers: 2 }),
      'test/b.test.ts': `${header}import { writeFileSync } from 'node:fs';
test('b', async () => {
  if (process.env.CANCEL_TRACE) {
    writeFileSync(process.env.CANCEL_TRACE, JSON.stringify({ child: process.pid, parent: process.ppid }));
    await new Promise(() => {});
  }
  expect(1).toBe(1);
}, 30000);\n`,
    },
    async (f) => {
      await writeFile(join(f.repo, 'new-input.txt'), 'unknown input\n');
      const cancelled = await cancelWithoutLeftovers(
        f,
        affectedRuntimeArgvUnderBun,
        'group SIGKILL',
      );
      expect(cancelled.aliveBefore).toEqual([true, true]);
      await unlink(join(f.repo, 'new-input.txt'));
      const repaired = expectSuccess(run(f, ['run', 'check:affected']));
      expect(repaired.output).toContain('quality選択: 1');
      expect(repaired.output).not.toContain('quality全件の理由:');
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 3;\n');
      const affected = expectSuccess(run(f, ['run', 'check:affected']));
      expect(affected.output).toContain('quality選択: 1');
      expect(affected.output).not.toContain('quality全件の理由:');
    },
  );
}, 20000);
