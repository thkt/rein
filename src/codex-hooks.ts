import assert from 'node:assert/strict';
import { normalize } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import manifest from '../plugins/rein/hooks/hooks.json';
import { assertObject, isRecord, nonblank } from './values.ts';

const pluginId = 'rein@rein';
const unavailable =
  '取得不能。Codex CLIのバージョン、app-serverの応答、reinのマーケットプレイス登録を確認して再実行してください';

function records(value: unknown) {
  assert(Array.isArray(value) && value.every(isRecord));
  return value;
}

function cachedPlugin(path: string) {
  const cached = /\/plugins\/cache\/([^/]+)\/([^/]+)\//.exec(normalize(path));
  return cached ? cached[2] + '@' + cached[1] : undefined;
}

function commandRoot(command: string) {
  return /(?:node|bun) "?(\/[^"$`\\\r\n]+)\/hooks\/commit-hook\.mjs/.exec(command)?.[1];
}

function mayBelongToRein(hook: Record<string, unknown>) {
  if (nonblank(hook.pluginId)) {
    return hook.pluginId === pluginId;
  }
  const owner = nonblank(hook.sourcePath) ? cachedPlugin(hook.sourcePath) : undefined;
  if (owner !== undefined) {
    return owner === pluginId;
  }
  const root = nonblank(hook.command) ? commandRoot(hook.command) : undefined;
  return root !== undefined && cachedPlugin(root + '/hooks/hooks.json') === pluginId;
}

function isCommitCommand(command: string, root: string, template: string | undefined) {
  if (command === template?.replaceAll('${CLAUDE_PLUGIN_ROOT}', () => root)) {
    return true;
  }
  const script = root + '/hooks/commit-hook.mjs';
  return ['node', 'bun'].some(
    (runtime) =>
      command === `${runtime} "${script}"` ||
      (/^[\p{L}\p{M}\p{N}._@%+,=:/-]+$/u.test(script) && command === `${runtime} ${script}`),
  );
}

function sourceIsUncertain(hook: Record<string, unknown>, root: string, errors: unknown) {
  const path = root + '/hooks/hooks.json';
  const owner = cachedPlugin(path);
  if (owner !== undefined && owner !== pluginId) {
    return true;
  }
  if (hook.sourcePath !== undefined && hook.sourcePath !== path) {
    return true;
  }
  return records(errors).some(
    (error) => !nonblank(error.path) || normalize(error.path) === normalize(path),
  );
}

type Candidate = Record<string, unknown> | 'unknown';

function commitHook(
  hook: Record<string, unknown>,
  event: 'PreToolUse' | 'PostToolUse',
  errors: unknown,
): Candidate | undefined {
  const definition = manifest.hooks[event][0];
  const fields = [
    [hook.pluginId, pluginId],
    [hook.eventName, event === 'PreToolUse' ? 'preToolUse' : 'postToolUse'],
    [hook.matcher, definition?.matcher],
    [hook.handlerType, 'command'],
  ];
  if (fields.some(([actual, expected]) => nonblank(actual) && actual !== expected)) {
    return undefined;
  }
  const command = hook.command;
  if (!nonblank(command)) {
    return 'unknown';
  }
  const root = commandRoot(command);
  if (root === undefined || !isCommitCommand(command, root, definition?.hooks[0]?.command)) {
    return undefined;
  }
  if (fields.some(([actual]) => !nonblank(actual)) || sourceIsUncertain(hook, root, errors)) {
    return 'unknown';
  }
  return hook;
}

function mayBeReinError(error: Record<string, unknown>) {
  if (typeof error.path !== 'string') {
    return true;
  }
  const owner = cachedPlugin(error.path);
  if (owner !== undefined) {
    return owner === pluginId;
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

function hookStatus(matches: Candidate[], when: string, missing: string) {
  const [hook] = matches;
  if (hook === undefined || hook === 'unknown' || matches.length !== 1) {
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
    const hooks = records(entry.hooks).filter(mayBelongToRein);
    const candidates = (event: 'PreToolUse' | 'PostToolUse') =>
      hooks
        .map((hook) => commitHook(hook, event, entry.errors))
        .filter((hook) => hook !== undefined);
    const pre = candidates('PreToolUse');
    const post = candidates('PostToolUse');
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
