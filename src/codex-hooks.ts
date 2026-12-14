import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import manifest from '../plugins/rein/hooks/hooks.json';
import { assertObject, isRecord } from './values.ts';

const pluginId = 'rein@rein';
const unavailable =
  '取得不能。Codex CLIのバージョン、app-serverの応答、reinのマーケットプレイス登録を確認して再実行してください';

function records(value: unknown) {
  assert(Array.isArray(value) && value.every(isRecord));
  return value;
}

function commitHook(hook: Record<string, unknown>, event: 'PreToolUse' | 'PostToolUse') {
  const definition = manifest.hooks[event][0];
  const command = hook.command;
  if (
    hook.eventName !== (event === 'PreToolUse' ? 'preToolUse' : 'postToolUse') ||
    hook.matcher !== definition?.matcher ||
    hook.handlerType !== 'command' ||
    typeof command !== 'string'
  ) {
    return false;
  }
  const root = /(?:node|bun) "?(\/[^"$`\\\r\n]+)\/hooks\/commit-hook\.mjs/.exec(command)?.[1];
  if (
    root === undefined ||
    (hook.sourcePath !== undefined && hook.sourcePath !== root + '/hooks/hooks.json')
  ) {
    return false;
  }
  if (command === definition?.hooks[0]?.command.replaceAll('${CLAUDE_PLUGIN_ROOT}', () => root)) {
    return true;
  }
  const script = root + '/hooks/commit-hook.mjs';
  return ['node', 'bun'].some(
    (runtime) =>
      command === `${runtime} "${script}"` ||
      (/^[\p{L}\p{M}\p{N}._@%+,=:/-]+$/u.test(script) && command === `${runtime} ${script}`),
  );
}

function mayBeReinError(error: Record<string, unknown>) {
  if (typeof error.path !== 'string') {
    return true;
  }
  const cached = /\/plugins\/cache\/([^/]+)\/([^/]+)\//.exec(error.path);
  if (cached) {
    return cached[2] + '@' + cached[1] === pluginId;
  }
  return (
    /(?:^|\/)rein(?:\/[^/]+)?\/hooks\/hooks\.json$/.test(error.path) ||
    !error.path.endsWith('/hooks/hooks.json')
  );
}

function missingReason(result: Record<string, unknown>, hasHooks: boolean, errors: unknown) {
  const plugins = records(result.marketplaces)
    .flatMap((market) => records(market.plugins))
    .filter((plugin) => plugin.id === pluginId);
  const [plugin] = plugins;
  if (plugins.length !== 1 || !plugin) {
    return unavailable;
  }
  if (hasHooks && (plugin.installed !== true || plugin.enabled !== true)) {
    return unavailable;
  }
  if (plugin.installed === false && plugin.enabled === false) {
    return 'rein@reinは未導入です。codex plugin add rein@reinで導入してください';
  }
  if (plugin.installed !== true) {
    return unavailable;
  }
  if (plugin.enabled === false) {
    return 'rein@reinが無効です。Codexでプラグインを有効にしてください';
  }
  if (records(errors).some(mayBeReinError)) {
    return unavailable;
  }
  return plugin.enabled === true
    ? 'hook未検出。rein@reinのバージョンとhooks/hooks.jsonを確認してください'
    : unavailable;
}

function hookStatus(matches: Record<string, unknown>[], when: string, missing: string) {
  const [hook] = matches;
  if (!hook || matches.length !== 1) {
    return {
      enabled: null,
      trustStatus: null,
      ready: false,
      message: matches.length === 0 ? missing : unavailable,
    };
  }
  const enabled = typeof hook.enabled === 'boolean' ? hook.enabled : null;
  const trustStatus = typeof hook.trustStatus === 'string' ? hook.trustStatus : null;
  const ready = enabled === true && trustStatus === 'trusted';
  return {
    enabled,
    trustStatus,
    ready,
    message: ready ? '有効・承認済み' : guidance(enabled, trustStatus, when),
  };
}

function guidance(enabled: boolean | null, trustStatus: string | null, when: string) {
  const actions = [];
  if (enabled === false) {
    actions.push('無効です。hookを有効にしてください');
  }
  const needsApproval = trustStatus === 'modified' || trustStatus === 'untrusted';
  if (needsApproval) {
    const reason = trustStatus === 'modified' ? '変更後の再承認待ち' : '未承認';
    actions.push(
      `${reason}です。CLIの /hooks またはデスクトップの「Review hooks」で内容を確認し承認してください`,
    );
  }
  if (enabled === null || (!needsApproval && trustStatus !== 'trusted')) {
    actions.push(unavailable);
  }
  const impact = enabled === false || needsApproval ? `commit${when}の検査は動きません。` : '';
  return impact + actions.join('。');
}

async function query(repo: string) {
  const server = Bun.spawn(['codex', 'app-server'], {
    cwd: repo,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'ignore',
    timeout: 10000,
    killSignal: 'SIGKILL',
  });
  const lines = createInterface({ input: Readable.from(server.stdout) });
  const responses = lines[Symbol.asyncIterator]();
  async function request(id: number, method: string, params: Record<string, unknown>) {
    await server.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    await server.stdin.flush();
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop
      const line = await responses.next();
      assert(line.done !== true);
      const response: unknown = JSON.parse(line.value);
      assertObject(response);
      if (response.id === id) {
        assertObject(response.result);
        return response.result;
      }
    }
  }
  try {
    await request(1, 'initialize', {
      clientInfo: { name: 'rein', version: '1' },
      capabilities: { experimentalApi: true },
    });
    await server.stdin.write('{"method":"initialized"}\n');
    const cwds = [repo];
    const result = await request(2, 'hooks/list', { cwds });
    const entries = records(result.data).filter((item) => item.cwd === repo);
    const [entry] = entries;
    assert(entries.length === 1 && entry);
    const hooks = records(entry.hooks).filter((hook) => hook.pluginId === pluginId);
    const pre = hooks.filter((hook) => commitHook(hook, 'PreToolUse'));
    const post = hooks.filter((hook) => commitHook(hook, 'PostToolUse'));
    let missing = unavailable;
    if (pre.length === 0 || post.length === 0) {
      try {
        missing = missingReason(
          await request(3, 'plugin/list', { cwds, marketplaceKinds: ['local'] }),
          hooks.length > 0,
          entry.errors,
        );
      } catch {
        missing = unavailable;
      }
    }
    return { pre, post, missing };
  } finally {
    lines.close();
    await server.stdin.end();
    await server.exited;
  }
}

export async function codexHooks(repo: string) {
  const { pre, post, missing } = await query(repo).catch(() => ({
    pre: [],
    post: [],
    missing: unavailable,
  }));
  const PreToolUse = hookStatus(pre, '前', missing);
  const PostToolUse = hookStatus(post, '後', missing);
  return { ready: PreToolUse.ready && PostToolUse.ready, PreToolUse, PostToolUse };
}
