import type { Entry } from './reflog.ts';
import { isRecord, nonblank } from './values.ts';

export type Findings = { failures: string[]; notices: string[] };

function denyReason({ failures, notices }: Findings) {
  return [...failures, ...(notices.length ? [notices.join('\n')] : [])].join('\n\n');
}

export interface AfterFindings extends Findings {
  top: string;
  commits: Entry[];
}

function blockReason({ top, commits, failures }: AfterFindings) {
  const shas = [...new Set(commits.map((commit) => commit.sha.slice(0, 7)))].join(',');
  const headline = shas
    ? `rein commit hook: 次のcommitの後の作業ディレクトリで、check:feedbackが失敗しました: ${shas}（${top}）`
    : `rein commit hook: cursorの復旧時にcheck:feedbackが失敗しました（${top}）`;
  return `${headline}\n${failures.join('\n\n')}`;
}

type Location = {
  call: string | undefined;
  command: unknown;
  session: string | undefined;
  cwd: string | undefined;
};

interface FrontInput extends Location {
  host: 'claude' | 'agy';
  layer: 'front';
}
interface ClaudeBackInput extends Location {
  host: 'claude';
  layer: 'back';
}
interface AgyBackInput extends Location {
  host: 'agy';
  layer: 'back';
  result: string | undefined;
}
type BackInput = ClaudeBackInput | AgyBackInput;
export type HookInput = FrontInput | BackInput;

function identifier(value: unknown) {
  return nonblank(value) ? value : undefined;
}

export function readInput(input: Record<string, unknown>): HookInput {
  const cwd = typeof input.cwd === 'string' ? input.cwd : undefined;
  if (isRecord(input.toolCall)) {
    const call = identifier(input.toolCall.id);
    const command = isRecord(input.toolCall.args) ? input.toolCall.args.CommandLine : undefined;
    const session = identifier(input.conversationId);
    if (input.hookEventName === 'PostToolUse') {
      const result = typeof input.result === 'string' ? input.result : undefined;
      return { host: 'agy', layer: 'back', call, command, session, cwd, result };
    }
    return { host: 'agy', layer: 'front', call, command, session, cwd };
  }
  const call = identifier(input.tool_use_id);
  const command = isRecord(input.tool_input) ? input.tool_input.command : undefined;
  const session = identifier(input.session_id);
  const event = input.hook_event_name;
  if (event === 'PostToolUse' || event === 'PostToolUseFailure') {
    return { host: 'claude', layer: 'back', call, command, session, cwd };
  }
  return { host: 'claude', layer: 'front', call, command, session, cwd };
}

function frontOutput(host: HookInput['host'], found: Findings) {
  const failed = found.failures.length > 0;
  if (host === 'agy') {
    return failed ? { decision: 'deny', reason: denyReason(found) } : undefined;
  }
  if (!failed && !found.notices.length) {
    return undefined;
  }
  const notice = found.notices.join('\n');
  const decision = failed
    ? { permissionDecision: 'deny', permissionDecisionReason: denyReason(found) }
    : { additionalContext: notice };
  return {
    systemMessage: found.notices.length ? notice : undefined,
    hookSpecificOutput: { hookEventName: 'PreToolUse', ...decision },
  };
}

function backOutput(hook: BackInput, results: AfterFindings[]) {
  const failures = results.filter((found) => found.failures.length).map(blockReason);
  const notices = results.flatMap((found) => found.notices);
  const notice = notices.length ? notices.join('\n') : undefined;
  const reason = failures.length ? denyReason({ failures, notices }) : undefined;
  if (hook.host === 'claude') {
    if (reason !== undefined) {
      return { decision: 'block', reason, systemMessage: notice };
    }
    return notice === undefined ? undefined : { systemMessage: notice };
  }
  const { result } = hook;
  const message = reason ?? notice;
  if (result === undefined || message === undefined) {
    return { overwriteResult: reason };
  }
  return { overwriteResult: `${result}\n\n${message}` };
}

export function hookOutput(hook: HookInput, found: AfterFindings[]) {
  return hook.layer === 'front'
    ? frontOutput(hook.host, {
        failures: found.flatMap((result) => result.failures),
        notices: found.flatMap((result) => result.notices),
      })
    : backOutput(hook, found);
}
