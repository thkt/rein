// 生成元: thkt/rein scripts/build.ts。直接編集せず、正本を変更して再生成してください
import { spawnSync as spawnSync2 } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync as existsSync4,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync as readFileSync2,
  readlinkSync,
  realpathSync as realpathSync2,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname as dirname2, join as join3 } from "node:path";
import { execFile, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function assertObject(value) {
  assert(isRecord(value), "オブジェクトが必要です");
}
function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}
function tryRead(read) {
  try {
    return read();
  } catch {
    return;
  }
}
function readObject(path) {
  const value = readJson(path);
  assertObject(value);
  return value;
}
function optionalObject(path) {
  return tryRead(() => readObject(path));
}
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
var bufferLimit = 64 * 1024 * 1024;
var gitError = (args, stderr) => new Error(`git ${args.join(" ")} failed: ${stderr}`);
function gitSync(cwd, args, env) {
  return spawnSync("git", args, { cwd, encoding: "utf8", env, maxBuffer: bufferLimit });
}
function gitText(cwd, args) {
  const result = gitSync(cwd, args);
  if (result.error !== undefined) {
    throw gitError(args, result.error.message);
  }
  if (result.status !== 0) {
    throw gitError(args, result.stderr);
  }
  return result.stdout;
}
function gitOutput(root, args, env) {
  const result = gitSync(root, args, env);
  return result.status === 0 && result.error === undefined ? result.stdout.trim() : undefined;
}
import assert2 from "node:assert/strict";
import { existsSync as existsSync3, readdirSync, realpathSync } from "node:fs";
import { join as join2, relative as relative2, sep as sep2 } from "node:path";
var packageManagers = ["bun", "npm", "pnpm"];
var installedDirectory = "scripts/rein";
var runtimePath = `${installedDirectory}/runtime.mjs`;
var recorderPath = `${installedDirectory}/record-modules.ts`;
var improveTestsPath = `${installedDirectory}/improve-tests.md`;
var improveLintPath = `${installedDirectory}/improve-lint.md`;
var mutationPreloadPath = `${installedDirectory}/mutation-preload.ts`;
import { existsSync as existsSync2 } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
var names = {
  bun: "bun.lock",
  npm: "package-lock.json",
  yarn: "yarn.lock",
  pnpm: "pnpm-lock.yaml"
};
var lockfileNames = packageManagers.map((manager) => names[manager]);
function nearestLockfiles(root, top, ancestor) {
  for (let directory = root;; directory = dirname(directory)) {
    const files = Object.entries(names).flatMap(([manager, name]) => {
      const absolute = join(directory, name);
      const path = relative(root, absolute).split(sep).join("/");
      const found = directory !== root && ancestor ? ancestor(manager, path) : existsSync2(absolute);
      return found ? [{ manager, path }] : [];
    });
    if (files.length || directory === top || !directory.startsWith(top + sep)) {
      return { directory, files };
    }
  }
}
var rejectedManager = (reason) => ({ packageManager: null, reason });
function detectPackageManager(root, top, localDeclaration) {
  let declared = localDeclaration;
  const { directory, files } = nearestLockfiles(root, typeof declared === "string" ? root : top);
  let source = "package.json";
  let where = "";
  let inherited;
  if (directory !== root && files.length) {
    const local = relative2(root, directory).split(sep2).join("/");
    source = local + "/package.json";
    const manifest = join2(directory, "package.json");
    declared = undefined;
    if (existsSync3(manifest)) {
      try {
        declared = readObject(manifest).packageManager;
      } catch (error) {
        assert2.fail(`${source}を読めません: ${errorMessage(error)}`);
      }
    }
    where = `（${local}で判定）`;
    inherited = { lockfiles: files.map((file) => file.path), declared };
  }
  const names = files.map((file) => file.manager);
  if (typeof declared === "string") {
    const name = declared.split("@")[0];
    if (name === undefined || name === "") {
      return rejectedManager(`${source}のpackageManagerの値「${declared}」からpackage managerを読み取れません`);
    }
    names.unshift(name);
  }
  const [hint, ...others] = new Set(names);
  if (hint === undefined) {
    return rejectedManager("package managerを判定できません。package.jsonのpackageManagerかlockfileが必要です");
  }
  if (others.length > 0) {
    return rejectedManager(`package managerの指定が競合しています: ${[hint, ...others].join(", ")}${where}`);
  }
  const packageManager = packageManagers.find((manager) => manager === hint);
  return packageManager === undefined ? rejectedManager(`${hint}には対応していません。対応するのは${packageManagers.join("・")}です${where}`) : { packageManager, inherited };
}
function packageScripts(root) {
  const pkg = optionalObject(join2(root, "package.json"));
  return isRecord(pkg?.scripts) ? pkg.scripts : {};
}
var configName = ".rein.json";
var outputLimit = 64 * 1024 * 1024;
var keptHeadLength = 2000;
var keptTailLength = 8000;
var reasonOutputLimit = keptHeadLength + keptTailLength;
function invokesGitCommit(command) {
  const pending = [];
  for (const line of command.split(`
`)) {
    if (pending.length > 0) {
      if (line.replace(/^\t+/, "") === pending[0]) {
        pending.shift();
      }
      continue;
    }
    const commits = line.split(/&&|\|\||[;|]/).some((segment) => /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*git\s+commit(?:\s|$)/.test(segment.trim()));
    if (commits) {
      return true;
    }
    for (const match of line.matchAll(/(?<!<)<<-?\s*(['"]?)([^\s'"<>;&|()]+)\1/g)) {
      pending.push(String(match[2]));
    }
  }
  return false;
}
function targetDirectories(top) {
  const listed = gitOutput(top, [
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "-z",
    "--",
    configName,
    `*/${configName}`
  ]);
  const configs = [...new Set((listed ?? "").split("\x00"))].filter((path) => path.endsWith(configName) && existsSync4(join3(top, path)));
  return configs.map((path) => dirname2(path)).filter((directory) => typeof packageScripts(join3(top, directory))["check:feedback"] === "string").toSorted();
}
function hasStatus(top, directory) {
  const status = gitOutput(top, ["status", "--porcelain", "--", directory], {
    ...process.env,
    GIT_LITERAL_PATHSPECS: "1"
  });
  return status !== "";
}
function hookEnabled(top, directory) {
  const config = optionalObject(join3(top, directory, configName));
  return config?.commitHook !== false;
}
function shouldCheck(top, directory) {
  return hasStatus(top, directory) && hookEnabled(top, directory);
}
function shortenedOutput(output, root, manager) {
  if (output.length <= reasonOutputLimit) {
    return output;
  }
  const omitted = output.length - reasonOutputLimit;
  const omission = `[check:feedbackの出力のうち、途中の${omitted}文字を省きました。全体は${root}で${manager} run check:feedbackを実行すると見られます]`;
  return [output.slice(0, keptHeadLength), omission, output.slice(-keptTailLength)].join(`
`);
}
function checkDirectory(top, directory, failures, notices) {
  const skip = (reason) => {
    notices.push(`rein commit hook: ${directory}のcheck:feedbackを実行しません: ${reason}`);
    return false;
  };
  const root = join3(top, directory);
  const pkg = optionalObject(join3(root, "package.json"));
  let detected;
  try {
    detected = detectPackageManager(root, top, pkg?.packageManager);
  } catch (error) {
    return skip(errorMessage(error));
  }
  if (detected.packageManager === null) {
    return skip(detected.reason);
  }
  const manager = detected.packageManager;
  const result = spawnSync2(manager, ["run", "check:feedback"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: outputLimit
  });
  if (result.error !== undefined && "code" in result.error && result.error.code === "ENOENT") {
    return skip(`${manager}を起動できません: ${result.error.message}`);
  }
  if (result.status === 0) {
    return true;
  }
  const output = [result.stdout, result.stderr, result.error?.message].filter((part) => typeof part === "string" && part.length > 0).join(`
`);
  failures.push(`${directory}: check:feedbackが失敗しました
${shortenedOutput(output, root, manager)}`);
  return false;
}
function isEntry(value) {
  return isRecord(value) && typeof value.sha === "string" && typeof value.selector === "string" && typeof value.action === "string";
}
function reflogEntries(top) {
  const listed = gitOutput(top, [
    "reflog",
    "show",
    "--date=raw",
    "--format=%H%x00%gd%x00%gs",
    "HEAD",
    "--"
  ]);
  if (listed === undefined || listed === "") {
    return [];
  }
  return listed.split(`
`).filter((line) => line !== "").map((line) => {
    const [sha = "", selector = "", action = ""] = line.split("\x00");
    return { sha, selector, action };
  }).toReversed();
}
function entriesAfter(remembered, entries) {
  const index = remembered === null ? -1 : entries.findIndex((entry) => entry.sha === remembered.sha && entry.selector === remembered.selector && entry.action === remembered.action);
  return entries.slice(index + 1);
}
function isCommitEntry(entry) {
  return entry.action.startsWith("commit:") || entry.action.startsWith("commit (");
}
function stateFile(session, top, kind) {
  const key = createHash("sha256").update(JSON.stringify([session, top, kind])).digest("hex");
  return join3(tmpdir(), "rein-commit-hook", key);
}
function writeState(path, text, replace) {
  mkdirSync(dirname2(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, text);
  try {
    if (replace) {
      renameSync(temporary, path);
      return true;
    }
    linkSync(temporary, path);
    return true;
  } catch (error) {
    if (isRecord(error) && error.code === "EEXIST") {
      return false;
    }
    throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
}
function cursorText(entries) {
  return JSON.stringify({ entry: entries.at(-1) ?? null });
}
function readCursor(path) {
  const stored = tryRead(() => readJson(path));
  if (!isRecord(stored) || !(stored.entry === null || isEntry(stored.entry))) {
    return;
  }
  return { entry: stored.entry };
}
function guarded(notices, action) {
  try {
    return action();
  } catch (error) {
    notices.push(`rein commit hook: commitの後の検査を準備できません: ${errorMessage(error)}`);
    return;
  }
}
function prepareCursor(session, top, notices) {
  const prepared = guarded(notices, () => {
    const path = stateFile(session, top, "cursor");
    if (existsSync4(path)) {
      return true;
    }
    const created = writeState(path, cursorText(reflogEntries(top)), false);
    const logging = gitOutput(top, ["config", "--type=bool", "--get", "core.logAllRefUpdates"]);
    if (created && logging === "false") {
      notices.push("rein commit hook: core.logAllRefUpdatesがfalseのため、commitの後の検査はこのrepoのcommitを見つけられないことがあります");
    }
    return true;
  });
  return prepared === true;
}
function fingerprint(top) {
  const listed = gitText(top, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
  const paths = [...new Set(listed.split("\x00"))].filter((path) => path !== "").toSorted();
  const hash = createHash("sha256");
  for (const path of paths) {
    const full = join3(top, path);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink() === true) {
      hash.update(JSON.stringify([path, "link", readlinkSync(full)]));
    } else if (stat?.isFile() === true) {
      const content = createHash("sha256").update(readFileSync2(full)).digest("hex");
      hash.update(JSON.stringify([path, "file", content]));
    }
  }
  return hash.digest("hex");
}
function worktreeOf(cwd) {
  const found = gitOutput(cwd, ["rev-parse", "--show-toplevel"]);
  return found !== undefined && found !== "" ? realpathSync2(found) : undefined;
}
function checkBeforeCommit(top, directories, session, failures, notices) {
  const checking = directories.filter((directory) => shouldCheck(top, directory));
  const print = session !== undefined && checking.length > 0 ? guarded(notices, () => fingerprint(top)) : undefined;
  for (const directory of checking) {
    const passed = checkDirectory(top, directory, failures, notices);
    if (passed && session !== undefined && print !== undefined) {
      guarded(notices, () => writeState(stateFile(session, top, `print:${directory}`), print, true));
    }
  }
}
function denyReason({ failures, notices }) {
  return [...failures, ...notices.length ? [notices.join(`
`)] : []].join(`

`);
}
function beforeBash(command, cwd, session) {
  const commits = typeof command === "string" && invokesGitCommit(command);
  if (!commits && session === undefined) {
    return;
  }
  const top = worktreeOf(cwd);
  if (top === undefined) {
    return;
  }
  const directories = targetDirectories(top);
  if (directories.length === 0) {
    return;
  }
  const notices = [];
  const tracked = session !== undefined && prepareCursor(session, top, notices);
  const failures = [];
  if (commits) {
    checkBeforeCommit(top, directories, tracked ? session : undefined, failures, notices);
  }
  return { failures, notices };
}
function newCommits(session, top) {
  const path = stateFile(session, top, "cursor");
  const cursor = readCursor(path);
  const entries = reflogEntries(top);
  if (cursor === undefined) {
    writeState(path, cursorText(entries), existsSync4(path));
    return [];
  }
  const added = entriesAfter(cursor.entry, entries);
  if (added.length === 0) {
    return [];
  }
  writeState(path, cursorText(entries), true);
  return added.filter(isCommitEntry);
}
function changedPaths(top, commits) {
  const paths = new Set;
  for (const sha of new Set(commits.map((commit) => commit.sha))) {
    const parent = gitOutput(top, ["rev-parse", "--verify", "--quiet", `${sha}^1`]);
    const listed = parent !== undefined && parent !== "" ? gitText(top, ["diff", "--name-only", "--no-renames", "--no-relative", "-z", parent, sha]) : gitText(top, ["diff-tree", "-r", "--root", "--no-commit-id", "--name-only", "-z", sha]);
    for (const path of listed.split("\x00")) {
      if (path !== "") {
        paths.add(path);
      }
    }
  }
  return paths;
}
function touches(paths, directory) {
  return directory === "." ? paths.size > 0 : [...paths].some((path) => path.startsWith(`${directory}/`));
}
function checkAfterCommit(session, top, directories, commits, failures, notices) {
  const touched = tryRead(() => changedPaths(top, commits));
  const candidates = directories.filter((directory) => hookEnabled(top, directory) && (touched === undefined || touches(touched, directory) || hasStatus(top, directory)));
  if (candidates.length === 0) {
    return;
  }
  const print = guarded(notices, () => fingerprint(top));
  for (const directory of candidates) {
    const kept = tryRead(() => readFileSync2(stateFile(session, top, `print:${directory}`), "utf8"));
    if (print === undefined || kept !== print) {
      checkDirectory(top, directory, failures, notices);
    }
  }
}
function blockReason({ top, commits, failures, notices }) {
  const shas = [...new Set(commits.map((commit) => commit.sha.slice(0, 7)))].join(",");
  const headline = `rein commit hook: 次のcommitの後の作業ディレクトリで、check:feedbackが失敗しました: ${shas}（${top}）`;
  const reason = [
    `${headline}
${failures.join(`

`)}`,
    ...notices.length ? [notices.join(`
`)] : []
  ];
  return reason.join(`

`);
}
function afterBash(cwd, session) {
  if (session === undefined) {
    return;
  }
  const top = worktreeOf(cwd);
  if (top === undefined) {
    return;
  }
  const directories = targetDirectories(top);
  if (directories.length === 0) {
    return;
  }
  const notices = [];
  const failures = [];
  const commits = guarded(notices, () => newCommits(session, top)) ?? [];
  if (commits.length > 0) {
    checkAfterCommit(session, top, directories, commits, failures, notices);
  }
  return { top, commits, failures, notices };
}
function readInput(input) {
  const cwd = typeof input.cwd === "string" ? input.cwd : undefined;
  if (isRecord(input.toolCall)) {
    const session = typeof input.conversationId === "string" ? input.conversationId : undefined;
    if (input.hookEventName === "PostToolUse") {
      const result = typeof input.result === "string" ? input.result : undefined;
      return { host: "agy", layer: "back", session, cwd, result };
    }
    const command = isRecord(input.toolCall.args) ? input.toolCall.args.CommandLine : undefined;
    return { host: "agy", layer: "front", command, session, cwd };
  }
  const session = typeof input.session_id === "string" ? input.session_id : undefined;
  const event = input.hook_event_name;
  if (event === "PostToolUse" || event === "PostToolUseFailure") {
    return { host: "claude", layer: "back", session, cwd };
  }
  const command = isRecord(input.tool_input) ? input.tool_input.command : undefined;
  return { host: "claude", layer: "front", command, session, cwd };
}
function claudeFront(found) {
  if (found === undefined) {
    return "";
  }
  const notice = found.notices.join(`
`);
  const messages = found.notices.length ? { systemMessage: notice } : {};
  if (found.failures.length) {
    const hookSpecificOutput = {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: denyReason(found)
    };
    return `${JSON.stringify({ ...messages, hookSpecificOutput })}
`;
  }
  if (found.notices.length) {
    const hookSpecificOutput = { hookEventName: "PreToolUse", additionalContext: notice };
    return `${JSON.stringify({ ...messages, hookSpecificOutput })}
`;
  }
  return "";
}
function claudeBack(found) {
  if (found === undefined) {
    return "";
  }
  const messages = found.notices.length ? { systemMessage: found.notices.join(`
`) } : {};
  if (found.failures.length) {
    return `${JSON.stringify({ decision: "block", reason: blockReason(found), ...messages })}
`;
  }
  if (found.notices.length) {
    return `${JSON.stringify(messages)}
`;
  }
  return "";
}
function agyFront(found) {
  if (found === undefined) {
    return "";
  }
  if (found.failures.length) {
    return `${JSON.stringify({ decision: "deny", reason: denyReason(found) })}
`;
  }
  return "";
}
function agyBack(found, result) {
  if (found === undefined) {
    return `{}
`;
  }
  if (found.failures.length) {
    const reason = blockReason(found);
    const text = result === undefined ? reason : `${result}

${reason}`;
    return `${JSON.stringify({ overwriteResult: text })}
`;
  }
  if (found.notices.length) {
    if (result === undefined) {
      return `{}
`;
    }
    return `${JSON.stringify({ overwriteResult: `${result}

${found.notices.join(`
`)}` })}
`;
  }
  return `{}
`;
}
function main() {
  const input = optionalObject(0);
  if (input === undefined) {
    return;
  }
  const hook = readInput(input);
  const cwd = hook.cwd ?? process.cwd();
  let output;
  if (hook.layer === "front") {
    const found = beforeBash(hook.command, cwd, hook.session);
    output = hook.host === "agy" ? agyFront(found) : claudeFront(found);
  } else {
    const found = afterBash(cwd, hook.session);
    output = hook.host === "agy" ? agyBack(found, hook.result) : claudeBack(found);
  }
  process.stdout.write(output);
}
main();
