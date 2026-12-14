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

type Metadata = Record<string, unknown>;
type Event = 'PreToolUse' | 'PostToolUse';
type Candidate = Metadata | 'unknown';

function definitionPath(value: unknown) {
  return nonblank(value) && value.startsWith('/') ? normalize(value) : undefined;
}

function cacheOwner(path: string) {
  const cache = /\/plugins\/cache\/([^/]+)\/([^/]+)\/[^/]+\/hooks\/hooks\.json$/.exec(path);
  return cache ? cache[2] + '@' + cache[1] : undefined;
}

function projectHooks(entry: Metadata) {
  const hooks = records(entry.hooks);
  const paths = new Set<string>();
  for (const hook of hooks) {
    const path = definitionPath(hook.sourcePath);
    if (hook.pluginId === pluginId && path !== undefined) {
      paths.add(path);
    }
  }
  const belongs = (path: string) => paths.has(path) || cacheOwner(path) === pluginId;
  const candidates = hooks.filter((hook) => {
    if (nonblank(hook.pluginId)) {
      return hook.pluginId === pluginId;
    }
    const path = definitionPath(hook.sourcePath);
    return path === undefined ? hook.source === 'plugin' : belongs(path);
  });
  const errors = new Set(records(entry.errors).map((error) => definitionPath(error.path)));
  const reinError = errors.values().some((path) => path !== undefined && belongs(path));
  const failed =
    reinError ||
    errors
      .values()
      .some((path) => path === undefined || (cacheOwner(path) === undefined && paths.size === 0));
  return { candidates, errors, failed, reinError };
}

function matchesCommand(command: string, path: string, event: Event) {
  const root = path.slice(0, -'/hooks/hooks.json'.length);
  const script = root + '/hooks/commit-hook.mjs';
  const template = manifest.hooks[event][0]?.hooks[0]?.command;
  return (
    command === template?.replaceAll('${CLAUDE_PLUGIN_ROOT}', () => root) ||
    ['bun', 'bun --no-env-file'].some(
      (runtime) =>
        command === runtime + ' "' + script + '"' ||
        (/^[\p{L}\p{M}\p{N}._@%+,=:/-]+$/u.test(script) && command === runtime + ' ' + script),
    )
  );
}

function identify(
  hook: Metadata,
  event: Event,
  errors: Set<string | undefined>,
): Candidate | undefined {
  const fields = [
    [hook.eventName, event === 'PreToolUse' ? 'preToolUse' : 'postToolUse'],
    [hook.matcher, manifest.hooks[event][0]?.matcher],
    [hook.handlerType, 'command'],
  ];
  if (fields.some(([actual, expected]) => nonblank(actual) && actual !== expected)) {
    return undefined;
  }
  const path = definitionPath(hook.sourcePath);
  if (
    path === undefined ||
    !path.endsWith('/hooks/hooks.json') ||
    /["$`\\\r\n]/.test(path) ||
    !nonblank(hook.command)
  ) {
    return 'unknown';
  }
  const owner = cacheOwner(path);
  if (
    hook.source !== 'plugin' ||
    hook.pluginId !== pluginId ||
    (owner !== undefined && owner !== pluginId) ||
    errors.has(undefined) ||
    errors.has(path)
  ) {
    return 'unknown';
  }
  if (!matchesCommand(hook.command, path, event)) {
    return undefined;
  }
  return fields.some(([actual]) => !nonblank(actual)) ? 'unknown' : hook;
}

function missingReason(result: Metadata, project: ReturnType<typeof projectHooks>) {
  const plugins = records(result.marketplaces)
    .flatMap((market) => records(market.plugins))
    .filter((plugin) => plugin.id === pluginId);
  const [plugin] = plugins;
  if (plugins.length !== 1 || !plugin) {
    return unavailable;
  }
  if (project.candidates.length > 0 && (plugin.installed !== true || plugin.enabled !== true)) {
    return unavailable;
  }
  if (plugin.installed === false && plugin.enabled === false) {
    if (project.reinError) {
      return unavailable;
    }
    return 'rein@reinは未導入です。codex plugin add rein@reinで導入してください';
  }
  if (plugin.installed !== true) {
    return unavailable;
  }
  if (plugin.enabled === false) {
    return 'rein@reinが無効です。Codexでプラグインを有効にしてください';
  }
  if (project.failed) {
    return unavailable;
  }
  return plugin.enabled === true
    ? 'hook未検出。Codexのfeatures.hooks設定と警告、rein@reinのバージョンとhooks/hooks.jsonを確認してください'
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
    return await assessHooks(repo, result.data, () =>
      request(3, 'plugin/list', { cwds, marketplaceKinds: ['local'] }),
    );
  } finally {
    lines.close();
    await server.stdin.end();
    await server.exited;
  }
}

function report(pre: Candidate[], post: Candidate[], missing: string) {
  const PreToolUse = hookStatus(pre, '前', missing);
  const PostToolUse = hookStatus(post, '後', missing);
  return { ready: PreToolUse.ready && PostToolUse.ready, PreToolUse, PostToolUse };
}

export async function assessHooks(repo: string, data: unknown, plugins: () => Promise<Metadata>) {
  const entries = records(data).filter((item) => item.cwd === repo);
  const [entry] = entries;
  if (entries.length !== 1 || !entry) {
    return report([], [], unavailable);
  }
  const project = projectHooks(entry);
  const { candidates, errors } = project;
  const matches = (event: Event) =>
    candidates.map((hook) => identify(hook, event, errors)).filter((hook) => hook !== undefined);
  const pre = matches('PreToolUse');
  const post = matches('PostToolUse');
  let missing = unavailable;
  if (pre.length === 0 || post.length === 0) {
    try {
      missing = missingReason(await plugins(), project);
    } catch {
      missing = unavailable;
    }
  }
  return report(pre, post, missing);
}

export function codexHooks(repo: string) {
  return query(repo).catch(() => report([], [], unavailable));
}
