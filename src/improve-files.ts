import type { PackageManager } from './installed.ts';
import { canReplace, keepEdits, reverseEdit } from './edit-policy.ts';
import assert from 'node:assert/strict';
import {
  realpathSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  openSync,
  closeSync,
} from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { matchesAny, readConfig, mutantsRecordFile } from './config.ts';
import {
  assertRepoRelativePath,
  assertObject,
  isRecord,
  nonblank,
  readJson,
  errorMessage,
} from './values.ts';

function contents(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) {
    return null;
  }
  assert(stat.isFile() && stat.nlink === 1, `通常のファイルだけを変更できます: ${path}`);
  const bytes = readFileSync(path);
  const text = bytes.toString('utf8');
  assert(Buffer.from(text).equals(bytes), `UTF-8のファイルが必要です: ${path}`);
  return text;
}

export function replace(
  path: string,
  before: string | null,
  after: string | null,
  mode?: number,
  expectedMode?: number,
) {
  const lock = path + '.rein-lock';
  const originalMode = mode ?? lstatSync(path, { throwIfNoEntry: false })?.mode;
  const fd = openSync(lock, 'wx', 0o600);
  let moved = false;
  try {
    if (after !== null) {
      writeFileSync(fd, after);
      if (originalMode !== undefined) {
        fchmodSync(fd, originalMode & 0o777);
      }
    }
    assert(canReplace(contents(path), before), `実行中にファイルが変わりました: ${path}`);
    if (expectedMode !== undefined) {
      assert(
        lstatSync(path).mode === expectedMode,
        '実行中にファイルの権限が変わりました: ' + path,
      );
    }
    if (after === null) {
      rmSync(path);
      return undefined;
    }
    const appliedMode = fstatSync(fd).mode;
    renameSync(lock, path);
    moved = true;
    return appliedMode;
  } finally {
    closeSync(fd);
    if (!moved) {
      rmSync(lock, { force: true });
    }
  }
}

export function acceptMutation(root: string, key: string, reason: string) {
  const path = join(root, mutantsRecordFile);
  const before = contents(path);
  const records: unknown = JSON.parse(before ?? '{}');
  assert(isRecord(records), `${mutantsRecordFile}の形式が不正です`);
  for (const [name, entry] of Object.entries(records)) {
    assert(isRecord(entry) && typeof entry.reason === 'string', `記録の理由を読めません: ${name}`);
  }
  if (Object.hasOwn(records, key)) {
    const previous = records[key];
    assert(isRecord(previous) && previous.reason === reason, `別の理由で記録されています: ${key}`);
    return { added: false };
  }
  const prefix = before?.trimEnd().slice(0, -1).trimEnd() ?? '{';
  const separator = Object.keys(records).length ? ',' : '';
  replace(
    path,
    before,
    `${prefix}${separator}\n  ${JSON.stringify(key)}: ${JSON.stringify({ reason })}\n}\n`,
  );
  return { added: true };
}

const lintFile =
  /(?:^|\/)(?:\.(?:oxlint|eslint)rc(?:\.[\w]+)?|(?:eslint|oxlint)\.config\.[\w]+|biome\.jsonc?|sgconfig\.ya?ml)$|(?:^|\/)(?:ast-grep|rules|rule-tests)\/.+\.ya?ml$/;

function checkLocation(path: string) {
  assert(realpathSync(dirname(path)) === dirname(path), `リンク先には書き込めません: ${path}`);
}

function plannedEdits(root: string, kind: 'tests' | 'lint', file: string) {
  const edits = readJson(file);
  assert(Array.isArray(edits) && edits.length > 0, '空でない差分の配列が必要です');
  const globs = kind === 'tests' ? readConfig(root).testGlobs : undefined;
  const paths = new Set<string>();
  return edits.map((edit: unknown) => {
    assertObject(edit);
    const { path, before, after } = edit;
    assert(
      nonblank(path) && posix.normalize(path) === path && !paths.has(path),
      '差分のパスが不正か重複しています',
    );
    paths.add(path);
    assertRepoRelativePath(path);
    assert(
      !/(^|\/)(\.git|\.github|node_modules)(\/|$)/i.test(path),
      `変更できないパスです: ${path}`,
    );
    assert(
      globs ? matchesAny(path, globs) && after !== null : lintFile.test(path),
      `対象外の変更です: ${path}`,
    );
    assert(
      (before === null || typeof before === 'string') &&
        (after === null || typeof after === 'string') &&
        before !== after,
      'beforeとafterには変更前後の全文か不在を表すnullが必要です',
    );
    const target = join(root, path);
    checkLocation(target);
    assert(contents(target) === before, `変更前の内容が一致しません: ${path}`);
    return {
      path,
      target,
      before,
      after,
      mode: lstatSync(target, { throwIfNoEntry: false })?.mode,
    };
  });
}

type Applied = ReturnType<typeof plannedEdits>[number] & { appliedMode: number | undefined };

export function checkApplied(edits: Applied[]) {
  for (const { target, after, appliedMode } of edits) {
    checkLocation(target);
    assert(contents(target) === after, '検査中にファイルが変わりました: ' + target);
    assert(
      lstatSync(target, { throwIfNoEntry: false })?.mode === appliedMode,
      '検査中にファイルの権限が変わりました: ' + target,
    );
  }
}

function restore(edits: Applied[]) {
  const conflicts = [];
  for (const { target, before, after, mode, appliedMode } of edits.reverse()) {
    try {
      checkLocation(target);
      const { expected, replacement } = reverseEdit(before, after);
      replace(target, expected, replacement, mode, appliedMode);
    } catch (error) {
      conflicts.push(errorMessage(error));
    }
  }
  assert(conflicts.length === 0, `復元できない変更があります: ${conflicts.join('、')}`);
}

export async function withEdits<T>(
  root: string,
  kind: 'tests' | 'lint',
  file: string | undefined,
  check: (edits: Applied[]) => Promise<T>,
) {
  if (file === undefined) {
    return check([]);
  }
  const edits = plannedEdits(root, kind, file);
  const applied: Applied[] = [];
  let keep = false;
  try {
    for (const edit of edits) {
      checkLocation(edit.target);
      const appliedMode = replace(edit.target, edit.before, edit.after, edit.mode, edit.mode);
      applied.push({ ...edit, appliedMode });
    }
    const result = await check(applied);
    checkApplied(applied);
    keep = keepEdits(process.exitCode);
    return result;
  } finally {
    if (!keep) {
      restore(applied);
    }
  }
}

export type Target = { root: string; top: string; manager: PackageManager };

export function fileOutsideCheckout({ root, top }: Target, bodyFile: string, option: string) {
  const body = realpathSync(resolve(root, bodyFile));
  assert(
    relative(top, body).startsWith('..' + sep),
    `${option}はcheckoutの外に置いてください: ${bodyFile}`,
  );
  return body;
}
