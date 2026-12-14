import { assessHooks } from '../../src/codex-hooks.ts';
import manifest from '../../plugins/rein/hooks/hooks.json';

export function definition(root: string) {
  const command = manifest.hooks.PreToolUse[0]?.hooks[0]?.command;
  if (command === undefined) {
    throw new Error('PreToolUse');
  }
  return {
    sourcePath: root + '/hooks/hooks.json',
    command: command.replaceAll('${CLAUDE_PLUGIN_ROOT}', () => root),
  };
}

export const pre = {
  source: 'plugin',
  ...definition('/plugins/cache/rein/rein/0.9.0'),
  pluginId: 'rein@rein',
  eventName: 'preToolUse',
  matcher: 'Bash',
  handlerType: 'command',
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
  return assessHooks(process.cwd(), data, async () => ({
    marketplaces: [{ plugins: [{ id: 'rein@rein', ...plugin }] }],
  }));
}
