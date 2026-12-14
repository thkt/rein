import { spyOn } from 'bun:test';
import { codexHooks } from '../../src/codex-hooks.ts';

export const pre = {
  pluginId: 'rein@rein',
  eventName: 'preToolUse',
  matcher: 'Bash',
  handlerType: 'command',
  command: 'node /rein/hooks/commit-hook.mjs',
  enabled: true,
  trustStatus: 'trusted',
};
export const post = { ...pre, eventName: 'postToolUse' };

export function report(
  hooks: unknown[],
  plugin = { installed: true, enabled: true },
  errors: unknown[] = [],
) {
  return reportProjects([{ cwd: process.cwd(), hooks, errors }], plugin);
}

export async function reportProjects(data: unknown[], plugin = { installed: true, enabled: true }) {
  const replies = [{}, { data }, { marketplaces: [{ plugins: [{ id: 'rein@rein', ...plugin }] }] }];
  const spawn = Bun.spawn;
  const mock = spyOn(Bun, 'spawn').mockImplementation(
    <I extends Bun.Spawn.Writable, O extends Bun.Spawn.Readable, E extends Bun.Spawn.Readable>(
      _: unknown,
      options?: Bun.Spawn.SpawnOptions<I, O, E>,
    ) =>
      spawn(
        [
          process.execPath,
          '-e',
          `for await (const line of console) {
    const {id}=JSON.parse(line);
    if(id) console.log(JSON.stringify({id,result:${JSON.stringify(replies)}[id-1]}));
  }`,
        ],
        options,
      ),
  );
  try {
    return await codexHooks(process.cwd());
  } finally {
    mock.mockRestore();
  }
}
