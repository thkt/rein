import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { generateCommitHook } from '../scripts/build.ts';
import { baseEnv, fixture, git } from './support/runner-affected.ts';
import type { Fixture } from './support/runner-affected.ts';
import { isRecord } from './support/json.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

const hookRoot = join(tmpdir(), `commit-hook-${randomUUID()}`);
const hookScript = join(hookRoot, 'commit-hook.mjs');

beforeAll(async () => {
  mkdirSync(hookRoot);
  writeFileSync(hookScript, await generateCommitHook());
});

afterAll(() => {
  rmSync(hookRoot, { recursive: true, force: true });
});

const noChecks = { code: 0, stdout: '', stderr: '', ran: [] };
const checkOutput = 'CHECK_FEEDBACK_OUTPUT';
const checkScript = `import { appendFileSync } from 'node:fs';
appendFileSync(process.env.FEEDBACK_HOOK_MARK, process.cwd() + '\\n');
console.log('${checkOutput}');
console.error('CHECK_FEEDBACK_STDERR');
process.exit(Number(process.env.FEEDBACK_HOOK_EXIT ?? 0));
`;

function feedbackPackage(directory: string, config: Record<string, unknown> = {}) {
  const prefix = directory === '' ? '' : `${directory}/`;
  return {
    [`${prefix}.rein.json`]: JSON.stringify({
      runner: 'bun',
      testGlobs: ['tests/*.test.ts'],
      ...config,
    }),
    [`${prefix}package.json`]: JSON.stringify({
      packageManager: 'bun@1.4.4',
      scripts: { 'check:feedback': 'node check.mjs' },
    }),
    [`${prefix}check.mjs`]: checkScript,
  };
}

function markFile(f: Fixture) {
  return join(f.signalsOutsideRepo, 'check-feedback-ran');
}

function runHook(
  f: Fixture,
  command: string,
  options: {
    exit?: number;
    cwd?: string;
    path?: string;
    length?: number;
    event?: string;
    session?: string;
    tmp?: string;
  } = {},
) {
  return spawnHook(
    f,
    {
      hook_event_name: options.event ?? 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command },
      cwd: options.cwd ?? f.repo,
      ...(options.session === undefined ? {} : { session_id: options.session }),
    },
    options,
  );
}

function spawnHook(
  f: Fixture,
  input: Record<string, unknown>,
  options: { exit?: number; path?: string; length?: number; tmp?: string },
) {
  rmSync(markFile(f), { force: true });
  const result = spawnSync('node', [hookScript], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    env: {
      ...baseEnv(f),
      FEEDBACK_HOOK_MARK: markFile(f),
      FEEDBACK_HOOK_EXIT: String(options.exit ?? 0),
      FEEDBACK_HOOK_LENGTH: String(options.length ?? 0),
      ...(options.path === undefined ? {} : { PATH: options.path }),
      ...(options.tmp === undefined ? {} : { TMPDIR: options.tmp }),
    },
  });
  const ran = existsSync(markFile(f)) ? readFileSync(markFile(f), 'utf8').trim().split('\n') : [];
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, ran };
}

function onlyLine(stdout: string): unknown {
  const lines = stdout.split('\n').filter((line) => line !== '');
  expect(lines).toHaveLength(1);
  return JSON.parse(String(lines[0]));
}

function denyOutput(stdout: string) {
  const output = onlyLine(stdout);
  expect(isRecord(output) && Object.keys(output)).toEqual(['hookSpecificOutput']);
  const specific = isRecord(output) ? output.hookSpecificOutput : undefined;
  expect(isRecord(specific) && specific.hookEventName).toBe('PreToolUse');
  expect(isRecord(specific) && specific.permissionDecision).toBe('deny');
  return isRecord(specific) ? String(specific.permissionDecisionReason) : '';
}

function outputWithNotice(stdout: string) {
  const output = onlyLine(stdout);
  expect(isRecord(output) && Object.keys(output).toSorted()).toEqual([
    'hookSpecificOutput',
    'systemMessage',
  ]);
  return {
    specific: isRecord(output) ? output.hookSpecificOutput : undefined,
    message: isRecord(output) ? output.systemMessage : undefined,
  };
}

function skipNotice(stdout: string) {
  const { specific, message } = outputWithNotice(stdout);
  expect(specific).toEqual({ hookEventName: 'PreToolUse', additionalContext: message });
  return String(message);
}

function denyWithNotice(stdout: string) {
  const { specific, message } = outputWithNotice(stdout);
  expect(isRecord(specific) && Object.keys(specific).toSorted()).toEqual([
    'hookEventName',
    'permissionDecision',
    'permissionDecisionReason',
  ]);
  expect(isRecord(specific) && specific.hookEventName).toBe('PreToolUse');
  expect(isRecord(specific) && specific.permissionDecision).toBe('deny');
  return {
    reason: isRecord(specific) ? String(specific.permissionDecisionReason) : '',
    message: String(message),
  };
}

const undecidedManager = { scripts: { 'check:feedback': 'node check.mjs' } };

function commandPath(name: string) {
  const found = spawnSync('which', [name], { encoding: 'utf8' }).stdout.trim();
  expect(found).not.toBe('');
  return found;
}

async function change(f: Fixture, path = 'change.txt') {
  await writeFile(join(f.repo, path), 'changed\n');
}

test('git commitで始まるコマンドを含まないコマンドでは、check:feedbackを実行せず、何も出さずに通す', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    await change(f);
    for (const command of [
      'echo git commit',
      "cat <<'EOF'\ngit commit -m x\nEOF",
      'cat <<-EOF\n\tgit commit -m x\n\tEOF',
      'git -C sub commit -m x',
      'git commit-tree HEAD^{tree}',
      'git status',
    ]) {
      const result = runHook(f, command);
      expect(result, command).toEqual(noChecks);
    }
  });
});

test('区切りの後や環境変数の代入の後、heredocの終わりの後のgit commitでは、check:feedbackを実行する', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    await change(f);
    for (const command of [
      'git add -A && git commit -m x',
      'A=1 git commit -m x',
      'git status; git commit -m x',
      'false || git commit -m x',
      "cat <<'EOF' > msg\nbody\nEOF\ngit commit -F msg",
    ]) {
      const result = runHook(f, command);
      expect(result.ran, command).toEqual([f.repo]);
    }
  });
});

test('check:feedbackが失敗すると、終了0で、check:feedbackの出力を理由に持つdenyのJSONを1行だけ出す', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    await change(f);
    const result = runHook(f, 'git commit -m x', { exit: 1 });
    expect(result.code).toBe(0);
    expect(result.ran).toEqual([f.repo]);
    const reason = denyOutput(result.stdout);
    expect(reason).toContain('.: check:feedback');
    expect(reason).toContain(checkOutput);
    expect(reason).toContain('CHECK_FEEDBACK_STDERR');
  });
});

test('check:feedbackが成功すると、何も出さずに終了0で通す', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    await change(f);
    const result = runHook(f, 'git commit -m x');
    expect(result).toEqual({ code: 0, stdout: '', stderr: '', ran: [f.repo] });
  });
});

test('commitHookがfalseなら、check:feedbackを実行せず、trueなら実行する', async () => {
  await fixture(feedbackPackage('', { commitHook: false }), async (f) => {
    await change(f);
    expect(runHook(f, 'git commit -m x', { exit: 1 })).toEqual(noChecks);
    await writeFile(join(f.repo, '.rein.json'), JSON.stringify({ commitHook: true }));
    expect(runHook(f, 'git commit -m x').ran).toEqual([f.repo]);
  });
});

test('commitHookがfalse以外の値なら、check:feedbackを実行する', async () => {
  await fixture(feedbackPackage('', { commitHook: 'false' }), async (f) => {
    await change(f);
    expect(runHook(f, 'git commit -m x').ran).toEqual([f.repo]);
  });
});

test('.rein.jsonが無いrepoでは、check:feedbackを実行しない', async () => {
  const { '.rein.json': _, ...files } = feedbackPackage('');
  await fixture(files, async (f) => {
    await change(f);
    expect(runHook(f, 'git commit -m x', { exit: 1 })).toEqual(noChecks);
    await writeFile(join(f.repo, '.rein.json'), '{}');
    expect(runHook(f, 'git commit -m x').ran).toEqual([f.repo]);
  });
});

test('作業ツリーに変更が無ければ、check:feedbackを実行しない', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    expect(runHook(f, 'git commit --allow-empty -m x', { exit: 1 })).toEqual(noChecks);
    await change(f);
    expect(runHook(f, 'git commit -m x').ran).toEqual([f.repo]);
  });
});

test('2つのpackageのうち変更のあるpackageでだけcheck:feedbackを実行し、成功すればcommitを止めない', async () => {
  await fixture({ ...feedbackPackage('a'), ...feedbackPackage('b') }, async (f) => {
    await change(f, 'b/change.txt');
    const result = runHook(f, 'git commit -m x');
    expect(result).toEqual({ code: 0, stdout: '', stderr: '', ran: [join(f.repo, 'b')] });
  });
});

test('package.jsonにcheck:feedbackのscriptが無いディレクトリの.rein.jsonは対象にしない', async () => {
  await fixture(
    {
      ...feedbackPackage('pkg'),
      'fixtures/sample/.rein.json': JSON.stringify({ runner: 'bun' }),
      'fixtures/sample/package.json': JSON.stringify({ packageManager: 'bun@1.4.4' }),
    },
    async (f) => {
      await change(f, 'fixtures/sample/change.txt');
      await change(f, 'pkg/change.txt');
      const result = runHook(f, 'git commit -m x');
      expect(result).toEqual({ code: 0, stdout: '', stderr: '', ran: [join(f.repo, 'pkg')] });
    },
  );
});

test('名前に日本語を含むディレクトリのpackageでも、check:feedbackを実行する', async () => {
  await fixture(feedbackPackage('パッケージ'), async (f) => {
    await change(f, 'パッケージ/change.txt');
    expect(runHook(f, 'git commit -m x').ran).toEqual([join(f.repo, 'パッケージ')]);
  });
});

test('Gitのルートより下のpackageでは、作業ディレクトリによらず、そのディレクトリでcheck:feedbackを実行する', async () => {
  await fixture(feedbackPackage('packages/app'), async (f) => {
    await change(f, 'packages/app/change.txt');
    const result = runHook(f, 'git commit -m x', { exit: 1, cwd: join(f.repo, 'packages') });
    expect(result.ran).toEqual([join(f.repo, 'packages/app')]);
    expect(denyOutput(result.stdout)).toContain('packages/app: check:feedback');
  });
});

test('package managerを決められないディレクトリでは、check:feedbackを実行せず、理由をsystemMessageとadditionalContextに出して通す', async () => {
  await fixture(
    { ...feedbackPackage(''), 'package.json': JSON.stringify(undecidedManager) },
    async (f) => {
      await change(f);
      const result = runHook(f, 'git commit -m x', { exit: 1 });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.ran).toEqual([]);
      const message = skipNotice(result.stdout);
      expect(message.split('\n')).toHaveLength(1);
      expect(message).toContain('.のcheck:feedbackを実行しません');
      expect(message).toContain('package managerを判定できません');
    },
  );
});

test('package managerの実行ファイルがPATHに無いと、check:feedbackを実行せず、理由を出してcommitを止めない', async () => {
  const bin = mkdtempSync(join(tmpdir(), 'commit-hook-bin-'));
  try {
    for (const name of ['node', 'git']) {
      symlinkSync(commandPath(name), join(bin, name));
    }
    await fixture(
      {
        ...feedbackPackage(''),
        'package.json': JSON.stringify({ ...undecidedManager, packageManager: 'pnpm@9.0.0' }),
      },
      async (f) => {
        await change(f);
        const result = runHook(f, 'git commit -m x', { exit: 1, path: bin });
        expect(result.code).toBe(0);
        expect(result.stderr).toBe('');
        expect(result.ran).toEqual([]);
        const message = skipNotice(result.stdout);
        expect(message).toContain('.のcheck:feedbackを実行しません');
        expect(message).toContain('pnpmを起動できません');
      },
    );
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

test('失敗したpackageと実行しなかったpackageが両方あると、denyの理由と、systemMessageに、実行しなかった理由を出す', async () => {
  await fixture(
    {
      ...feedbackPackage('a'),
      ...feedbackPackage('b'),
      'b/package.json': JSON.stringify(undecidedManager),
    },
    async (f) => {
      await change(f, 'a/change.txt');
      await change(f, 'b/change.txt');
      const result = runHook(f, 'git commit -m x', { exit: 1 });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.ran).toEqual([join(f.repo, 'a')]);
      const { reason, message } = denyWithNotice(result.stdout);
      expect(message).toContain('bのcheck:feedbackを実行しません');
      expect(message).not.toContain('a: check:feedback');
      expect(reason).toContain('a: check:feedbackが失敗しました');
      expect(reason).toContain(checkOutput);
      expect(reason.endsWith(`\n\n${message}`)).toBe(true);
    },
  );
});

function packageRunning(script: string) {
  return {
    ...feedbackPackage(''),
    'package.json': JSON.stringify({
      packageManager: 'bun@1.4.4',
      scripts: { 'check:feedback': script },
    }),
  };
}

for (const [name, script, diagnostic] of [
  [
    'check:feedbackの中のコマンドが見つからず終了127で終わると、commitを止めるdenyのJSONを1行だけ出す',
    'rein-missing-command-for-test',
    '.: check:feedbackが失敗しました',
  ],
  [
    'check:feedbackの出力が64MBを超えると、commitを止め、denyの理由にENOBUFSを含める',
    `node -e "process.stdout.write('x'.repeat(65 * 1024 * 1024))"`,
    'ENOBUFS',
  ],
] as const) {
  test(name, async () => {
    await fixture(packageRunning(script), async (f) => {
      await change(f);
      const result = runHook(f, 'git commit -m x');
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      expect(denyOutput(result.stdout)).toContain(diagnostic);
    });
  });
}

test('名前にグロブの文字を含むディレクトリと、それに一致する名前のディレクトリでは、変更のあるpackageでだけcheck:feedbackを実行する', async () => {
  await fixture({ ...feedbackPackage('app*'), ...feedbackPackage('apps') }, async (f) => {
    await change(f, 'apps/change.txt');
    expect(runHook(f, 'git commit -m x').ran).toEqual([join(f.repo, 'apps')]);
    rmSync(join(f.repo, 'apps/change.txt'));
    await change(f, 'app*/change.txt');
    expect(runHook(f, 'git commit -m x').ran).toEqual([join(f.repo, 'app*')]);
  });
});

test('Gitの外の作業ディレクトリでは、何も出さずに通す', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    await change(f);
    expect(runHook(f, 'git commit -m x').ran).toEqual([f.repo]);
    expect(runHook(f, 'git commit -m x', { cwd: f.signalsOutsideRepo })).toEqual(noChecks);
  });
});

const middleMark = 'MIDDLE_ONLY_MARK';
const longScript = `const length = Number(process.env.FEEDBACK_HOOK_LENGTH ?? 0);
let text = Array.from({ length }, (_, i) => 'abcdefghijklmnopqrstuvwxyz'[i % 26]).join('');
if (length >= 20000) {
  const middle = Math.floor(length / 2);
  text = text.slice(0, middle) + '${middleMark}' + text.slice(middle + ${middleMark.length});
}
process.stdout.write(text);
process.exitCode = 1;
`;

function longPackage(directory: string) {
  const prefix = directory === '' ? '' : `${directory}/`;
  return { ...feedbackPackage(directory), [`${prefix}check.mjs`]: longScript };
}

function directOutput(f: Fixture, length: number, directory = '') {
  const result = spawnSync('bun', ['run', 'check:feedback'], {
    cwd: join(f.repo, directory),
    encoding: 'utf8',
    env: { ...baseEnv(f), FEEDBACK_HOOK_LENGTH: String(length) },
  });
  expect(result.status).toBe(1);
  return [result.stdout, result.stderr].filter((part) => part.length > 0).join('\n');
}

function omissionLine(root: string, omitted: number) {
  return `[check:feedbackの出力のうち、途中の${omitted}文字を省きました。全体は${root}でbun run check:feedbackを実行すると見られます]`;
}

test('check:feedbackの出力が1万文字を超えて失敗すると、denyの理由は先頭2,000文字、省いた文字数とコマンドの行、末尾8,000文字を持つ', async () => {
  await fixture(longPackage(''), async (f) => {
    await change(f);
    const whole = directOutput(f, 30000);
    expect(whole).toContain(middleMark);
    const result = runHook(f, 'git commit -m x', { length: 30000 });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    const reason = denyOutput(result.stdout);
    expect(reason).toBe(
      `.: check:feedbackが失敗しました\n${whole.slice(0, 2000)}\n${omissionLine(f.repo, whole.length - 10000)}\n${whole.slice(-8000)}`,
    );
    expect(reason).not.toContain(middleMark);
    expect(reason).toContain('error: script "check:feedback" exited with code 1');
  });
});

test('check:feedbackの出力がちょうど1万文字なら全体を理由に持ち、10,001文字なら省いた文字数を1と示す', async () => {
  await fixture(longPackage(''), async (f) => {
    await change(f);
    const stderrLength = directOutput(f, 0).length;
    const fitting = 10000 - 1 - stderrLength;
    const whole = directOutput(f, fitting);
    expect(whole).toHaveLength(10000);
    const fullReason = denyOutput(runHook(f, 'git commit -m x', { length: fitting }).stdout);
    expect(fullReason).toBe(`.: check:feedbackが失敗しました\n${whole}`);
    expect(fullReason).not.toContain('省きました');
    const over = directOutput(f, fitting + 1);
    expect(over).toHaveLength(10001);
    const overReason = denyOutput(runHook(f, 'git commit -m x', { length: fitting + 1 }).stdout);
    expect(overReason).toBe(
      `.: check:feedbackが失敗しました\n${over.slice(0, 2000)}\n${omissionLine(f.repo, 1)}\n${over.slice(-8000)}`,
    );
  });
});

test('2つのディレクトリが両方とも長い出力で失敗すると、理由はディレクトリごとに、自分の絶対パスを示す省略の行を1つずつ持つ', async () => {
  await fixture({ ...longPackage('a'), ...longPackage('b') }, async (f) => {
    await change(f, 'a/change.txt');
    await change(f, 'b/change.txt');
    const reason = denyOutput(runHook(f, 'git commit -m x', { length: 30000 }).stdout);
    expect(reason.startsWith('a: check:feedbackが失敗しました\n')).toBe(true);
    const boundary = reason.indexOf('\n\nb: check:feedbackが失敗しました\n');
    expect(boundary).toBeGreaterThan(0);
    const sections = [reason.slice(0, boundary), reason.slice(boundary + 2)];
    for (const [index, directory] of ['a', 'b'].entries()) {
      const section = String(sections[index]);
      const lines = section.split('\n').filter((line) => line.includes('省きました'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(`全体は${join(f.repo, directory)}で`);
    }
  });
});

const unreadCommit = 'git -C . commit -m x';
const firstSession = 'session-a';
const preparationFailure = 'rein commit hook: commitの後の検査を準備できません';

function beforeBash(
  f: Fixture,
  command = unreadCommit,
  options: Parameters<typeof runHook>[2] = {},
) {
  return runHook(f, command, { session: firstSession, ...options });
}

function afterBash(f: Fixture, options: Parameters<typeof runHook>[2] = {}) {
  return runHook(f, unreadCommit, { event: 'PostToolUse', session: firstSession, ...options });
}

let changeCount = 0;

function commitChange(f: Fixture, path = 'change.txt', repo = f.repo) {
  changeCount += 1;
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), `change ${changeCount}\n`);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', `change ${changeCount}`);
  return git(repo, 'rev-parse', 'HEAD');
}

function blockReason(stdout: string) {
  const output = onlyLine(stdout);
  expect(isRecord(output) && Object.keys(output).toSorted()).toEqual(['decision', 'reason']);
  expect(isRecord(output) && output.decision).toBe('block');
  return isRecord(output) ? String(output.reason) : '';
}

function systemMessageOf(stdout: string) {
  const output = onlyLine(stdout);
  return isRecord(output) ? String(output.systemMessage) : '';
}

function failureHeadline(f: Fixture, shas: string[]) {
  const short = shas.map((sha) => sha.slice(0, 7)).join(',');
  return `rein commit hook: 次のcommitの後の作業ディレクトリで、check:feedbackが失敗しました: ${short}（${f.repo}）`;
}

for (const event of ['PostToolUse', 'PostToolUseFailure']) {
  test(`${event}で、前の層が読めない書き方のcommitの後にcheck:feedbackが失敗すると、SHAと出力を理由に持つblockを返し、commitを取り消さない`, async () => {
    await fixture(feedbackPackage(''), async (f) => {
      expect(beforeBash(f)).toEqual(noChecks);
      const sha = commitChange(f);
      const result = afterBash(f, { exit: 1, event });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.ran).toEqual([f.repo]);
      const reason = blockReason(result.stdout);
      expect(reason.split('\n')[0]).toBe(failureHeadline(f, [sha]));
      expect(reason.split('\n')[1]).toBe('.: check:feedbackが失敗しました');
      expect(reason).toContain(checkOutput);
      expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(sha);
    });
  });
}

test('読めない書き方のcommitの後にcheck:feedbackが成功すると、後ろの層は何も出さず、同じcommitを次の呼び出しで検査しない', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    beforeBash(f);
    commitChange(f);
    expect(afterBash(f)).toEqual({ code: 0, stdout: '', stderr: '', ran: [f.repo] });
    expect(afterBash(f)).toEqual(noChecks);
  });
});

test('commitの無い呼び出しの後では、後ろの層はcheck:feedbackを実行しない', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    await change(f);
    beforeBash(f, 'git status');
    expect(afterBash(f)).toEqual(noChecks);
  });
});

test('commitの後にgit reset --hardやgit switchをしても、後ろの層はcommitを見つけて検査する', async () => {
  for (const undo of [
    ['reset', '--hard', 'HEAD~1'],
    ['switch', '-c', 'moved'],
  ]) {
    await fixture(feedbackPackage(''), async (f) => {
      beforeBash(f);
      commitChange(f);
      git(f.repo, ...undo);
      expect(afterBash(f).ran, undo.join(' ')).toEqual([f.repo]);
    });
  }
});

test('git switch、git reset --hard、git stashだけの後では、後ろの層はcheck:feedbackを実行しない', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    beforeBash(f);
    git(f.repo, 'switch', '-c', 'other');
    expect(afterBash(f)).toEqual(noChecks);
    git(f.repo, 'reset', '--hard', 'HEAD');
    expect(afterBash(f)).toEqual(noChecks);
    await writeFile(join(f.repo, 'check.mjs'), 'stashed\n');
    git(f.repo, 'stash');
    expect(afterBash(f)).toEqual(noChecks);
  });
});

test('Bashの呼び出しの外で足されたcommitは、次の呼び出しの後ろの層が検査する', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    beforeBash(f);
    expect(afterBash(f)).toEqual(noChecks);
    commitChange(f);
    expect(beforeBash(f)).toEqual(noChecks);
    expect(afterBash(f).ran).toEqual([f.repo]);
  });
});

test('前の層がcheck:feedbackを通した内容のままのcommitでは、後ろの層はcheck:feedbackを実行しない', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    await change(f);
    expect(beforeBash(f, 'git commit -m x').ran).toEqual([f.repo]);
    git(f.repo, 'add', '-A');
    git(f.repo, 'commit', '-m', 'x');
    expect(afterBash(f)).toEqual(noChecks);
  });
});

test('前の層のcheck:feedbackが失敗した内容のままのcommitでは、後ろの層がcheck:feedbackを実行してblockを返す', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    await change(f);
    const before = beforeBash(f, 'git commit -m x', { exit: 1 });
    expect(before.ran).toEqual([f.repo]);
    expect(denyOutput(before.stdout)).toContain(checkOutput);
    git(f.repo, 'add', '-A');
    git(f.repo, 'commit', '-m', 'x');
    const after = afterBash(f, { exit: 1 });
    expect(after.ran).toEqual([f.repo]);
    expect(blockReason(after.stdout)).toContain(checkOutput);
  });
});

test('前の層の検査の後に内容を変えてcommitすると、後ろの層がcheck:feedbackを実行する', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    await change(f);
    git(f.repo, 'add', '-A');
    git(f.repo, 'commit', '-m', 'tracked');
    await writeFile(join(f.repo, 'change.txt'), 'first\n');
    expect(beforeBash(f, 'git commit -am x').ran).toEqual([f.repo]);
    await writeFile(join(f.repo, 'change.txt'), 'second\n');
    git(f.repo, 'commit', '-am', 'x');
    expect(afterBash(f).ran).toEqual([f.repo]);
  });
});

test('git statusが空で前の層が検査しなかったamendのcommitは、後ろの層がcheck:feedbackを実行する', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    expect(beforeBash(f, 'git commit --amend -m y')).toEqual(noChecks);
    git(f.repo, 'commit', '--amend', '-m', 'y');
    expect(afterBash(f).ran).toEqual([f.repo]);
  });
});

test('同じrepoの別のworktreeで作ったcommitは、後ろの層が検査しない', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    beforeBash(f);
    const other = join(dirname(f.repo), 'other');
    git(f.repo, 'worktree', 'add', '-b', 'other', other);
    commitChange(f, 'change.txt', other);
    expect(afterBash(f)).toEqual(noChecks);
  });
});

test('衝突なしのcherry-pick、revert、merge、rebaseが作ったcommitは、後ろの層が検査しない', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    git(f.repo, 'switch', '-c', 'side');
    commitChange(f, 'side-1.txt');
    commitChange(f, 'side-2.txt');
    git(f.repo, 'switch', '-c', 'topic', 'main');
    commitChange(f, 'topic.txt');
    git(f.repo, 'switch', 'main');
    commitChange(f, 'main.txt');
    beforeBash(f);
    for (const operation of [
      ['cherry-pick', 'side~1'],
      ['revert', '--no-edit', 'HEAD'],
      ['merge', '--no-edit', 'side'],
      ['switch', 'topic'],
      ['rebase', 'main'],
    ]) {
      git(f.repo, ...operation);
      expect(afterBash(f), operation.join(' ')).toEqual(noChecks);
    }
  });
});

test('mergeの衝突を解いた後のgit commitは、後ろの層が検査する', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    git(f.repo, 'switch', '-c', 'side');
    commitChange(f, 'conflict.txt');
    git(f.repo, 'switch', 'main');
    commitChange(f, 'conflict.txt');
    beforeBash(f);
    const merged = spawnSync(
      'git',
      ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'merge', 'side'],
      { cwd: f.repo, encoding: 'utf8' },
    );
    expect(merged.status, merged.stderr).toBe(1);
    git(f.repo, 'rev-parse', '--verify', 'MERGE_HEAD');
    await writeFile(join(f.repo, 'conflict.txt'), 'resolved\n');
    git(f.repo, 'add', 'conflict.txt');
    git(f.repo, 'commit', '--no-edit');
    expect(git(f.repo, 'status', '--porcelain')).toBe('');
    expect(afterBash(f).ran).toEqual([f.repo]);
  });
});

test('commitHookがfalseのrepoでは、読めない書き方のcommitの後も、後ろの層はcheck:feedbackを実行しない', async () => {
  await fixture(feedbackPackage('', { commitHook: false }), async (f) => {
    beforeBash(f);
    commitChange(f);
    expect(afterBash(f, { exit: 1 })).toEqual(noChecks);
  });
});

test('2つのpackageのうち、commitが変えたファイルを含むディレクトリだけで、後ろの層がcheck:feedbackを実行する', async () => {
  await fixture({ ...feedbackPackage('a'), ...feedbackPackage('b') }, async (f) => {
    beforeBash(f);
    commitChange(f, 'a/change.txt');
    expect(afterBash(f).ran).toEqual([join(f.repo, 'a')]);
    commitChange(f, 'a/change.txt');
    commitChange(f, 'b/change.txt');
    expect(afterBash(f).ran).toEqual([join(f.repo, 'a'), join(f.repo, 'b')]);
  });
});

test('commitが変えていないディレクトリでも、commitしていない変更が残っていれば、後ろの層がcheck:feedbackを実行する', async () => {
  await fixture({ ...feedbackPackage('a'), ...feedbackPackage('b') }, async (f) => {
    beforeBash(f);
    commitChange(f, 'a/change.txt');
    await change(f, 'b/change.txt');
    expect(afterBash(f).ran).toEqual([join(f.repo, 'a'), join(f.repo, 'b')]);
  });
});

test('commitの無いrepoで前の層を動かした後の最初のcommitを、後ろの層が検査する', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    const fresh = join(f.signalsOutsideRepo, 'fresh');
    for (const [name, body] of Object.entries(feedbackPackage(''))) {
      mkdirSync(fresh, { recursive: true });
      writeFileSync(join(fresh, name), body);
    }
    git(fresh, 'init', '-b', 'main');
    expect(beforeBash(f, unreadCommit, { cwd: fresh })).toEqual(noChecks);
    git(fresh, 'add', '-A');
    git(fresh, 'commit', '-m', 'first');
    expect(afterBash(f, { cwd: fresh }).ran).toEqual([fresh]);
  });
});

test('別のsessionのcursorは、そのsessionの前の層が動く前のcommitを、後ろの層に読ませる', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    beforeBash(f, unreadCommit, { session: 'session-a' });
    commitChange(f);
    beforeBash(f, unreadCommit, { session: 'session-b' });
    expect(afterBash(f, { session: 'session-b' })).toEqual(noChecks);
    expect(afterBash(f, { session: 'session-a' }).ran).toEqual([f.repo]);
  });
});

test('git reflog deleteで最も古い項目を消した後のcommitを、後ろの層が検査する', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    git(f.repo, 'switch', '-c', 'b1');
    git(f.repo, 'switch', 'main');
    beforeBash(f);
    const count = git(f.repo, 'reflog', 'show', '--format=%H', 'HEAD').split('\n').length;
    git(f.repo, 'reflog', 'delete', `HEAD@{${count - 1}}`);
    commitChange(f);
    expect(afterBash(f).ran).toEqual([f.repo]);
  });
});

test('commitの後に足された項目の出力が1MiBを超えても、後ろの層はそのcommitを検査する', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    beforeBash(f);
    const head = commitChange(f);
    const line = `${head} ${head} test <test@example.com> 1700000000 +0000\tcheckout: moving from main to ${'x'.repeat(100)}\n`;
    const log = join(f.repo, '.git', 'logs', 'HEAD');
    writeFileSync(log, readFileSync(log, 'utf8') + line.repeat(9000));
    expect(statSync(log).size).toBeGreaterThan(1024 * 1024);
    expect(afterBash(f).ran).toEqual([f.repo]);
  });
});

test('変えたパスの一覧が1MiBを超えるcommitでも、git statusが空のとき、後ろの層はそのディレクトリを検査する', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    beforeBash(f);
    const directory = join(f.repo, 'many');
    mkdirSync(directory);
    for (let index = 0; index < 6000; index += 1) {
      writeFileSync(join(directory, `${'x'.repeat(200)}${index}`), `${index}\n`);
    }
    git(f.repo, 'add', '-A');
    git(f.repo, 'commit', '--quiet', '-m', 'many');
    expect(git(f.repo, 'status', '--porcelain')).toBe('');
    expect(afterBash(f).ran).toEqual([f.repo]);
  });
});

function gitAtFixedTime(repo: string, ...args: string[]) {
  const result = spawnSync(
    'git',
    ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args],
    {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, GIT_COMMITTER_DATE: '1700000000 +0000' },
    },
  );
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

test('控えた項目と同じ項目が後に足されても、その間のcommitを後ろの層が検査する', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    git(f.repo, 'branch', 'side');
    gitAtFixedTime(f.repo, 'switch', 'side');
    beforeBash(f);
    gitAtFixedTime(f.repo, 'switch', 'main');
    await change(f);
    gitAtFixedTime(f.repo, 'add', '-A');
    gitAtFixedTime(f.repo, 'commit', '-m', 'x');
    gitAtFixedTime(f.repo, 'switch', 'side');
    const entries = gitAtFixedTime(
      f.repo,
      'reflog',
      'show',
      '--date=raw',
      '--format=%H %gd %gs',
      'HEAD',
    )
      .split('\n')
      .filter((line) => line.endsWith('checkout: moving from main to side'));
    expect(entries).toHaveLength(2);
    expect(entries[0]).toBe(entries[1]);
    expect(afterBash(f).ran).toEqual([f.repo]);
  });
});

test('git reflog expireで項目をすべて消した後のcommitを、後ろの層が検査する', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    beforeBash(f);
    git(f.repo, 'reflog', 'expire', '--expire=now', '--all');
    commitChange(f);
    expect(afterBash(f).ran).toEqual([f.repo]);
  });
});

test('cursorが無いとき、後ろの層はcursorを作るだけで検査せず、次のcommitから検査する', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    commitChange(f);
    expect(afterBash(f)).toEqual(noChecks);
    commitChange(f);
    expect(afterBash(f).ran).toEqual([f.repo]);
  });
});

test('core.logAllRefUpdatesがfalseのrepoでは、前の層がsessionとworktreeの組ごとに1回通知する', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    git(f.repo, 'config', 'core.logAllRefUpdates', 'false');
    const first = beforeBash(f);
    expect(first.code).toBe(0);
    expect(systemMessageOf(first.stdout)).toContain(
      'rein commit hook: core.logAllRefUpdatesがfalseのため、commitの後の検査はこのrepoのcommitを見つけられないことがあります',
    );
    expect(beforeBash(f)).toEqual(noChecks);
  });
});

test('入力にsession_idが無いとき、後ろの層は検査せず、前の層はgit commitで始まるコマンドを検査する', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    runHook(f, unreadCommit);
    commitChange(f);
    expect(runHook(f, unreadCommit, { event: 'PostToolUse' })).toEqual(noChecks);
    await change(f, 'other.txt');
    expect(runHook(f, 'git commit -m x').ran).toEqual([f.repo]);
  });
});

test('.rein.jsonが無いrepoでは、前の層と後ろの層はTMPDIRの下にファイルを作らない', async () => {
  const { '.rein.json': _, ...files } = feedbackPackage('');
  await fixture(files, async (f) => {
    expect(beforeBash(f)).toEqual(noChecks);
    commitChange(f);
    expect(afterBash(f)).toEqual(noChecks);
    expect(readdirSync(f.runnerTmpdirOutsideRepo)).toEqual([]);
  });
});

test('前の層の指紋は、ignoreされていない未追跡のファイルをGitのobjectに書き込まない', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    await writeFile(join(f.repo, 'untracked.txt'), 'untracked only in the working tree\n');
    await change(f);
    expect(beforeBash(f, 'git commit -m x').ran).toEqual([f.repo]);
    git(f.repo, 'add', 'change.txt');
    git(f.repo, 'commit', '-m', 'x');
    expect(afterBash(f)).toEqual(noChecks);
    const id = git(f.repo, 'hash-object', 'untracked.txt');
    const found = spawnSync('git', ['cat-file', '-e', id], { cwd: f.repo });
    expect(found.status).not.toBe(0);
  });
});

test('ディレクトリを指すsymlinkを追跡するrepoでも、前の層と後ろの層は0で終わり、同じ内容を2回検査しない', async () => {
  await fixture({ ...feedbackPackage(''), 'target/file.txt': 'inside\n' }, async (f) => {
    symlinkSync('target', join(f.repo, 'link'));
    git(f.repo, 'add', 'link');
    git(f.repo, 'commit', '-m', 'link');
    await change(f);
    const before = beforeBash(f, 'git commit -m x');
    expect(before).toEqual({ code: 0, stdout: '', stderr: '', ran: [f.repo] });
    git(f.repo, 'add', '-A');
    git(f.repo, 'commit', '-m', 'x');
    expect(afterBash(f)).toEqual(noChecks);
  });
});

function unusableTmp(f: Fixture) {
  const blocker = join(f.signalsOutsideRepo, 'blocker');
  writeFileSync(blocker, 'not a directory\n');
  return join(blocker, 'tmp');
}

test('cursorを置けないとき、前の層と後ろの層は0で終わり、準備できないことを通知し、検査しない', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    const tmp = unusableTmp(f);
    const before = beforeBash(f, unreadCommit, { tmp });
    expect(before.code).toBe(0);
    expect(before.ran).toEqual([]);
    expect(systemMessageOf(before.stdout)).toContain(preparationFailure);
    commitChange(f);
    const after = afterBash(f, { tmp });
    expect(after.code).toBe(0);
    expect(after.ran).toEqual([]);
    expect(systemMessageOf(after.stdout)).toContain(preparationFailure);
  });
});

test('cursorを置けなくても、前の層はgit commitで始まるコマンドを検査し、失敗ならBashを止める', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    const tmp = unusableTmp(f);
    await change(f);
    const result = beforeBash(f, 'git commit -m x', { tmp, exit: 1 });
    expect(result.code).toBe(0);
    expect(result.ran).toEqual([f.repo]);
    const { reason, message } = denyWithNotice(result.stdout);
    expect(reason).toContain(checkOutput);
    expect(message).toContain(preparationFailure);
  });
});

const conversation = 'conversation-a';
const agyResult = 'Command exited with code 0.\nOutput:\n';

function agyInput(
  f: Fixture,
  command: unknown,
  options: { event?: string | null; conversation?: string | null; result?: unknown } = {},
) {
  const event = options.event === undefined ? 'PreToolUse' : options.event;
  const id = options.conversation === undefined ? conversation : options.conversation;
  return {
    toolCall: { name: 'run_command', args: { CommandLine: command }, id: 'call-1' },
    cwd: f.repo,
    ...(event === null ? {} : { hookEventName: event }),
    rootConversationId: `root-${randomUUID()}`,
    ...(id === null ? {} : { conversationId: id }),
    ...(options.result === undefined || options.result === null ? {} : { result: options.result }),
  };
}

function runAgy(
  f: Fixture,
  command: unknown,
  options: Parameters<typeof agyInput>[2] & { exit?: number; tmp?: string } = {},
) {
  return spawnHook(f, agyInput(f, command, options), options);
}

function agyAfter(
  f: Fixture,
  options: Parameters<typeof agyInput>[2] & { exit?: number; tmp?: string } = {},
) {
  return runAgy(f, unreadCommit, { event: 'PostToolUse', result: agyResult, ...options });
}

function agyDenyReason(stdout: string) {
  const output = onlyLine(stdout);
  expect(isRecord(output) && Object.keys(output).toSorted()).toEqual(['decision', 'reason']);
  expect(isRecord(output) && output.decision).toBe('deny');
  return isRecord(output) ? String(output.reason) : '';
}

function overwriteResultOf(stdout: string) {
  const output = onlyLine(stdout);
  expect(isRecord(output) && Object.keys(output)).toEqual(['overwriteResult']);
  return isRecord(output) ? String(output.overwriteResult) : '';
}

test('agyの前の層は、git commitで始まるコマンドのcheck:feedbackが失敗すると、decisionとreasonだけを持つdenyを1行出す', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    await change(f);
    const result = runAgy(f, 'git commit -m x', { exit: 1 });
    expect(result.code).toBe(0);
    expect(result.ran).toEqual([f.repo]);
    const reason = agyDenyReason(result.stdout);
    expect(reason).toContain('.: check:feedbackが失敗しました');
    expect(reason).toContain(checkOutput);
  });
});

test('agyの前の層は、check:feedbackが成功すると標準出力に1 byteも書かない', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    await change(f);
    expect(runAgy(f, 'git commit -m x')).toEqual({
      code: 0,
      stdout: '',
      stderr: '',
      ran: [f.repo],
    });
  });
});

test('agyの前の層は、commitでないコマンドとCommandLineが文字列でない入力では、check:feedbackを実行せず標準出力に1 byteも書かない', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    await change(f);
    for (const command of ['git status', ['git', 'commit', '-m', 'x'], undefined]) {
      expect(runAgy(f, command, { exit: 1 }), String(command)).toEqual(noChecks);
    }
  });
});

test('agyの前の層は、check:feedbackを実行しない理由の通知とcore.logAllRefUpdatesの通知を、標準出力に書かない', async () => {
  await fixture(
    { ...feedbackPackage(''), 'package.json': JSON.stringify(undecidedManager) },
    async (f) => {
      git(f.repo, 'config', 'core.logAllRefUpdates', 'false');
      await change(f);
      expect(runAgy(f, 'git commit -m x', { exit: 1 })).toEqual(noChecks);
    },
  );
});

test('agyの前の層は、toolCallとtool_inputの両方を持つ入力をagyの形として読み、CommandLineのgit commitを検査する', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    await change(f);
    const input = {
      ...agyInput(f, 'git commit -m x'),
      tool_input: { command: 'git status' },
      hook_event_name: 'PostToolUse',
      session_id: 'session-a',
    };
    const result = spawnHook(f, input, { exit: 1 });
    expect(result.ran).toEqual([f.repo]);
    expect(agyDenyReason(result.stdout)).toContain(checkOutput);
  });
});

test('agyの入力にhookEventNameが無いとき、前の層として動き、失敗したgit commitを拒む', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    await change(f);
    const result = runAgy(f, 'git commit -m x', { exit: 1, event: null });
    expect(result.ran).toEqual([f.repo]);
    expect(agyDenyReason(result.stdout)).toContain(checkOutput);
  });
});

test('agyの後ろの層は、読めない書き方のcommitの後にcheck:feedbackが失敗すると、元の結果、空行、SHAと失敗の文をoverwriteResultに書く', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    expect(runAgy(f, unreadCommit)).toEqual(noChecks);
    const sha = commitChange(f);
    const result = agyAfter(f, { exit: 1 });
    expect(result.code).toBe(0);
    expect(result.ran).toEqual([f.repo]);
    const text = overwriteResultOf(result.stdout);
    expect(text.startsWith(`${agyResult}\n\n${failureHeadline(f, [sha])}\n`)).toBe(true);
    expect(text).toContain(checkOutput);
    expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(sha);
  });
});

test('agyの後ろの層は、入力にresultが無いとき、失敗の文だけをoverwriteResultに書く', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    runAgy(f, unreadCommit);
    const sha = commitChange(f);
    const result = agyAfter(f, { exit: 1, result: null });
    expect(overwriteResultOf(result.stdout).startsWith(failureHeadline(f, [sha]))).toBe(true);
  });
});

test('agyの後ろの層は、新しいcommitが無いと{}を書く', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    runAgy(f, unreadCommit);
    expect(agyAfter(f, { exit: 1 })).toEqual({ ...noChecks, stdout: '{}\n' });
  });
});

test('agyの後ろの層は、失敗が無く通知があるとき、resultがあれば元の結果、空行、通知をoverwriteResultに書き、resultが無ければ{}を書く', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    const tmp = unusableTmp(f);
    commitChange(f);
    const kept = overwriteResultOf(agyAfter(f, { tmp }).stdout);
    expect(kept.startsWith(`${agyResult}\n\n${preparationFailure}`)).toBe(true);
    expect(agyAfter(f, { tmp, result: null })).toEqual({ ...noChecks, stdout: '{}\n' });
  });
});

test('agyで同じconversationIdの前の層がcheck:feedbackを通した内容のままのcommitでは、後ろの層はcheck:feedbackを実行せず{}を書く', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    await change(f);
    expect(runAgy(f, 'git commit -m x').ran).toEqual([f.repo]);
    git(f.repo, 'add', '-A');
    git(f.repo, 'commit', '-m', 'x');
    expect(agyAfter(f, { exit: 1 })).toEqual({ ...noChecks, stdout: '{}\n' });
  });
});

test('agyの入力にconversationIdが無いとき、前の層はgit commitで始まるコマンドを検査し、後ろの層は{}を書いてcursorを作らない', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    await change(f);
    const before = runAgy(f, 'git commit -m x', { exit: 1, conversation: null });
    expect(agyDenyReason(before.stdout)).toContain(checkOutput);
    git(f.repo, 'add', '-A');
    git(f.repo, 'commit', '-m', 'x');
    const after = agyAfter(f, { exit: 1, conversation: null });
    expect(after).toEqual({ ...noChecks, stdout: '{}\n' });
    expect(readdirSync(f.runnerTmpdirOutsideRepo)).toEqual([]);
  });
});
