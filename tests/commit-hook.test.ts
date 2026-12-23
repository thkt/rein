import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { commitTarget } from '../src/commit-target.ts';
import manifest from '../hooks/hooks.json';

import { baseEnv, fixture, git, reusableFixture } from './support/runner-affected.ts';
import type { Fixture } from './support/runner-affected.ts';
import { isRecord, isStringArray } from './support/json.ts';
import { useDefaultTimeout } from './support/default-timeout.ts';

useDefaultTimeout();

const noChecks = { code: 0, stdout: '', stderr: '', ran: [] };
const checkOutput = 'CHECK_FEEDBACK_OUTPUT';
const recordCheck = `import { appendFileSync } from 'node:fs';
appendFileSync(process.env.FEEDBACK_HOOK_MARK, process.cwd() + '\\n');
`;
const checkScript = `${recordCheck}console.log('${checkOutput}');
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
      scripts: { 'check:feedback': 'bun check.mjs' },
    }),
    [`${prefix}check.mjs`]: checkScript,
  };
}

const rootFixture = reusableFixture(fixture, feedbackPackage(''));
const pairFixture = reusableFixture(fixture, { ...feedbackPackage('a'), ...feedbackPackage('b') });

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
    call?: string | null;
    scope?: NodeJS.ProcessEnv;
    trace?: string;
    tmp?: string;
  } = {},
) {
  return spawnHook(
    f,
    {
      hook_event_name: options.event ?? 'PreToolUse',
      tool_name: 'Bash',
      tool_use_id: options.call === undefined ? 'call-1' : (options.call ?? undefined),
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
  options: {
    exit?: number;
    path?: string;
    length?: number;
    tmp?: string;
    trace?: string;
    scope?: NodeJS.ProcessEnv;
  },
) {
  rmSync(markFile(f), { force: true });
  const event = input.hook_event_name ?? input.hookEventName;
  const entries =
    event === 'PostToolUse' || event === 'PostToolUseFailure'
      ? manifest.hooks[event]
      : manifest.hooks.PreToolUse;
  const command = entries[0]?.hooks[0]?.command;
  if (command === undefined) {
    throw new Error('hook command');
  }
  const result = spawnSync('/bin/sh', ['-c', command], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    env: {
      ...baseEnv(f),
      ...options.scope,
      GIT_TRACE2_EVENT: options.trace,
      CLAUDE_PLUGIN_ROOT: join(import.meta.dir, '..'),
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

test('作業ツリー名の末尾が空白でもcommit前に検査の失敗を返す', async () => {
  await rootFixture(async (f) => {
    const repo = f.repo + ' ';
    git(f.repo, 'worktree', 'add', '--detach', repo);
    await writeFile(join(repo, 'changed'), 'change');
    const result = runHook(f, 'git commit', { cwd: repo, exit: 1 });
    expect(result.code, result.stderr).toBe(0);
    expect(denyOutput(result.stdout)).toContain(checkOutput);
  });
});

const undecidedManager = { scripts: { 'check:feedback': 'node check.mjs' } };

async function change(f: Fixture, path = 'change.txt') {
  await writeFile(join(f.repo, path), 'changed\n');
}

test('ファイルとディレクトリの入れ替えをすべてステージした場合は検査を実行する', async () => {
  await fixture({ ...feedbackPackage(''), 'a/b': 'old', c: 'old' }, async (f) => {
    git(f.repo, 'rm', '-r', 'a', 'c');
    await writeFile(join(f.repo, 'a'), 'new');
    mkdirSync(join(f.repo, 'c'));
    await writeFile(join(f.repo, 'c/d'), 'new');
    git(f.repo, 'add', '-A');
    expect(runHook(f, 'git commit -m x')).toEqual({ ...noChecks, ran: [f.repo] });
  });
});

test('ステージした変更を作業ツリーだけで戻すとcommitを拒否し、両方の内容を保つ', async () => {
  const path = 'a b.txt';
  await fixture({ ...feedbackPackage(''), [path]: 'ok' }, async (f) => {
    await writeFile(join(f.repo, path), 'broken');
    git(f.repo, 'add', path);
    await writeFile(join(f.repo, path), 'ok');
    expect(denyOutput(runHook(f, 'git commit -m x').stdout)).toContain(path);
    expect(git(f.repo, 'show', ':' + path)).toBe('broken');
    expect(readFileSync(join(f.repo, path), 'utf8')).toBe('ok');
    git(f.repo, 'add', path);
    await change(f, '別の変更');
    expect(runHook(f, 'git commit -m x').stdout).toBe('');
  });
});

test('削除をステージ後に同名のファイルを作り直した場合もcommitを拒否する', async () => {
  await fixture({ ...feedbackPackage(''), 'a.txt': 'ok' }, async (f) => {
    git(f.repo, 'rm', '--cached', 'a.txt');
    expect(denyOutput(runHook(f, 'git commit -m x').stdout)).toContain('a.txt');
  });
});

test('削除をステージ後にリンク切れの同名ファイルを作った場合もcommitを拒否する', async () => {
  await fixture({ ...feedbackPackage(''), 'a.txt': 'ok' }, async (f) => {
    git(f.repo, 'rm', 'a.txt');
    symlinkSync('missing', join(f.repo, 'a.txt'));
    expect(denyOutput(runHook(f, 'git commit -m x').stdout)).toContain('a.txt');
  });
});

test('git commitの引用・別コマンドと、区切りや代入後の直接実行を区別する', () => {
  const cwd = import.meta.dir;
  for (const command of [
    'echo command git -C ../app commit',
    'echo /usr/bin/git -C ../app commit',
    'command -v git commit',
    '/usr/bin/notgit commit',
    "cat <<'EOF'\ngit commit -m x\nEOF",
    'cat <<-EOF\n\tgit commit -m x\n\tEOF',
    'echo "cd ../app && git commit -m x"',
    'git commit-tree HEAD^{tree}',
    'git status',
  ]) {
    expect(commitTarget(cwd, command), command).toMatchObject({ directory: cwd, direct: false });
  }
  for (const command of [
    'A=1 git commit -m x',
    'git status; git commit -m x',
    'false || git commit -m x',
    "cat <<'EOF' > msg\nbody\nEOF\ngit commit -F msg",
  ]) {
    expect(commitTarget(cwd, command), command).toMatchObject({ directory: cwd, direct: true });
  }
});

test('hookは引用したgit commitでは何もせず、区切り後のgit commitでfeedbackを実行する', async () => {
  await rootFixture(async (f) => {
    await change(f);
    expect(runHook(f, 'echo git commit')).toEqual(noChecks);
    expect(runHook(f, 'git add -A && git commit -m x').ran).toEqual([f.repo]);
  });
});

test('check:feedbackが失敗すると、終了0で、check:feedbackの出力を理由に持つdenyのJSONを1行だけ出す', async () => {
  await rootFixture(async (f) => {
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

test('変更がある場合だけ検査し、commitHookを明示的にfalseにしたときだけ無効にする', async () => {
  await rootFixture(async (f) => {
    expect(runHook(f, 'git commit --allow-empty -m x', { exit: 1 })).toEqual(noChecks);
    await change(f);
    expect(runHook(f, 'git commit -m x')).toEqual({
      code: 0,
      stdout: '',
      stderr: '',
      ran: [f.repo],
    });
    for (const commitHook of [false, true, 'false']) {
      await writeFile(join(f.repo, '.rein.json'), JSON.stringify({ commitHook }));
      expect(runHook(f, 'git commit -m x'), JSON.stringify(commitHook)).toEqual(
        commitHook === false ? noChecks : { code: 0, stdout: '', stderr: '', ran: [f.repo] },
      );
    }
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

test('日本語を含む2つのpackageのうち変更のあるpackageだけを検査し、成功すればcommitを止めない', async () => {
  await fixture({ ...feedbackPackage('a'), ...feedbackPackage('パッケージ') }, async (f) => {
    await change(f, 'パッケージ/change.txt');
    expect(runHook(f, 'git commit -m x')).toEqual({
      code: 0,
      stdout: '',
      stderr: '',
      ran: [join(f.repo, 'パッケージ')],
    });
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
    symlinkSync(process.execPath, join(bin, 'bun'));
    symlinkSync(execFileSync('which', ['git'], { encoding: 'utf8' }).trim(), join(bin, 'git'));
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
  await rootFixture(async (f) => {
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

test('denyの理由は1万文字まで全文、それを超えると先頭2000文字と末尾8000文字の間に省略数とコマンドを示す', async () => {
  await fixture(longPackage(''), async (f) => {
    await change(f);
    const fitting = 10000 - 1 - directOutput(f, 0).length;
    for (const length of [fitting, fitting + 1, 30000]) {
      const whole = directOutput(f, length);
      expect(whole).toHaveLength(10000 + length - fitting);
      const result = runHook(f, 'git commit -m x', { length });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      const reason = denyOutput(result.stdout);
      const body =
        length === fitting
          ? whole
          : `${whole.slice(0, 2000)}\n${omissionLine(f.repo, length - fitting)}\n${whole.slice(-8000)}`;
      expect(reason).toBe(`.: check:feedbackが失敗しました\n${body}`);
      if (length === 30000) {
        expect(whole).toContain(middleMark);
      }
      expect(reason).not.toContain(middleMark);
      expect(reason).toContain('error: script "check:feedback" exited with code 1');
    }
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

const unreadCommit = 'bash -c "git commit -m x"';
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
  return runHook(f, directCommit, { event: 'PostToolUse', session: firstSession, ...options });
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

test('PostToolUseとPostToolUseFailureは直前のcommitだけを検査し、失敗時にSHAと出力でblockしてcommitを残す', async () => {
  await rootFixture(async (f) => {
    for (const event of ['PostToolUse', 'PostToolUseFailure']) {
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
    }
  });
});

test('読めない書き方のcommitの後にcheck:feedbackが成功すると、後ろの層は何も出さず、同じcommitを次の呼び出しで検査しない', async () => {
  await rootFixture(async (f) => {
    beforeBash(f);
    commitChange(f);
    expect(afterBash(f)).toEqual({ code: 0, stdout: '', stderr: '', ran: [f.repo] });
    expect(afterBash(f)).toEqual(noChecks);
  });
});

test('commitの無い呼び出しの後では、後ろの層はcheck:feedbackを実行しない', async () => {
  await rootFixture(async (f) => {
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
    await rootFixture(async (f) => {
      beforeBash(f);
      commitChange(f);
      git(f.repo, ...undo);
      expect(afterBash(f).ran, undo.join(' ')).toEqual([f.repo]);
    });
  }
});

test('git switch、git reset --hard、git stashだけの後では、後ろの層はcheck:feedbackを実行しない', async () => {
  await rootFixture(async (f) => {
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

function gitCalls(trace: string) {
  return readFileSync(trace, 'utf8')
    .trim()
    .split('\n')
    .flatMap((line) => {
      const event: unknown = JSON.parse(line);
      return isRecord(event) && event.event === 'start' && isStringArray(event.argv)
        ? [event.argv.slice(1)]
        : [];
    });
}

test('cursor作成後は履歴に追加がないBashの前後で対象を検索しない', async () => {
  await rootFixture(async (f) => {
    const trace = join(f.signalsOutsideRepo, 'git-events');
    expect(beforeBash(f, 'true')).toEqual(noChecks);
    expect(beforeBash(f, 'true', { trace })).toEqual(noChecks);
    expect(runHook(f, 'true', { session: firstSession, event: 'PostToolUse', trace })).toEqual(
      noChecks,
    );
    const calls = gitCalls(trace).map(([name]) => name);
    expect(calls).toEqual(['rev-parse', 'rev-parse', 'reflog']);
  });
});

test('orphanブランチの初回commitで走査済みの履歴を報告しない', async () => {
  await rootFixture(async (f) => {
    commitChange(f);
    commitChange(f);
    beforeBash(f);
    git(f.repo, 'checkout', '--orphan', 'fresh');
    expect(afterBash(f)).toEqual(noChecks);
    beforeBash(f);
    const sha = commitChange(f);
    expect(blockReason(afterBash(f, { exit: 1 }).stdout)).toContain(failureHeadline(f, [sha]));
  });
});

test('無効中にreflogの比較元が消えても手動検査を案内しない', async () => {
  await rootFixture(async (f) => {
    beforeBash(f);
    writeFileSync(join(f.repo, '.rein.json'), JSON.stringify({ commitHook: false }));
    git(f.repo, 'reflog', 'expire', '--expire=now', '--all');
    commitChange(f);
    commitChange(f);
    expect(afterBash(f)).toEqual(noChecks);
  });
});

for (const state of ['削除', '無効化']) {
  test(`設定を一時的に${state}している間はcursorを進めない`, async () => {
    await rootFixture(async (f) => {
      beforeBash(f);
      commitChange(f);
      const path = join(f.repo, '.rein.json');
      const config = readFileSync(path);
      if (state === '削除') {
        rmSync(path);
      } else {
        writeFileSync(path, JSON.stringify({ commitHook: false }));
      }
      expect(afterBash(f)).toEqual(noChecks);
      writeFileSync(path, config);
      expect(afterBash(f).ran).toEqual([f.repo]);
    });
  });
}

test('Bashの呼び出しの外で足されたcommitは、次の呼び出しの後ろの層が検査する', async () => {
  await rootFixture(async (f) => {
    beforeBash(f);
    expect(afterBash(f)).toEqual(noChecks);
    commitChange(f);
    expect(beforeBash(f)).toEqual(noChecks);
    expect(afterBash(f).ran).toEqual([f.repo]);
  });
});

const directCommit = 'git commit -m x';

for (const [phase, scope] of [
  ['事前', { REIN_FULL: '1' }],
  ['事後', { REIN_BASE: 'HEAD' }],
  ['事後', { REIN_BASE: '' }],
] as const) {
  test(`${phase}に${JSON.stringify(scope)}があれば検査範囲を同一とみなさない`, async () => {
    await rootFixture(async (f) => {
      await change(f);
      git(f.repo, 'add', '-A');
      expect(beforeBash(f, directCommit, phase === '事前' ? { scope } : {}).ran).toEqual([f.repo]);
      git(f.repo, 'commit', '-m', 'x');
      const result = afterBash(f, { exit: 1, ...(phase === '事後' ? { scope } : {}) });
      expect(result.ran).toEqual([f.repo]);
      expect(blockReason(result.stdout)).toContain(checkOutput);
    });
  });
}

for (const [name, before, after] of [
  ['別の呼び出し', 'a', 'b'],
  ['IDなし', null, null],
  ['空のID', ' ', ' '],
] as const) {
  test(`事前の成功を流用しない（${name}）`, async () => {
    await rootFixture(async (f) => {
      await change(f);
      git(f.repo, 'add', '-A');
      expect(beforeBash(f, directCommit, { call: before }).ran).toEqual([f.repo]);
      git(f.repo, 'commit', '-m', 'x');
      expect(blockReason(afterBash(f, { call: after, exit: 1 }).stdout)).toContain(checkOutput);
    });
  });
}

test('事前検査より前に作られた未確認のcommitに今回の成功を流用しない', async () => {
  await rootFixture(async (f) => {
    beforeBash(f);
    commitChange(f);
    await change(f, 'pending');
    expect(beforeBash(f, directCommit).ran).toEqual([f.repo]);
    expect(afterBash(f).ran).toEqual([f.repo]);
  });
});

test('同じIDでもコマンドが変わったら再検査する', async () => {
  await rootFixture(async (f) => {
    await change(f);
    git(f.repo, 'add', '-A');
    expect(beforeBash(f, 'git commit -m original').ran).toEqual([f.repo]);
    git(f.repo, 'commit', '-m', 'x');
    expect(afterBash(f).ran).toEqual([f.repo]);
  });
});

test('commitなしの失敗通知でも成功を消費し、同じIDの次のcommitには使わない', async () => {
  await rootFixture(async (f) => {
    await change(f);
    git(f.repo, 'add', '-A');
    expect(beforeBash(f, directCommit).ran).toEqual([f.repo]);
    expect(afterBash(f, { event: 'PostToolUseFailure' })).toEqual(noChecks);
    git(f.repo, 'commit', '-m', 'x');
    expect(afterBash(f).ran).toEqual([f.repo]);
  });
});

test('通常commitで消費した成功を同じ内容の次の通常commitに流用しない', async () => {
  await rootFixture(async (f) => {
    await change(f);
    git(f.repo, 'add', '-A');
    expect(beforeBash(f, directCommit).ran).toEqual([f.repo]);
    git(f.repo, 'commit', '-m', 'x');
    expect(afterBash(f)).toEqual(noChecks);
    git(f.repo, 'reset', '--soft', 'HEAD^');
    expect(afterBash(f)).toEqual(noChecks);
    git(f.repo, 'commit', '-m', 'again');
    expect(afterBash(f).ran).toEqual([f.repo]);
  });
});

for (const amend of [true, false]) {
  test(`事前の成功があっても${amend ? 'amend' : '複数commit'}は再検査する`, async () => {
    await rootFixture(async (f) => {
      await change(f);
      git(f.repo, 'add', '-A');
      const command = amend
        ? 'git commit --amend -m x'
        : 'git commit -m x && git commit --allow-empty -m y';
      expect(beforeBash(f, command).ran).toEqual([f.repo]);
      git(f.repo, 'commit', ...(amend ? ['--amend'] : []), '-m', 'x');
      if (!amend) {
        git(f.repo, 'commit', '--allow-empty', '-m', 'y');
      }
      expect(runHook(f, command, { session: firstSession, event: 'PostToolUse' }).ran).toEqual([
        f.repo,
      ]);
    });
  });
}

test('agyで同じconversationの別のtoolCallには成功を流用しない', async () => {
  await rootFixture(async (f) => {
    await change(f);
    git(f.repo, 'add', '-A');
    expect(runAgy(f, directCommit).ran).toEqual([f.repo]);
    git(f.repo, 'commit', '-m', 'x');
    const post = agyInput(f, directCommit, { event: 'PostToolUse' });
    post.toolCall.id = 'call-2';
    expect(spawnHook(f, post, {}).ran).toEqual([f.repo]);
  });
});

test('前の層が成功した内容のままのcommitだけを再検査から外し、検査後の変更と失敗は再検査する', async () => {
  await rootFixture(async (f) => {
    await change(f);
    expect(beforeBash(f, 'git commit -m x').ran).toEqual([f.repo]);
    git(f.repo, 'add', '-A');
    git(f.repo, 'commit', '-m', 'x');
    expect(afterBash(f)).toEqual(noChecks);
    await writeFile(join(f.repo, 'change.txt'), 'first\n');
    expect(beforeBash(f, 'git commit -am x').ran).toEqual([f.repo]);
    await writeFile(join(f.repo, 'change.txt'), 'second\n');
    git(f.repo, 'commit', '-am', 'x');
    expect(
      runHook(f, 'git commit -am x', { session: firstSession, event: 'PostToolUse' }).ran,
    ).toEqual([f.repo]);
    await change(f, 'another.txt');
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

test('git statusが空で前の層が検査しなかったamendのcommitは、後ろの層がcheck:feedbackを実行する', async () => {
  await rootFixture(async (f) => {
    expect(beforeBash(f, 'git commit --amend -m y')).toEqual(noChecks);
    git(f.repo, 'commit', '--amend', '-m', 'y');
    expect(afterBash(f).ran).toEqual([f.repo]);
  });
});

test('同じrepoの別のworktreeで作ったcommitは、後ろの層が検査しない', async () => {
  await rootFixture(async (f) => {
    beforeBash(f);
    const other = join(dirname(f.repo), 'other');
    git(f.repo, 'worktree', 'add', '-b', 'other', other);
    commitChange(f, 'change.txt', other);
    expect(afterBash(f)).toEqual(noChecks);
  });
});

test('衝突なしのcherry-pick、revert、merge、rebaseが作ったcommitは、後ろの層が検査しない', async () => {
  await rootFixture(async (f) => {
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
  await rootFixture(async (f) => {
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

test('hookはBunがなければ検査できない理由を知らせ、nodeがなくても古くてもBunでcommit前後を検査する', async () => {
  const pkg = feedbackPackage('app');
  pkg['app/package.json'] = JSON.stringify({
    packageManager: 'bun@1.5.0',
    scripts: { 'check:feedback': 'bun check.mjs' },
  });
  await fixture(pkg, async (f) => {
    const path = f.signalsOutsideRepo;
    symlinkSync(execFileSync('which', ['git'], { encoding: 'utf8' }).trim(), join(path, 'git'));
    await change(f, 'app/change.txt');
    const missing = beforeBash(f, 'git commit -m x', { path });
    expect(missing.stderr).toContain('Bun');
    expect(missing.ran).toEqual([]);
    symlinkSync(process.execPath, join(path, 'bun'));
    for (const withNode of [false, true]) {
      if (withNode) {
        symlinkSync('/usr/bin/false', join(path, 'node'));
      }
      await change(f, 'app/change.txt');
      expect(beforeBash(f, 'git commit -m x', { path }).ran).toEqual([join(f.repo, 'app')]);
      commitChange(f, 'app/change.txt');
      expect(afterBash(f, { path }).ran).toEqual([join(f.repo, 'app')]);
    }
  });
});

test('2つのpackageのうち、commitが変えたファイルを含むディレクトリだけで、後ろの層がcheck:feedbackを実行する', async () => {
  await pairFixture(async (f) => {
    beforeBash(f);
    commitChange(f, 'a/change.txt');
    expect(afterBash(f).ran).toEqual([join(f.repo, 'a')]);
    commitChange(f, 'a/change.txt');
    commitChange(f, 'b/change.txt');
    expect(afterBash(f).ran).toEqual([join(f.repo, 'a'), join(f.repo, 'b')]);
  });
});

test('commitが変えていないディレクトリでも、commitしていない変更が残っていれば、後ろの層がcheck:feedbackを実行する', async () => {
  await pairFixture(async (f) => {
    beforeBash(f);
    commitChange(f, 'a/change.txt');
    await change(f, 'b/change.txt');
    expect(afterBash(f).ran).toEqual([join(f.repo, 'a'), join(f.repo, 'b')]);
  });
});

test('commitの無いrepoで前の層を動かした後の最初のcommitを、後ろの層が検査する', async () => {
  await rootFixture(async (f) => {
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
  await rootFixture(async (f) => {
    beforeBash(f, unreadCommit, { session: 'session-a' });
    commitChange(f);
    beforeBash(f, unreadCommit, { session: 'session-b' });
    expect(afterBash(f, { session: 'session-b' })).toEqual(noChecks);
    expect(afterBash(f, { session: 'session-a' }).ran).toEqual([f.repo]);
  });
});

test('git reflog deleteで最も古い項目を消した後のcommitを、後ろの層が検査する', async () => {
  await rootFixture(async (f) => {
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
  await rootFixture(async (f) => {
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
  await pairFixture(async (f) => {
    beforeBash(f);
    const part = 'x'.repeat(180);
    const directory = join(f.repo, 'a', part, part);
    mkdirSync(directory, { recursive: true });
    for (let index = 0; index < 2000; index += 1) {
      writeFileSync(join(directory, `${part}${index}`), '');
    }
    git(f.repo, 'add', '-A');
    git(f.repo, 'commit', '--quiet', '-m', 'many');
    expect(git(f.repo, 'status', '--porcelain')).toBe('');
    expect(afterBash(f).ran).toEqual([join(f.repo, 'a')]);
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
  await rootFixture(async (f) => {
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
  await rootFixture(async (f) => {
    beforeBash(f);
    git(f.repo, 'reflog', 'expire', '--expire=now', '--all');
    commitChange(f);
    expect(afterBash(f).ran).toEqual([f.repo]);
  });
});

test('成功記録だけが壊れてもcursorを維持して変更したパッケージだけを再検査する', async () => {
  await pairFixture(async (f) => {
    beforeBash(f, unreadCommit, { call: null });
    const dir = join(f.runnerTmpdirOutsideRepo, 'rein-commit-hook');
    const cursors = readdirSync(dir);
    await change(f, 'a/change');
    git(f.repo, 'add', '-A');
    expect(beforeBash(f, directCommit).ran).toEqual([join(f.repo, 'a')]);
    const success = readdirSync(dir).find(
      (file) =>
        !cursors.includes(file) && readFileSync(join(dir, file), 'utf8').includes('"print"'),
    );
    if (success === undefined) {
      throw new Error('success');
    }
    writeFileSync(join(dir, success), '{');
    git(f.repo, 'commit', '-m', 'x');
    expect(afterBash(f).ran).toEqual([join(f.repo, 'a')]);
    expect(readdirSync(dir)).toEqual(cursors);
    expect(afterBash(f)).toEqual(noChecks);
  });
});

for (const broken of ['{', '{"entry":{"sha":1}}']) {
  test(`cursor破損時は有効な全パッケージを一度検査して通常の走査に戻る（${broken}）`, async () => {
    await fixture(
      {
        ...feedbackPackage('a'),
        ...feedbackPackage('b'),
        ...feedbackPackage('off', { commitHook: false }),
      },
      async (f) => {
        expect(beforeBash(f, unreadCommit, { call: null })).toEqual(noChecks);
        const dir = join(f.runnerTmpdirOutsideRepo, 'rein-commit-hook');
        const [cursor] = readdirSync(dir);
        if (cursor === undefined) {
          throw new Error('cursor');
        }
        await change(f, 'a/change');
        git(f.repo, 'add', '-A');
        expect(beforeBash(f, directCommit).ran).toEqual([join(f.repo, 'a')]);
        writeFileSync(join(dir, cursor), broken);
        git(f.repo, 'commit', '-m', 'x');
        const result = afterBash(f, { exit: 1 });
        expect(result.ran).toEqual([join(f.repo, 'a'), join(f.repo, 'b')]);
        expect(blockReason(result.stdout)).toContain(git(f.repo, 'rev-parse', 'HEAD').slice(0, 7));
        expect(afterBash(f)).toEqual(noChecks);
        commitChange(f, 'b/change');
        expect(afterBash(f).ran).toEqual([join(f.repo, 'b')]);
      },
    );
  });
}

test('破損したcursorでreflog末尾がresetでも作業ツリーを検査する', async () => {
  await rootFixture(async (f) => {
    beforeBash(f, unreadCommit, { call: null });
    const dir = join(f.runnerTmpdirOutsideRepo, 'rein-commit-hook');
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    writeFileSync(join(dir, String(files[0])), '');
    beforeBash(f, unreadCommit, { call: null });
    commitChange(f);
    git(f.repo, 'reset', '--soft', 'HEAD');
    const result = afterBash(f, { exit: 1 });
    expect(result.ran).toEqual([f.repo]);
    expect(blockReason(result.stdout)).toContain('cursorの復旧');
    expect(afterBash(f)).toEqual(noChecks);
  });
});

test('cursorが無いとき、後ろの層はcursorを作るだけで検査せず、次のcommitから検査する', async () => {
  await rootFixture(async (f) => {
    commitChange(f);
    const first = afterBash(f);
    expect(first.ran).toEqual([]);
    expect(systemMessageOf(first.stdout)).toContain(f.repo);
    expect(afterBash(f)).toEqual(noChecks);
    commitChange(f);
    expect(afterBash(f).ran).toEqual([f.repo]);
  });
});

test('入力にsession_idが無いとき、後ろの層は検査せず、前の層はgit commitで始まるコマンドを検査する', async () => {
  await rootFixture(async (f) => {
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

for (const edit of ['同サイズ', '未追跡', '削除', 'リンク先']) {
  test(`対象外パッケージの変更でも再検査する（${edit}）`, async () => {
    await fixture(
      {
        ...feedbackPackage('pkg'),
        ...feedbackPackage('other', { commitHook: false }),
        'other/data': 'a'.repeat(256 * 1024 + 1),
      },
      async (f) => {
        const data = join(f.repo, 'other/data');
        const link = join(f.repo, 'other/link');
        const pkg = join(f.repo, 'pkg');
        symlinkSync('missing1', link);
        await change(f, 'pkg/change');
        git(f.repo, 'add', 'pkg/change');
        const index = () => readFileSync(join(f.repo, '.git/index'));
        utimesSync(data, 1, 1);
        const before = index();
        expect(beforeBash(f, 'git commit -m x').ran).toEqual([pkg]);
        expect(index()).toEqual(before);
        git(f.repo, 'commit', '-m', 'x');
        const committed = index();
        if (edit === '同サイズ') {
          await writeFile(data, 'a'.repeat(256 * 1024) + 'b');
        } else if (edit === '未追跡') {
          await change(f, 'other/new');
        } else if (edit === '削除') {
          rmSync(data);
        } else {
          rmSync(link);
          symlinkSync('missing2', link);
        }
        expect(afterBash(f).ran).toEqual([pkg]);
        expect(index()).toEqual(committed);
      },
    );
  });
}

const submoduleBase = reusableFixture(fixture, {
  ...feedbackPackage(''),
  '.gitignore': 'ignored\n',
  'lib/input': 'good',
});

async function submoduleFixture(run: (f: Fixture, child: string) => void) {
  await submoduleBase(async (f) => {
    const child = join(f.repo, 'vendor/child');
    git(f.repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', f.repo, 'vendor/child');
    git(f.repo, 'commit', '-m', 'submodule');
    await change(f);
    git(f.repo, 'add', 'change.txt');
    run(f, child);
  });
}

test('設定、指紋、gitlinkに使う一覧をcommit前後で各1回取得する', async () => {
  await submoduleFixture((f) => {
    const trace = join(f.signalsOutsideRepo, 'git-events');
    writeFileSync(join(f.repo, 'H 160000 abc 0\tother\nfile'), 'untracked');
    expect(beforeBash(f, directCommit, { trace }).ran).toEqual([f.repo]);
    git(f.repo, 'commit', '-m', 'x');
    expect(afterBash(f, { trace })).toEqual(noChecks);
    expect(gitCalls(trace).filter((args) => args.includes('ls-files'))).toHaveLength(2);
  });
});

test('事前か事後の一覧に不正なUTF-8の未追跡パスがあると成功を再利用しない', async () => {
  await rootFixture(async (f) => {
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    writeFileSync(
      join(f.signalsOutsideRepo, 'git'),
      `#!/bin/sh
if [ "$1" = ls-files ]; then
  case "$*" in
    *".rein.json"*) ;;
    *"--stage"*) printf '? bad-\\377\\000' ;;
    *) printf 'bad-\\377\\000' ;;
  esac
fi
exec "${realGit}" "$@"
`,
      { mode: 0o755 },
    );
    const path = f.signalsOutsideRepo + ':' + process.env.PATH;
    for (const phase of ['before', 'after']) {
      await change(f, phase);
      git(f.repo, 'add', phase);
      expect(beforeBash(f, directCommit, phase === 'before' ? { path } : {}).ran).toEqual([f.repo]);
      git(f.repo, 'commit', '-m', 'x');
      const result = afterBash(f, { exit: 1, ...(phase === 'after' ? { path } : {}) });
      expect(result.ran).toEqual([f.repo]);
      expect(blockReason(result.stdout)).toContain(checkOutput);
    }
  });
});

test('正しいUTF-8の置換文字を含む名前は親とsubmoduleで通常どおり照合する', async () => {
  await submoduleFixture((f, child) => {
    const name = '日本語-\uFFFD';
    writeFileSync(join(f.repo, name), 'parent');
    writeFileSync(join(child, name), 'child');
    git(child, 'add', name);
    git(child, 'commit', '-m', 'name');
    git(f.repo, 'add', '-A');
    expect(beforeBash(f, directCommit).ran).toEqual([f.repo]);
    git(f.repo, 'commit', '-m', 'x');
    expect(afterBash(f)).toEqual(noChecks);
  });
});

test('一覧を取得できなくても設定だけを探し、事前・事後とも検査する', async () => {
  await rootFixture(async (f) => {
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    writeFileSync(
      join(f.signalsOutsideRepo, 'git'),
      `#!/bin/sh
if [ "$1" = ls-files ]; then
  case "$*" in
    *".rein.json"*) ;;
    *) exit 1 ;;
  esac
fi
exec "${realGit}" "$@"
`,
      { mode: 0o755 },
    );
    const path = f.signalsOutsideRepo + ':' + process.env.PATH;
    await change(f);
    git(f.repo, 'add', '-A');
    expect(beforeBash(f, directCommit, { path }).ran).toEqual([f.repo]);
    git(f.repo, 'commit', '-m', 'x');
    expect(afterBash(f, { path }).ran).toEqual([f.repo]);
    await change(f, 'second');
    git(f.repo, 'add', 'second');
    expect(beforeBash(f, directCommit).ran).toEqual([f.repo]);
    git(f.repo, 'commit', '-m', 'x');
    expect(afterBash(f, { path }).ran).toEqual([f.repo]);
  });
});

test('未追跡の設定を拾い、名前の末尾だけが一致するファイルは除外する', async () => {
  await pairFixture(async (f) => {
    git(f.repo, 'rm', '--cached', 'a/.rein.json');
    git(f.repo, 'rm', 'b/.rein.json');
    git(f.repo, 'commit', '-m', 'remove configs');
    await change(f, 'b/other.rein.json');
    await change(f, 'a/input');
    git(f.repo, 'add', 'a/input');
    expect(beforeBash(f, directCommit).ran).toEqual([join(f.repo, 'a')]);
    git(f.repo, 'commit', '-m', 'x');
    expect(afterBash(f)).toEqual(noChecks);
  });
});

test('submoduleの参照と実体、無視ファイルが同じなら再検査しない', async () => {
  await submoduleFixture((f, child) => {
    const ignored = join(child, 'ignored');
    mkdirSync(ignored);
    for (const size of [0, 1, 262143, 262144, 262145]) {
      writeFileSync(join(ignored, String(size)), Buffer.alloc(size, 0xff));
    }
    const index = git(child, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
    const before = readFileSync(index);
    expect(beforeBash(f, directCommit)).toEqual({ ...noChecks, ran: [f.repo] });
    git(f.repo, 'commit', '-m', 'x');
    expect(afterBash(f, { exit: 1 })).toEqual(noChecks);
    expect(readFileSync(index)).toEqual(before);
  });
});

for (const timing of ['事前検査前', '事前検査後']) {
  test(`submoduleのHEADとgitlinkを同じ内容の別commitへ更新（${timing}）`, async () => {
    await submoduleFixture((f, child) => {
      const update = () => {
        git(child, 'commit', '--allow-empty', '-m', 'same tree');
        git(f.repo, 'add', 'vendor/child');
      };
      if (timing === '事前検査前') {
        update();
      }
      expect(beforeBash(f, directCommit)).toEqual({ ...noChecks, ran: [f.repo] });
      if (timing === '事前検査後') {
        update();
      }
      git(f.repo, 'commit', '-m', 'x');
      expect(afterBash(f).ran).toEqual(timing === '事前検査前' ? [] : [f.repo]);
    });
  });
}

for (const edit of [
  '無視ファイル',
  '無視ファイルの末尾',
  '追跡ファイル',
  '実行ビット',
  'HEAD',
  'gitlink',
  '子のindex',
  '未初期化',
  '参照先不一致',
  'リンク',
  '入れ子',
]) {
  test(`submoduleの変更または比較不能時に再検査する（${edit}）`, async () => {
    await submoduleFixture((f, child) => {
      const file = join(child, 'lib/input');
      const ignored = join(child, 'ignored');
      writeFileSync(ignored, 'good');
      if (edit === '無視ファイルの末尾') {
        writeFileSync(ignored, Buffer.alloc(262145));
      } else if (edit === '未初期化') {
        git(f.repo, 'submodule', 'deinit', '-f', '--', 'vendor/child');
      } else if (edit === '参照先不一致') {
        git(child, 'commit', '--allow-empty', '-m', 'different');
      } else if (edit === 'リンク') {
        rmSync(ignored);
        symlinkSync(file, ignored);
      } else if (edit === '入れ子') {
        rmSync(ignored);
        git(child, 'init', 'ignored');
      }
      expect(beforeBash(f, directCommit)).toEqual({ ...noChecks, ran: [f.repo] });
      if (edit === '無視ファイル') {
        writeFileSync(ignored, 'evil');
      } else if (edit === '無視ファイルの末尾') {
        const bytes = Buffer.alloc(262145);
        bytes[262144] = 1;
        writeFileSync(ignored, bytes);
      } else if (edit === '追跡ファイル') {
        git(child, 'update-index', '--assume-unchanged', 'lib/input');
        writeFileSync(file, 'evil');
        expect(git(child, 'status', '--porcelain')).toBe('');
      } else if (edit === '実行ビット') {
        git(child, 'config', 'core.filemode', 'false');
        chmodSync(file, 0o755);
      } else if (edit === 'HEAD') {
        git(child, 'commit', '--allow-empty', '-m', 'same tree');
      } else if (edit === 'gitlink') {
        git(
          f.repo,
          'update-index',
          '--cacheinfo',
          '160000',
          git(f.repo, 'rev-parse', 'HEAD'),
          'vendor/child',
        );
      } else if (edit === '子のindex') {
        git(child, 'update-index', '--chmod=+x', 'lib/input');
      }
      git(f.repo, 'commit', '-m', 'x');
      const result = afterBash(f, { exit: 1 });
      expect(result.ran).toEqual([f.repo]);
      expect(blockReason(result.stdout)).toContain(checkOutput);
    });
  });
}

for (const kind of ['submodule', '未追跡の入れ子repo']) {
  test(`${kind}の中身を比較できない場合も再検査する`, async () => {
    await fixture(feedbackPackage('pkg'), async (f) => {
      if (kind === 'submodule') {
        git(f.repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', f.repo, 'other');
        git(f.repo, 'commit', '-m', 'submodule');
      }
      await change(f, 'pkg/change');
      git(f.repo, 'add', 'pkg/change');
      const pkg = join(f.repo, 'pkg');
      expect(beforeBash(f, 'git commit -m x').ran).toEqual([pkg]);
      git(f.repo, 'commit', '-m', 'x');
      if (kind !== 'submodule') {
        git(f.repo, 'init', 'other');
      }
      await change(f, 'other/new');
      expect(afterBash(f).ran).toEqual([pkg]);
    });
  });
}

test('同じ内容の事前検査が失敗したら以前の合格を再利用しない', async () => {
  await rootFixture(async (f) => {
    await change(f);
    git(f.repo, 'add', 'change.txt');
    expect(beforeBash(f, 'git commit -m x').ran).toEqual([f.repo]);
    expect(denyOutput(beforeBash(f, 'git commit -m x', { exit: 1 }).stdout)).toContain(checkOutput);
    git(f.repo, 'commit', '-m', 'x');
    expect(afterBash(f).ran).toEqual([f.repo]);
  });
});

test('指紋を読めないときは同じsessionの以前の合格を再利用しない', async () => {
  await fixture({ ...feedbackPackage('pkg'), 'other/data': 'x' }, async (f) => {
    const pkg = join(f.repo, 'pkg');
    const other = join(f.repo, 'other');
    await change(f, 'pkg/change');
    git(f.repo, 'add', 'pkg/change');
    expect(beforeBash(f, 'git commit -m x').ran).toEqual([pkg]);
    rmSync(other, { recursive: true });
    symlinkSync('other', other);
    const failed = beforeBash(f, 'git commit -m x');
    expect(failed.stdout).toContain(preparationFailure);
    expect(failed.ran).toEqual([pkg]);
    rmSync(other);
    mkdirSync(other);
    await writeFile(join(other, 'data'), 'x');
    git(f.repo, 'commit', '-m', 'x');
    expect(afterBash(f).ran).toEqual([pkg]);
  });
});

test('前の層の指紋は、ignoreされていない未追跡のファイルをGitのobjectに書き込まない', async () => {
  await rootFixture(async (f) => {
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
  await rootFixture(async (f) => {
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
  await rootFixture(async (f) => {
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

type AgyInputOptions = { event?: string | null; conversation?: string | null; result?: unknown };
interface AgyRunOptions extends AgyInputOptions {
  exit?: number;
  tmp?: string;
}
function agyInput(f: Fixture, command: unknown, options: AgyInputOptions = {}) {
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

function runAgy(f: Fixture, command: unknown, options: AgyRunOptions = {}) {
  return spawnHook(f, agyInput(f, command, options), options);
}

function agyAfter(f: Fixture, options: AgyRunOptions = {}) {
  return runAgy(f, directCommit, { event: 'PostToolUse', result: agyResult, ...options });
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

test('agyの前の層はcommit以外や不正な入力を無視し、commitの検査で失敗したときだけdenyを返す', async () => {
  await rootFixture(async (f) => {
    await change(f);
    for (const command of ['git status', ['git', 'commit', '-m', 'x'], undefined]) {
      expect(runAgy(f, command, { exit: 1 }), String(command)).toEqual(noChecks);
    }
    const command = 'git commit -m x';
    for (const result of [
      runAgy(f, command, { exit: 1 }),
      runAgy(f, command, { exit: 1, event: null }),
      spawnHook(
        f,
        {
          ...agyInput(f, command),
          tool_input: { command: 'git status' },
          hook_event_name: 'PostToolUse',
          session_id: 'session-a',
        },
        { exit: 1 },
      ),
    ]) {
      expect(result.code).toBe(0);
      expect(result.ran).toEqual([f.repo]);
      const reason = agyDenyReason(result.stdout);
      expect(reason).toContain('.: check:feedbackが失敗しました');
      expect(reason).toContain(checkOutput);
    }
    expect(runAgy(f, command)).toEqual({ code: 0, stdout: '', stderr: '', ran: [f.repo] });
  });
});

test('agyの前の層は、check:feedbackを実行しない理由の通知を、標準出力に書かない', async () => {
  await fixture(
    { ...feedbackPackage(''), 'package.json': JSON.stringify(undecidedManager) },
    async (f) => {
      await change(f);
      expect(runAgy(f, 'git commit -m x', { exit: 1 })).toEqual(noChecks);
    },
  );
});

test('agyの後ろの層は新しいcommitがなければ{}を返し、失敗時は元の結果があればその後にSHAと失敗理由を足す', async () => {
  await rootFixture(async (f) => {
    expect(runAgy(f, unreadCommit)).toEqual(noChecks);
    expect(agyAfter(f, { exit: 1 })).toEqual({ ...noChecks, stdout: '{}\n' });
    for (const result of [agyResult, null]) {
      expect(runAgy(f, unreadCommit)).toEqual(noChecks);
      const sha = commitChange(f);
      const after = agyAfter(f, { exit: 1, result });
      expect(after.code).toBe(0);
      expect(after.ran).toEqual([f.repo]);
      const text = overwriteResultOf(after.stdout);
      expect(text).toStartWith(
        (result === null ? '' : result + '\n\n') + failureHeadline(f, [sha]) + '\n',
      );
      expect(text).toContain(checkOutput);
      expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(sha);
    }
  });
});

test('agyの後ろの層は、失敗が無く通知があるとき、resultがあれば元の結果、空行、通知をoverwriteResultに書き、resultが無ければ{}を書く', async () => {
  await rootFixture(async (f) => {
    const tmp = unusableTmp(f);
    commitChange(f);
    const kept = overwriteResultOf(agyAfter(f, { tmp }).stdout);
    expect(kept.startsWith(`${agyResult}\n\n${preparationFailure}`)).toBe(true);
    expect(agyAfter(f, { tmp, result: null })).toEqual({ ...noChecks, stdout: '{}\n' });
  });
});

test('agyで同じconversationIdの前の層がcheck:feedbackを通した内容のままのcommitでは、後ろの層はcheck:feedbackを実行せず{}を書く', async () => {
  await rootFixture(async (f) => {
    await change(f);
    expect(runAgy(f, 'git commit -m x').ran).toEqual([f.repo]);
    git(f.repo, 'add', '-A');
    git(f.repo, 'commit', '-m', 'x');
    expect(agyAfter(f, { exit: 1 })).toEqual({ ...noChecks, stdout: '{}\n' });
  });
});

test('agyの入力にconversationIdが無いとき、前の層はgit commitで始まるコマンドを検査し、後ろの層は{}を書いてcursorを作らない', async () => {
  await rootFixture(async (f) => {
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

function homeFixture(body: (home: Fixture, app: Fixture) => Promise<void>) {
  return rootFixture(async (home) => {
    const repo = join(dirname(home.repo), 'app');
    git(home.repo, 'clone', '--quiet', '.', repo);
    await change(home);
    await body(home, { ...home, repo });
  });
}

for (const command of [
  'git -C ../app commit -m x',
  'env git -C ../app commit -m x',
  'command git -C ../app commit -m x',
  'command -p -- git -C ../app commit -m x',
  '/usr/bin/git -C ../app commit -m x',
  'command env "/opt/git tools/bin/git" -C ../app commit -m x',
  'env FOO=1 git -C ../app commit -m x',
  'env -u FOO git -C ../app commit -m x',
  'cd ../app && git commit -m x',
]) {
  test(`Home Repoから対象だけを事前検査し、同じ内容なら再検査しない ${command}`, async () => {
    await homeFixture(async (home, app) => {
      await change(app);
      await writeFile(join(home.repo, 'check.mjs'), recordCheck);
      git(home.repo, 'add', '-A');
      git(app.repo, 'add', '-A');
      const denied = beforeBash(home, command, { exit: 1 });
      expect(denied.ran).toEqual([app.repo]);
      expect(denyOutput(denied.stdout)).toContain(checkOutput);
      expect(beforeBash(home, command).ran).toEqual([app.repo]);
      git(app.repo, 'commit', '-m', 'x');
      expect(runHook(home, command, { event: 'PostToolUse', session: firstSession })).toEqual(
        noChecks,
      );
      expect(beforeBash(home, command)).toEqual(noChecks);
      const sha = commitChange(app);
      const result = runHook(home, command, {
        event: 'PostToolUseFailure',
        session: firstSession,
        exit: 1,
      });
      expect(result.ran).toEqual([app.repo]);
      expect(blockReason(result.stdout)).toContain(failureHeadline(app, [sha]));
    });
  });
}

test('Home Repoの外の空白を含むworktreeを指定し、sessionを分けて事後検査する', async () => {
  await homeFixture(async (home, app) => {
    const other = join(dirname(home.repo), 'other tree');
    git(app.repo, 'worktree', 'add', '--detach', other);
    const command = 'git -C "../other tree" commit -m x';
    beforeBash(home, command);
    commitChange(app, 'elsewhere.txt');
    commitChange(app, 'target.txt', other);
    expect(
      systemMessageOf(runHook(home, command, { event: 'PostToolUse', session: 'second' }).stdout),
    ).toContain(other);
    expect(runHook(home, command, { event: 'PostToolUse', session: firstSession }).ran).toEqual([
      other,
    ]);
  });
});

test('動的な移動先や複数repoのcommitではHome Repoを代わりに検査せず、手動検査を案内する', async () => {
  await homeFixture(async (home, app) => {
    await change(app);
    for (const command of [
      'cd "$TARGET" && git commit',
      'env -C ../app git commit',
      'env git -C ../app commit && git commit',
      'env git -C "$TARGET" commit',
      'command git -C "$TARGET" commit',
      '/usr/bin/git -C "$TARGET" commit',
      'env GIT_DIR=../app/.git git commit',
      "env -S 'git -C ../app commit -m x'",
      "eval 'git -C ../app commit -m x'",
      'git -C "$TARGET" commit',
      'git -C ../app commit && git commit',
      'cd ../missing && git commit',
    ]) {
      const result = beforeBash(home, command);
      expect(result.ran, command).toEqual([]);
      expect(skipNotice(result.stdout)).toContain('未検査');
      expect(
        runHook(home, command, { event: 'PostToolUse', session: firstSession }).stdout,
      ).toContain('check:feedback');
      expect(skipNotice(result.stdout)).toContain('check:feedback');
    }
  });
});

test('agyはCommandLineから移動先を読み、事前に読めないcommitも移動先のreflogで検査する', async () => {
  await homeFixture(async (home, app) => {
    const command = "cd '../app' && bash -c 'git commit -m x'";
    expect(runAgy(home, command)).toEqual(noChecks);
    commitChange(app);
    expect(runAgy(home, command, { event: 'PostToolUse', result: agyResult }).ran).toEqual([
      app.repo,
    ]);
    await change(app);
    expect(runAgy(home, 'git -C ../app commit').ran).toEqual([app.repo]);
  });
});

test('呼び出しIDなしでHome Repoからcdしてスクリプトがcommitした場合は移動先だけを事後検査する', async () => {
  await homeFixture(async (home, app) => {
    const command = 'cd ../app && ./release.sh';
    beforeBash(home, 'git status');
    expect(beforeBash(home, command, { call: null })).toEqual(noChecks);
    commitChange(home);
    commitChange(app);
    expect(
      runHook(home, command, { session: firstSession, call: null, event: 'PostToolUse' }).ran,
    ).toEqual([app.repo]);
  });
});

test('サブシェルやpushdで移動したcommitはHome Repoを検査せず手動検査を案内する', async () => {
  await homeFixture(async (home, app) => {
    await change(app);
    for (const command of [
      '(cd ../app && git commit -m x)',
      'pushd ../app && git commit -m x',
      'bash -c "cd ../app && git commit"',
    ]) {
      const result = beforeBash(home, command);
      expect(result.ran, command).toEqual([]);
      expect(skipNotice(result.stdout)).toContain('check:feedback');
      expect(
        runHook(home, command, { event: 'PostToolUse', session: firstSession }).stdout,
      ).toContain('check:feedback');
    }
  });
});
test('同じ移動先をcdとgitの異なる表記で指定しても事前検査は1回だけ行う', async () => {
  await homeFixture(async (home, app) => {
    await change(app);
    const command = 'git -C ../app/ commit -m x && cd ../app && git commit --amend';
    expect(beforeBash(home, command).ran).toEqual([app.repo]);
  });
});

for (const [input, check, call] of [
  ['実行権限', 'test ! -x change.txt', 'call-1'],
  ['index', 'test "$(git show HEAD:change.txt)" != bad', 'call-1'],
  ['実行権限', 'test ! -x change.txt'],
  ['無視ファイル', 'test ! -f ignored'],
  ['外部リンク先', 'test "$(cat link)" = good'],
  ['HEAD', 'test "$(git log -1 --format=%s)" = base'],
  ['index', 'test "$(git show HEAD:change.txt)" != bad'],
]) {
  test(`${call === undefined ? '別の' : '同じ'}呼び出しで${input}の変化による失敗を報告する`, async () => {
    const files = { ...feedbackPackage(''), '.gitignore': 'ignored', 'change.txt': 'base' };
    await fixture(
      {
        ...files,
        'check.mjs': `${recordCheck}import { execSync } from 'node:child_process';execSync(${JSON.stringify(check)});`,
      },
      async (f) => {
        const file = join(f.repo, 'change.txt');
        const external = join(f.signalsOutsideRepo, 'external');
        if (input === '外部リンク先') {
          writeFileSync(external, 'good');
          symlinkSync(external, join(f.repo, 'link'));
        }
        await change(f);
        git(f.repo, 'add', '-A');
        expect(beforeBash(f, directCommit)).toEqual({ ...noChecks, ran: [f.repo] });
        if (input === '実行権限') {
          chmodSync(file, 0o755);
        } else if (input === '無視ファイル') {
          await change(f, 'ignored');
        } else if (input === '外部リンク先') {
          writeFileSync(external, 'bad');
        } else if (input === 'index') {
          writeFileSync(file, 'bad');
          git(f.repo, 'add', 'change.txt');
          await change(f);
        }
        git(f.repo, 'commit', '-m', 'x');
        const after = afterBash(f, { call: call ?? 'another' });
        expect(after.ran).toEqual([f.repo]);
        expect(blockReason(after.stdout)).toContain('check:feedbackが失敗しました');
      },
    );
  });
}

for (const edit of ['実行ビット', '削除', 'commit後のindex', 'commit後のindex復元']) {
  test(`作業ファイルを変えずに${edit}を操作しても再検査する`, async () => {
    await fixture({ ...feedbackPackage(''), file: 'base' }, async (f) => {
      git(f.repo, 'config', 'core.filemode', 'false');
      await change(f);
      git(f.repo, 'add', '-A');
      expect(beforeBash(f, directCommit).ran).toEqual([f.repo]);
      if (edit === '実行ビット') {
        git(f.repo, 'update-index', '--chmod=+x', 'file');
      } else if (edit === '削除') {
        git(f.repo, 'rm', '--cached', 'file');
      } else if (edit === 'commit後のindex復元') {
        writeFileSync(join(f.repo, 'file'), 'bad');
        git(f.repo, 'add', 'file');
        writeFileSync(join(f.repo, 'file'), 'base');
      }
      git(f.repo, 'commit', '-m', 'x');
      if (edit === 'commit後のindex') {
        git(f.repo, 'update-index', '--chmod=+x', 'file');
      } else if (edit === 'commit後のindex復元') {
        git(f.repo, 'add', 'file');
      }
      expect(afterBash(f).ran).toEqual([f.repo]);
    });
  });
}

test('実行可能ファイルと削除を正しくcommitした場合は再検査しない', async () => {
  await fixture({ ...feedbackPackage(''), remove: 'base' }, async (f) => {
    const script = 'a\tb\nc';
    await change(f, script);
    chmodSync(join(f.repo, script), 0o755);
    git(f.repo, 'rm', 'remove');
    git(f.repo, 'add', '-A');
    expect(beforeBash(f, directCommit).ran).toEqual([f.repo]);
    git(f.repo, 'commit', '-m', 'x');
    expect(afterBash(f)).toEqual(noChecks);
  });
});

test('事前検査後に環境変数だけで検査が失敗するようになっても、再検査を省いたsessionには通知がない', async () => {
  await rootFixture(async (f) => {
    await change(f);
    git(f.repo, 'add', '-A');
    expect(beforeBash(f, unreadCommit, { session: 'session-b' })).toEqual(noChecks);
    expect(beforeBash(f, 'git commit -m x')).toEqual({ ...noChecks, ran: [f.repo] });
    git(f.repo, 'commit', '-m', 'x');
    expect(afterBash(f, { exit: 1 })).toEqual(noChecks);
    const checked = afterBash(f, { session: 'session-b', exit: 1 });
    expect(checked.ran).toEqual([f.repo]);
    expect(blockReason(checked.stdout)).toContain(checkOutput);
  });
});

test('改名の両端、削除、未追跡の入れ子を検査し、同名接頭辞と無効な設定を除く', async () => {
  await fixture(
    {
      ...feedbackPackage(''),
      ...feedbackPackage('app'),
      ...feedbackPackage('apple'),
      ...feedbackPackage('apple/lib'),
      ...feedbackPackage('to [x]'),
      ...feedbackPackage('deleted'),
      ...feedbackPackage('off', { commitHook: false }),
      'apple/lib/from': 'move',
      'deleted/file': 'delete',
    },
    async (f) => {
      beforeBash(f);
      git(f.repo, 'mv', 'apple/lib/from', 'to [x]/line\nbreak');
      git(f.repo, 'rm', 'deleted/file');
      await change(f, 'off/file');
      const committed = ['', 'apple', 'apple/lib', 'deleted', 'to [x]'].map((name) =>
        join(f.repo, name),
      );
      expect(runHook(f, 'git commit').ran).toEqual(committed);
      git(f.repo, 'commit', '-m', 'move');
      for (const [name, body] of Object.entries(feedbackPackage('new/nested'))) {
        mkdirSync(dirname(join(f.repo, name)), { recursive: true });
        writeFileSync(join(f.repo, name), body);
      }
      expect(afterBash(f).ran).toEqual([
        ...committed.slice(0, 4),
        join(f.repo, 'new/nested'),
        join(f.repo, 'to [x]'),
      ]);
    },
  );
});

test('statusに失敗してもcommitの前後に有効な全ディレクトリを検査する', async () => {
  await fixture(
    {
      ...feedbackPackage('a'),
      ...feedbackPackage('b'),
      ...feedbackPackage('off', { commitHook: false }),
    },
    async (f) => {
      const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      writeFileSync(
        join(f.signalsOutsideRepo, 'git'),
        `#!/bin/sh
if [ "$1" = status ]; then exit 1; fi
exec "${realGit}" "$@"
`,
        { mode: 0o755 },
      );
      const path = f.signalsOutsideRepo + ':' + process.env.PATH;
      const expected = [join(f.repo, 'a'), join(f.repo, 'b')];
      expect(runHook(f, 'git commit', { path }).ran).toEqual(expected);
      beforeBash(f);
      commitChange(f, 'a/change');
      expect(afterBash(f, { path }).ran).toEqual(expected);
    },
  );
});

test('submodule内の作業差分はその親のパッケージで検査する', async () => {
  await pairFixture(async (f) => {
    git(f.repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', f.repo, 'a/sub');
    git(f.repo, 'commit', '-m', 'submodule');
    expect(runHook(f, 'git commit')).toEqual(noChecks);
    await change(f, 'a/sub/untracked');
    expect(runHook(f, 'git commit').ran).toEqual([join(f.repo, 'a')]);
  });
});

for (const kind of ['通常ファイル', 'symlink']) {
  test(`追跡中の${kind}を未ステージのディレクトリに置き換えると、別のcommitの前後に直下と入れ子を検査する`, async () => {
    await fixture({ ...feedbackPackage('apple'), ...feedbackPackage('other') }, async (f) => {
      const app = join(f.repo, 'app');
      if (kind === 'symlink') {
        symlinkSync('other/package.json', app);
      } else {
        writeFileSync(app, 'tracked');
      }
      git(f.repo, 'add', 'app');
      git(f.repo, 'commit', '-m', 'track app');
      rmSync(app);
      for (const name of ['app', 'app/q']) {
        mkdirSync(join(f.repo, name));
        for (const [path, body] of Object.entries(feedbackPackage(name))) {
          writeFileSync(join(f.repo, path), body);
        }
      }
      const before = runHook(f, 'git commit').ran;
      beforeBash(f);
      await change(f, 'other/change');
      git(f.repo, 'add', 'other/change');
      git(f.repo, 'commit', '-m', 'other only');
      const after = afterBash(f).ran;
      const replaced = [app, join(app, 'q')];
      expect({ before, after }).toEqual({
        before: replaced,
        after: [...replaced, join(f.repo, 'other')],
      });
    });
  });
}

test('追跡を外してignoreしたファイルは再作成として拒否しない', async () => {
  await fixture({ ...feedbackPackage(''), local: 'private' }, async (f) => {
    git(f.repo, 'rm', '--cached', 'local');
    await writeFile(join(f.repo, '.gitignore'), 'local\n');
    git(f.repo, 'add', '.gitignore');
    expect(runHook(f, 'git commit')).toEqual({ ...noChecks, ran: [f.repo] });
  });
});

test('大文字小文字だけの変更をステージしたファイルは再作成として拒否しない', async () => {
  await fixture({ ...feedbackPackage(''), lower: 'value' }, async (f) => {
    git(f.repo, 'mv', 'lower', 'LOWER');
    expect(runHook(f, 'git commit')).toEqual({ ...noChecks, ran: [f.repo] });
  });
});

test('ディレクトリをリンクに置き換えたときリンク先のファイルを再作成として拒否しない', async () => {
  await fixture({ ...feedbackPackage(''), 'a/b': 'old', 'other/b': 'new' }, async (f) => {
    git(f.repo, 'rm', '-r', 'a');
    symlinkSync('other', join(f.repo, 'a'));
    git(f.repo, 'add', 'a');
    expect(runHook(f, 'git commit')).toEqual({ ...noChecks, ran: [f.repo] });
  });
});

test('ディレクトリごと追跡を外しても再作成を子ファイルのパスで拒否する', async () => {
  await fixture({ ...feedbackPackage(''), 'a/b': 'value' }, async (f) => {
    git(f.repo, 'rm', '-r', '--cached', 'a');
    expect(denyOutput(runHook(f, 'git commit').stdout)).toContain('a/b');
  });
});

test('無効なパッケージの部分ステージは他のパッケージの事前検査を止めない', async () => {
  await fixture(
    { ...feedbackPackage('app'), ...feedbackPackage('off', { commitHook: false }) },
    async (f) => {
      await change(f, 'app/change');
      await writeFile(join(f.repo, 'off/file'), 'one');
      git(f.repo, 'add', 'off/file');
      await writeFile(join(f.repo, 'off/file'), 'two');
      expect(runHook(f, 'git commit')).toEqual({ ...noChecks, ran: [join(f.repo, 'app')] });
    },
  );
});

test('別のパッケージに部分ステージが残っていても事後検査を省かない', async () => {
  await pairFixture(async (f) => {
    beforeBash(f);
    commitChange(f, 'a/change');
    await writeFile(join(f.repo, 'b/file'), 'one');
    git(f.repo, 'add', 'b/file');
    await writeFile(join(f.repo, 'b/file'), 'two');
    expect(afterBash(f).ran).toEqual([join(f.repo, 'a'), join(f.repo, 'b')]);
  });
});

function nestedFixture(body: (home: Fixture, app: Fixture) => Promise<void>) {
  return fixture({ ...feedbackPackage(''), '.gitignore': 'repos/\n' }, async (home) => {
    const repo = join(home.repo, 'repos/app');
    git(home.repo, 'clone', '--quiet', '.', repo);
    await body(home, { ...home, repo });
  });
}

for (const separator of [';', '\n']) {
  test(`初見の子は比較不能を通知し、追跡後はSHAを示す ${JSON.stringify(separator)}`, async () => {
    await nestedFixture(async (home, app) => {
      const command = `cd repos/app${separator} ./release.sh`;
      const options = { session: firstSession, call: 'first' };
      expect(runHook(home, command, options)).toEqual(noChecks);
      const first = commitChange(app);
      const post = { ...options, event: 'PostToolUse', exit: 1 };
      const unknown = runHook(app, command, post);
      expect(unknown.ran).toEqual([]);
      const message = systemMessageOf(unknown.stdout);
      expect(message).toContain(app.repo);
      expect(message).toContain('判定できません');
      expect(message).toContain('check:feedback');
      expect(message).not.toContain(first.slice(0, 7));
      runHook(home, command, { ...options, call: 'next' });
      const sha = commitChange(app);
      const result = runHook(app, command, { ...post, call: 'next' });
      expect(result.ran).toEqual([app.repo]);
      expect(blockReason(result.stdout)).toContain(failureHeadline(app, [sha]));
    });
  });
}

for (const side of ['home', 'app', 'both']) {
  test(`移動前後のcommitを一度ずつ通知する ${side}`, async () => {
    await nestedFixture(async (home, app) => {
      const command = './release.sh && cd repos/app && ./release.sh';
      const options = { session: firstSession, call: 'move' };
      expect(runHook(home, command, options)).toEqual(noChecks);
      const targets = side === 'both' ? [home, app] : [side === 'home' ? home : app];
      const headlines = targets.map((f) => failureHeadline(f, [commitChange(f)]));
      const result = runHook(app, command, { ...options, event: 'PostToolUseFailure', exit: 1 });
      expect(result.ran.toSorted()).toEqual(targets.map((f) => f.repo).toSorted());
      const reason = blockReason(result.stdout);
      for (const headline of headlines) {
        expect(reason).toContain(headline);
      }
    });
  });
}

test('移動だけなら無通知、別端末からのcommitも次の移動で検出する', async () => {
  await nestedFixture(async (home, app) => {
    const command = 'cd repos/app';
    const options = { session: firstSession, call: 'move' };
    runHook(home, command, options);
    expect(runHook(app, command, { ...options, event: 'PostToolUse' })).toEqual(noChecks);
    const sha = commitChange(app);
    runHook(home, command, { ...options, call: 'again' });
    const result = runHook(app, command, {
      ...options,
      call: 'again',
      event: 'PostToolUse',
      exit: 1,
    });
    expect(result.ran).toEqual([app.repo]);
    expect(blockReason(result.stdout)).toContain(failureHeadline(app, [sha]));
  });
});

test('逆順の移動では開始位置の失敗と初見の移動先の比較不能を同時に伝える', async () => {
  await nestedFixture(async (home, app) => {
    const command = './release.sh; cd repos/app; pwd';
    const options = { session: firstSession, call: 'reverse' };
    runHook(home, command, options);
    const sha = commitChange(home);
    const result = runHook(app, command, { ...options, event: 'PostToolUse', exit: 1 });
    expect(result.ran).toEqual([home.repo]);
    const output = onlyLine(result.stdout);
    expect(isRecord(output) && output.decision).toBe('block');
    expect(isRecord(output) && output.reason).toContain(failureHeadline(home, [sha]));
    expect(isRecord(output) && output.systemMessage).toContain(app.repo);
  });
});

test('同じworktreeの移動で事後検査を重複せず、別の呼び出しの開始位置を保持する', async () => {
  await nestedFixture(async (home, app) => {
    const options = { session: firstSession, call: 'outer' };
    const command = './release.sh; cd repos/app; pwd';
    runHook(home, command, options);
    const inner = { ...options, call: 'inner' };
    const move = 'cd sub && ./release.sh';
    mkdirSync(join(app.repo, 'sub'));
    runHook(app, move, inner);
    commitChange(app);
    expect(
      runHook(app, move, { ...inner, event: 'PostToolUse', cwd: join(app.repo, 'sub') }).ran,
    ).toEqual([app.repo]);
    commitChange(home);
    expect(runHook(app, command, { ...options, event: 'PostToolUse' }).ran).toEqual([home.repo]);
  });
});

test('子への直接commitを拒否し、事前通過後に変わった内容だけ再検査する', async () => {
  await nestedFixture(async (home, app) => {
    const command = 'git -C repos/app commit -m x';
    await change(home);
    await change(app);
    git(app.repo, 'add', '-A');
    const options = { session: firstSession, call: 'direct' };
    const denied = runHook(home, command, { ...options, exit: 1 });
    expect(denied.ran).toEqual([app.repo]);
    expect(denyOutput(denied.stdout)).toContain(checkOutput);
    expect(runHook(home, command, options).ran).toEqual([app.repo]);
    git(app.repo, 'commit', '-m', 'x');
    expect(runHook(home, command, { ...options, event: 'PostToolUse' })).toEqual(noChecks);
    await change(app, 'second');
    git(app.repo, 'add', '-A');
    expect(runHook(home, command, options).ran).toEqual([app.repo]);
    git(app.repo, 'commit', '-m', 'y');
    await change(app, 'extra');
    expect(runHook(home, command, { ...options, event: 'PostToolUse' }).ran).toEqual([app.repo]);
  });
});

test('無効な子では直接commitも初見の事後イベントも検査・通知しない', async () => {
  await nestedFixture(async (home, app) => {
    await writeFile(join(app.repo, '.rein.json'), '{"commitHook":false}');
    const options = { session: firstSession, call: 'off', exit: 1 };
    const command = 'git -C repos/app commit';
    expect(runHook(home, command, options)).toEqual(noChecks);
    commitChange(app);
    expect(runHook(app, command, { ...options, event: 'PostToolUse' })).toEqual(noChecks);
  });
});

test('開始位置の記録がない事後は相対移動を繰り返さず、届いたcwdだけを調べる', async () => {
  await nestedFixture(async (home, app) => {
    const command = 'cd repos/app && ./release.sh';
    const options = { session: firstSession, call: 'original' };
    runHook(home, command, options);
    commitChange(home);
    commitChange(app);
    const post = { ...options, event: 'PostToolUse' };
    const missing = runHook(app, command, { ...post, call: 'unrelated' });
    expect(missing.ran).toEqual([app.repo]);
    expect(missing.stdout).toBe('');
    expect(runHook(app, command, post).ran).toEqual([home.repo]);
  });
});

test('HEADがあるのにreflogを読めない場合は変更なしと扱わない', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    beforeBash(f);
    git(f.repo, 'reflog', 'expire', '--expire=now', '--all');
    const result = afterBash(f);
    expect(result.ran).toEqual([]);
    expect(systemMessageOf(result.stdout)).toContain(f.repo);
    expect(result.stdout).toContain('判定できません');
  });
});

test('agyの結果に移動前の失敗と初見の子の案内を一度ずつ追加する', async () => {
  await nestedFixture(async (home, app) => {
    const command = './release.sh; cd repos/app; ./release.sh';
    runAgy(home, command);
    const sha = commitChange(home);
    commitChange(app);
    const after = runAgy(app, command, { event: 'PostToolUse', result: agyResult, exit: 1 });
    expect(after.ran).toEqual([home.repo]);
    const message = overwriteResultOf(after.stdout);
    expect(message).toStartWith(agyResult);
    expect(message).toContain(failureHeadline(home, [sha]));
    expect(message.split(app.repo)).toHaveLength(2);
  });
});

test('Git管理外への移動だけでcommitの未検査を通知しない', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    const options = { session: firstSession, call: 'outside' };
    const command = `cd "${f.signalsOutsideRepo}"`;
    expect(runHook(f, command, options)).toEqual(noChecks);
    expect(
      runHook(f, command, { ...options, cwd: f.signalsOutsideRepo, event: 'PostToolUse' }),
    ).toEqual(noChecks);
  });
});

test('reflogなしの通知は同じHEADで繰り返さず、HEADが変われば再通知する', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    git(f.repo, 'config', 'core.logAllRefUpdates', 'false');
    rmSync(join(f.repo, '.git/logs'), { recursive: true });
    const options = { session: firstSession, call: 'list' };
    runHook(f, 'ls', options);
    expect(afterBash(f, options).stdout).toContain('判定できません');
    runHook(f, 'ls', options);
    expect(afterBash(f, options)).toEqual(noChecks);
    commitChange(f);
    expect(afterBash(f, options).stdout).toContain('判定できません');
  });
});

test('開始記録がなくてもgit -Cの子を事後検査する', async () => {
  await nestedFixture(async (home, app) => {
    beforeBash(app);
    const sha = commitChange(app);
    const result = runHook(home, 'git -C repos/app commit', {
      event: 'PostToolUse',
      session: firstSession,
      call: 'missing',
      exit: 1,
    });
    expect(result.ran).toEqual([app.repo]);
    expect(result.stdout).toContain(sha.slice(0, 7));
  });
});

test('移動後に検査したcommitを未検査と断定しない', async () => {
  await nestedFixture(async (home, app) => {
    beforeBash(app);
    const command = 'cd repos/app; git commit';
    const options = { session: firstSession, call: 'uncertain' };
    runHook(home, command, options);
    commitChange(app);
    const result = runHook(app, command, { ...options, event: 'PostToolUse' });
    expect(result.ran).toEqual([app.repo]);
    expect(result.stdout).not.toContain('未検査');
  });
});

test('事前に空と確認したreflogの最初のcommitを一度だけ検査する', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    git(f.repo, 'reflog', 'expire', '--expire=now', '--all');
    expect(git(f.repo, 'reflog', 'show', 'HEAD')).toBe('');
    const command = './release.sh';
    const options = { session: firstSession, call: 'empty' };
    expect(runHook(f, command, options)).toEqual(noChecks);
    const sha = commitChange(f);
    const post = { ...options, event: 'PostToolUse', exit: 1 };
    const result = runHook(f, command, post);
    expect(result.ran).toEqual([f.repo]);
    expect(blockReason(result.stdout)).toContain(failureHeadline(f, [sha]));
    expect(runHook(f, command, post)).toEqual(noChecks);
  });
});

test('比較元だけが消えたら過去のcommitで拒否せず次の追跡を再開する', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    const old = commitChange(f);
    commitChange(f);
    beforeBash(f);
    git(f.repo, 'reflog', 'delete', 'HEAD@{0}');
    const result = afterBash(f, { exit: 1 });
    expect(result.ran).toEqual([]);
    expect(systemMessageOf(result.stdout)).toContain(f.repo);
    expect(result.stdout).toContain('判定できません');
    expect(result.stdout).toContain('check:feedback');
    expect(result.stdout).not.toContain(old.slice(0, 7));
    expect(afterBash(f)).toEqual(noChecks);
    beforeBash(f);
    const sha = commitChange(f);
    const next = afterBash(f, { exit: 1 });
    expect(next.ran).toEqual([f.repo]);
    expect(blockReason(next.stdout)).toContain(failureHeadline(f, [sha]));
    expect(next.stdout).not.toContain(old.slice(0, 7));
  });
});

test('reflogの読取失敗を空の比較元にせず、復旧後に古いcommitを検査しない', async () => {
  await fixture(feedbackPackage(''), async (f) => {
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    writeFileSync(
      join(f.signalsOutsideRepo, 'git'),
      `#!/bin/sh
if [ "$1" = reflog ]; then exit 1; fi
exec "${realGit}" "$@"
`,
      { mode: 0o755 },
    );
    const path = f.signalsOutsideRepo + ':' + process.env.PATH;
    beforeBash(f, unreadCommit, { path });
    const first = afterBash(f, { path });
    expect(first.stdout).toContain('判定できません');
    expect(afterBash(f, { path })).toEqual(noChecks);
    const recovered = afterBash(f, { exit: 1 });
    expect(recovered.ran).toEqual([]);
    expect(recovered.stdout).toContain('判定できません');
    expect(afterBash(f)).toEqual(noChecks);
  });
});

for (const host of ['claude', 'agy']) {
  test(`呼び出しIDなしで子に移動した後も子の失敗を通知する ${host}`, async () => {
    await nestedFixture(async (home, app) => {
      const command = 'cd repos/app && ./release.sh';
      function invoke(f: Fixture, event: string) {
        if (host === 'claude') {
          return runHook(f, command, { session: firstSession, call: null, event, exit: 1 });
        }
        const input = agyInput(f, command, { event, result: agyResult });
        return spawnHook(
          f,
          { ...input, toolCall: { ...input.toolCall, id: undefined } },
          { exit: 1 },
        );
      }
      expect(invoke(home, 'PreToolUse')).toEqual(noChecks);
      const sha = commitChange(app);
      const result = invoke(app, 'PostToolUse');
      expect(result.ran).toEqual([app.repo]);
      expect(result.stdout).toContain(failureHeadline(app, [sha]));
    });
  });
}

for (const action of ['./release.sh', 'git commit']) {
  test(`開始記録なしでHomeに届いた事後から追跡済みの子を検査する ${action}`, async () => {
    await nestedFixture(async (home, app) => {
      beforeBash(home);
      beforeBash(app);
      const sha = commitChange(app);
      const result = runHook(home, `cd repos/app && ${action}`, {
        session: firstSession,
        call: 'missing',
        event: 'PostToolUse',
        exit: 1,
      });
      expect(result.ran).toEqual([app.repo]);
      expect(blockReason(result.stdout)).toContain(failureHeadline(app, [sha]));
    });
  });
}

test('開始位置がなければ同名の孫を検査せず移動先の曖昧さを案内する', async () => {
  await nestedFixture(async (_home, app) => {
    const nested = { ...app, repo: join(app.repo, 'repos/app') };
    git(app.repo, 'clone', '--quiet', '.', nested.repo);
    beforeBash(nested);
    beforeBash(app);
    const other = commitChange(nested);
    const sha = commitChange(app);
    const result = runHook(app, 'cd repos/app && ./release.sh', {
      session: firstSession,
      call: null,
      event: 'PostToolUse',
      exit: 1,
    });
    expect(result.ran).toEqual([app.repo]);
    expect(result.stdout).toContain(sha.slice(0, 7));
    expect(result.stdout).not.toContain(other.slice(0, 7));
    expect(systemMessageOf(result.stdout)).toContain('check:feedback');
    expect(afterBash(nested).ran).toEqual([nested.repo]);
  });
});

test('開始位置がなく移動先を解決できなければ手動検査を案内し、移動だけなら通知しない', async () => {
  await nestedFixture(async (home, app) => {
    beforeBash(home);
    const post = { session: firstSession, call: 'missing', event: 'PostToolUse' };
    const result = runHook(home, 'cd missing && ./release.sh', post);
    expect(result.ran).toEqual([]);
    expect(systemMessageOf(result.stdout)).toContain('check:feedback');
    expect(runHook(app, 'cd repos/app', post)).toEqual(noChecks);
    expect(runHook(home, 'cd missing', post)).toEqual(noChecks);
    expect(runHook(home, 'cd missing', { ...post, cwd: home.signalsOutsideRepo })).toEqual(
      noChecks,
    );
  });
});

for (const call of ['paired', null]) {
  test(`子に移動して直接commitした同じ内容を${call === null ? 'IDなしなら再検査する' : '同じ呼び出しIDなら再検査しない'}`, async () => {
    await nestedFixture(async (home, app) => {
      await change(app);
      git(app.repo, 'add', '-A');
      const command = 'cd repos/app && git commit -m x';
      expect(beforeBash(home, command, { call }).ran).toEqual([app.repo]);
      git(app.repo, 'commit', '-m', 'x');
      const result = runHook(app, command, {
        call,
        session: firstSession,
        event: 'PostToolUse',
        exit: 1,
      });
      if (call === null) {
        expect(result.ran).toEqual([app.repo]);
        expect(blockReason(result.stdout)).toContain(checkOutput);
      } else {
        expect(result).toEqual(noChecks);
      }
    });
  });
}

for (const call of [null, 'missing', 'paired']) {
  for (const path of ['repos/app', '../lib', 'absolute']) {
    test(`移動後のgit -Cで指定した対象だけを検査する ${path} ${call}`, async () => {
      await nestedFixture(async (home, app) => {
        const sibling = path !== 'repos/app';
        const target = sibling ? { ...home, repo: join(home.repo, 'repos/lib') } : app;
        if (sibling) {
          git(home.repo, 'clone', '--quiet', '.', target.repo);
        }
        beforeBash(home, 'pwd');
        beforeBash(app, 'pwd');
        const move = sibling ? 'cd repos/app && ./gen.sh' : 'cd .';
        const command = `${move} && git -C ${path === 'absolute' ? JSON.stringify(target.repo) : path} commit -m probe`;
        await change(target);
        git(target.repo, 'add', '-A');
        const pre = beforeBash(home, command, { call: call === 'paired' ? call : null });
        expect(pre.ran).toEqual([target.repo]);
        const sha = commitChange(target);
        const post = { session: firstSession, call, event: 'PostToolUse', exit: 1 };
        const result = runHook(sibling ? app : home, command, post);
        expect(result.ran).toEqual([target.repo]);
        expect(blockReason(result.stdout)).toContain(failureHeadline(target, [sha]));
      });
    });
  }
}

test('command cd の移動先を事後に検査し、移動だけなら通知しない', async () => {
  await nestedFixture(async (home, app) => {
    beforeBash(home, 'pwd');
    const command = 'command cd repos/app && ./release.sh';
    expect(beforeBash(home, command, { call: null })).toEqual(noChecks);
    const sha = commitChange(app);
    const post = { session: firstSession, call: null, event: 'PostToolUse', exit: 1 };
    expect(runHook(app, 'command cd repos/app', post)).toEqual(noChecks);
    const result = runHook(app, command, post);
    expect(result.ran).toEqual([app.repo]);
    expect(blockReason(result.stdout)).toContain(failureHeadline(app, [sha]));
  });
});

test('cd . とgit -Cで事前合格した内容は事後に再検査しない', async () => {
  await nestedFixture(async (home, app) => {
    beforeBash(home, 'pwd');
    await change(app);
    git(app.repo, 'add', '-A');
    const command = 'cd . && git -C repos/app commit -m probe';
    expect(beforeBash(home, command).ran).toEqual([app.repo]);
    git(app.repo, 'commit', '-m', 'probe');
    expect(
      runHook(home, command, { session: firstSession, event: 'PostToolUse', exit: 1 }),
    ).toEqual(noChecks);
  });
});

test('移動済みでもgit -Cの対象を特定できなければ手動検査を案内する', async () => {
  await nestedFixture(async (_home, app) => {
    beforeBash(app, 'pwd');
    const result = runHook(app, 'cd repos/app && git -C "$TARGET" commit', {
      session: firstSession,
      event: 'PostToolUse',
    });
    expect(result.ran).toEqual([]);
    const message = systemMessageOf(result.stdout);
    expect(message).toContain('検査が漏れた可能性');
    expect(message).toContain('check:feedbackを手動で実行');
  });
});

for (const command of [
  'cd repos/app && OUT=$(./release.sh)',
  'cd repos/app && OUT="$(git commit -m p)"',
  'git -C repos/app commit && cd repos/app',
]) {
  test(`開始位置なしで移動先のcommitだけを通知する ${command}`, async () => {
    await nestedFixture(async (home, app) => {
      beforeBash(app, 'pwd');
      beforeBash(home, command);
      const sha = commitChange(app);
      const result = runHook(app, command, {
        session: firstSession,
        event: 'PostToolUse',
        exit: 1,
      });
      expect(result.ran).toEqual([app.repo]);
      expect(blockReason(result.stdout)).toContain(failureHeadline(app, [sha]));
    });
  });
}

for (const scenario of ['追跡済みで両方', '初見で両方', '初見でlibのみ']) {
  test(`IDなしで移動先とgit -Cのうちcommitした対象だけを各1回検査する ${scenario}`, async () => {
    await nestedFixture(async (home, app) => {
      const lib = { ...home, repo: join(home.repo, 'repos/lib') };
      git(home.repo, 'clone', '--quiet', '.', lib.repo);
      if (scenario === '追跡済みで両方') {
        beforeBash(app, 'pwd');
      }
      beforeBash(home, 'pwd');
      beforeBash(lib, 'pwd');
      const command = 'cd repos/app && ./release.sh && git -C ../lib commit';
      expect(beforeBash(home, command, { call: null }).ran).not.toContain(app.repo);
      const targets = scenario === '初見でlibのみ' ? [lib] : [app, lib];
      const headlines = targets.map((f) => failureHeadline(f, [commitChange(f)]));
      const result = runHook(app, command, {
        session: firstSession,
        call: null,
        event: 'PostToolUse',
        exit: 1,
      });
      expect(result.ran.toSorted()).toEqual(targets.map((f) => f.repo));
      const reason = blockReason(result.stdout);
      for (const headline of headlines) {
        expect(reason).toContain(headline);
      }
    });
  });
}

test('事後だけで移動先が初見ならgit -Cの検査に加えて移動先の手動検査を案内する', async () => {
  await nestedFixture(async (home, app) => {
    const lib = { ...home, repo: join(home.repo, 'repos/lib') };
    git(home.repo, 'clone', '--quiet', '.', lib.repo);
    beforeBash(lib, 'pwd');
    commitChange(app);
    commitChange(lib);
    const result = runHook(app, 'cd repos/app && ./release.sh && git -C ../lib commit', {
      session: firstSession,
      call: null,
      event: 'PostToolUse',
    });
    expect(result.ran).toEqual([lib.repo]);
    const message = systemMessageOf(result.stdout);
    expect(message).toContain(app.repo);
    expect(message).toContain('check:feedbackを手動で実行');
  });
});
