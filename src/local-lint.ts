import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gitText, resolveCommit } from './git.ts';
import { diagnose, targetOf } from './improve-diagnose.ts';
import {
  assertObject,
  existingText,
  isRecord,
  isStringArray,
  nonblank,
  readJson,
  readObject,
  sha256,
} from './values.ts';

function candidate(file: string) {
  const edits = readJson(file);
  assert(Array.isArray(edits) && edits.length === 1, '単一の規則差分が必要です');
  const edit: unknown = edits[0];
  assertObject(edit);
  const { path, after } = edit;
  assert(
    nonblank(path) && /^ast-grep\/rules\/[\w-]+\.ya?ml$/.test(path) && nonblank(after),
    'ast-grep/rulesの規則が必要です',
  );
  const config = Bun.YAML.parse(after);
  assertObject(config);
  const { id, severity, language } = config;
  assert(
    nonblank(id) &&
      /^[\w-]+$/.test(id) &&
      language === 'TypeScript' &&
      !('files' in config || 'ignores' in config),
    'パス条件のないTypeScript規則が必要です',
  );
  assert(severity === 'error' || severity === 'warning', 'severityはerrorかwarningが必要です');
  return { id, severity, path, after, before: edit.before, edits };
}

type Rule = ReturnType<typeof candidate>;

function matchesRuleId(doc: unknown, id: string) {
  if (!isRecord(doc) || !Object.hasOwn(doc, 'id')) {
    return false;
  }
  return typeof doc.id === 'string' ? doc.id === id : Object.is(doc.id, Bun.YAML.parse(id));
}

function checkOtherRules(directory: string, target: string, id: string) {
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.ya?ml$/.test(entry.name)) {
      continue;
    }
    const file = join(entry.parentPath, entry.name);
    if (file === target) {
      continue;
    }
    const data = Bun.YAML.parse(readFileSync(file, 'utf8'));
    for (const doc of Array.isArray(data) ? data : [data]) {
      assert(!matchesRuleId(doc, id), '規則ID ' + id + ' が別のファイルにもあります: ' + file);
    }
  }
}

function checkScanOutput(stderr: string, project: boolean, errors: number) {
  const lines = stderr.trim().split(/\r?\n/).filter(Boolean);
  if (
    lines[0] ===
      '[warn] postinstall script did not run; falling back to runtime binary resolution.' &&
    lines[1] === 'Enable postinstall to avoid the per-invocation overhead.'
  ) {
    lines.splice(0, 2);
  }
  if (project) {
    assert(
      lines.some((line) => /^sg: summary\|file: scannedFileCount=[1-9]\d*,/.test(line)),
      '既存コード未検査',
    );
    assert(
      lines.includes('sg: summary|rule: effectiveRuleCount=1,skippedRuleCount=0'),
      '規則未実行',
    );
  }
  for (const line of lines) {
    assert(
      (project && line.startsWith('sg: summary|')) ||
        (errors > 0 &&
          (line === 'Error: ' + errors + ' error(s) found in code.' ||
            line === 'Help: Scan succeeded and found error level diagnostics in the codebase.')),
      line,
    );
  }
}

function scan(root: string, rule: Rule, input?: string) {
  const args = ['scan', '--json=compact', '--inline-rules', rule.after];
  if (input === undefined) {
    args.push('--inspect=summary', '.');
  } else {
    args.push('--stdin');
  }
  const result = spawnSync(join(root, 'node_modules', '.bin', 'ast-grep'), args, {
    cwd: root,
    input,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  assert(
    !result.error && (result.status === 0 || result.status === 1),
    result.error?.message ?? 'ast-grep実行失敗: ' + result.stderr,
  );
  const data: unknown = JSON.parse(result.stdout);
  assert(Array.isArray(data), '診断結果がありません');
  const entries: unknown[] = data;
  const errors = rule.severity === 'error' ? entries.length : 0;
  assert(result.status === Number(errors > 0), '診断と終了コードが不一致');
  checkScanOutput(result.stderr, input === undefined, errors);
  for (const item of entries) {
    assert(
      isRecord(item) &&
        item.ruleId === rule.id &&
        item.severity === rule.severity &&
        nonblank(item.file),
      '規則またはファイルが不一致',
    );
  }
  return { entries, exit: result.status };
}

function coordinate(text: string) {
  const lines = text.split('\n');
  return { line: lines.length, column: (lines.at(-1) ?? '').length + 1 };
}

function diagnostic(item: unknown, code: Buffer, rule: string, path: string) {
  assert(
    isRecord(item) &&
      item.file === 'STDIN' &&
      isRecord(item.range) &&
      isRecord(item.range.byteOffset),
    '診断位置が不正です',
  );
  const { start, end } = item.range.byteOffset;
  assert(
    typeof start === 'number' &&
      typeof end === 'number' &&
      Number.isSafeInteger(start) &&
      Number.isSafeInteger(end) &&
      start >= 0 &&
      start < end &&
      end <= code.length &&
      code.subarray(start, end).toString() === item.text,
    '診断と入力が不一致',
  );
  return { rule, path, ...coordinate(code.subarray(0, start).toString()) };
}

function example(root: string, rule: Rule, value: unknown, valid = false) {
  assertObject(value);
  const self = valid && value.source === '自作';
  const revision = self && typeof value.code === 'string' ? sha256(value.code) : value.revision;
  assert(value.revision === undefined || revision === value.revision, '版が不一致');
  const target = targetOf('例', { ...value, revision }, valid);
  if (typeof target === 'string') {
    assert.fail(target);
  }
  const { path, start, end } = target;
  assert(path.endsWith('.ts') && path === value.path, 'TypeScriptの相対パスが必要です');
  if (!self) {
    assert(
      resolveCommit(root, target.revision, '例') === target.revision,
      '指定した版がコミットと不一致',
    );
  }
  const code = self
    ? value.code
    : gitText(root, ['cat-file', 'blob', target.revision + ':./' + path]);
  assert(
    nonblank(code) && !code.includes('\uFFFD') && (value.code === undefined || value.code === code),
    '入力と版が不一致',
  );
  const lines = code.split('\n');
  for (const point of [start, end]) {
    const line = lines[point.line - 1];
    assert(line !== undefined && point.column <= line.length + 1, '対象位置が入力の範囲外です');
  }
  const { entries, exit } = scan(root, rule, code);
  const bytes = Buffer.from(code);
  const diagnostics = entries.map((item) => diagnostic(item, bytes, rule.id, path));
  return {
    source: value.source,
    revision,
    path,
    start,
    end,
    reason: value.reason,
    rule: rule.id,
    command: 'ast-grep scan --json=compact --inline-rules <規則> --stdin',
    configSha256: sha256(rule.after),
    status: 'ok',
    exit,
    diagnostics,
  };
}

export function localLint(
  root: string,
  count: string,
  items: string,
  file: string,
  approve?: string,
) {
  const config = readFileSync(join(root, 'sgconfig.yml'), 'utf8');
  const project = Bun.YAML.parse(config);
  assert(
    isRecord(project) &&
      isStringArray(project.ruleDirs) &&
      project.ruleDirs.includes('ast-grep/rules'),
    'ast-grep/rulesが未接続です',
  );
  if (Object.hasOwn(project, 'languageGlobs')) {
    return {
      report:
        '保留（sgconfig.yml に languageGlobs があるため、例と既存ファイルを同じ言語で検査できるか確認できません）',
      approval: undefined,
    };
  }
  const rule = candidate(file);
  assert(
    (existingText(join(root, rule.path)) ?? null) === rule.before && rule.before !== rule.after,
    '規則の変更前の版が不一致',
  );
  const source = readObject(count);
  const plan = readObject(items);
  assert(
    plan.rule === rule.id && Array.isArray(plan.prs) && Array.isArray(plan.valid),
    '規則IDとprs、validを確認してください',
  );
  const prs = plan.prs.map((pair: unknown) => {
    assertObject(pair);
    return {
      pr: pair.pr,
      before: example(root, rule, pair.before),
      after: example(root, rule, pair.after),
    };
  });
  const valid = plan.valid.map((item: unknown) => example(root, rule, item, true));
  const measured = scan(root, rule);
  const existing = measured.entries.length;
  const evidence = {
    issue: plan.issue,
    rule: rule.id,
    prs,
    valid,
    existing,
    existingExit: measured.exit,
  };
  const result = diagnose(source, evidence);
  const approval = sha256(JSON.stringify([source, rule.edits, config, evidence]));
  if (result.severity && result.severity !== rule.severity) {
    return {
      report:
        '保留（既存 ' +
        existing +
        '件。severityを' +
        result.severity +
        'にして再検証してください）',
      evidence,
      approval: undefined,
      change: rule.edits,
    };
  }
  if (result.severity && approve !== undefined) {
    assert(approve === approval, '検証結果が変わりました。適用を保留します');
    for (const dir of project.ruleDirs) {
      checkOtherRules(resolve(root, dir), join(root, rule.path), rule.id);
    }
  }
  return {
    ...result,
    evidence,
    change: rule.edits,
    approval: result.severity ? approval : undefined,
  };
}
