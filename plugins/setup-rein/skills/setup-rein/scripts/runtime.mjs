export const reinVersion = '0.7.1';
import assert2 from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { posix, resolve } from "node:path";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function assertObject(value) {
  assert(isRecord(value), "オブジェクトが必要です");
}
function nonblank(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function isStringArray(value) {
  return Array.isArray(value) && value.every(nonblank);
}
function assertStringArray(value, source) {
  assert(isStringArray(value), `${source}は空でない文字列の配列で指定してください`);
}
function assertRepoRelativePath(path) {
  assert(!isAbsolute(path) && !path.split("/").includes("..") && !path.startsWith("./") && !path.includes("\\"), `repo相対パスが必要です: ${path}`);
}
function nearestFile(root, name, top) {
  for (let directory = root;; directory = dirname(directory)) {
    const path = join(directory, name);
    if (existsSync(path)) {
      return path;
    }
    if (directory === top || directory === dirname(directory)) {
      return;
    }
  }
}
function existingText(path) {
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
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
function stringRecord(value) {
  assertObject(value);
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    assert(typeof item === "string", `${key}は文字列で指定してください`);
    result[key] = item;
  }
  return result;
}
function* optionValues(args, ...names) {
  for (const [index, arg] of args.entries()) {
    const equals = arg.indexOf("=");
    const name = equals < 0 ? arg : arg.slice(0, equals);
    if (names.includes(name)) {
      yield { name, value: equals < 0 ? args[index + 1] : arg.slice(equals + 1) };
    }
  }
}
function shellQuote(argument) {
  return /^[\w./-]+$/.test(argument) ? argument : `'${argument.replaceAll("'", "'\\''")}'`;
}
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
function hasErrorCode(error, code) {
  return error instanceof Error && "code" in error && error.code === code;
}
function sha256(body) {
  return createHash("sha256").update(body).digest("hex");
}
function parseVersion(text) {
  return /^(\d+)\.(\d+)\.(\d+)/.exec(text ?? "")?.slice(1).map(Number);
}
function versionAtLeast(version, minimum) {
  const [actual, required] = [parseVersion(version), parseVersion(minimum)];
  if (!actual || !required) {
    return false;
  }
  for (const [index, part] of required.entries()) {
    const found = actual[index] ?? 0;
    if (found !== part) {
      return found > part;
    }
  }
  return true;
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
function resolveCommit(root, ref, diagnosticSubject) {
  const unreadable = `${diagnosticSubject}をGitのcommitとして読めません: ${ref}`;
  const gitReadsAsOption = ref.startsWith("-");
  assert2(!gitReadsAsOption, unreadable);
  const objectIdOf = (revision) => {
    const result = gitSync(root, ["rev-parse", "--verify", revision]);
    const objectId = result.status === 0 ? result.stdout.trim() : "";
    const isObjectIdAlone = /^[0-9a-f]{40,64}$/.test(objectId);
    if (!isObjectIdAlone) {
      const reason = result.error?.message ?? result.stderr.trim();
      assert2.fail(reason ? `${unreadable}（${reason}）` : unreadable);
    }
    return objectId;
  };
  return objectIdOf(`${objectIdOf(ref)}^{commit}`);
}
function defaultBase(root) {
  const verified = (ref) => gitOutput(root, ["rev-parse", "--verify", "--quiet", ref]);
  const remoteHead = gitOutput(root, [
    "symbolic-ref",
    "--quiet",
    "--short",
    "refs/remotes/origin/HEAD"
  ]);
  if (remoteHead !== undefined && remoteHead !== "") {
    const commit = verified(`refs/remotes/${remoteHead}`);
    return commit !== undefined && commit !== "" ? { base: remoteHead, commit } : { base: null, reason: `origin/HEADの指す先の${remoteHead}がありません` };
  }
  for (const [prefix, label] of [
    ["refs/remotes/origin/", "origin/"],
    ["refs/heads/", ""]
  ]) {
    const found = ["main", "master"].flatMap((name) => {
      const commit = verified(`${prefix}${name}`);
      return commit !== undefined && commit !== "" ? [{ base: `${label}${name}`, commit }] : [];
    });
    if (found.length === 1 && found[0]) {
      return found[0];
    }
    if (found.length > 1) {
      return { base: null, reason: `${label}mainと${label}masterの両方があります` };
    }
  }
  return { base: null, reason: "origin/HEADがなく、mainもmasterもありません" };
}

class NoMergeBase extends Error {
}
function git(root, args) {
  const options = { cwd: root, encoding: "utf8", maxBuffer: bufferLimit };
  return new Promise((done, fail) => {
    execFile("git", args, options, (error, stdout, stderr) => {
      if (error) {
        fail(gitError(args, stderr));
      } else {
        done(stdout);
      }
    });
  });
}
function mergeBase(root, base) {
  const commit = typeof base === "string" ? base : base.commit;
  return git(root, ["merge-base", commit, "HEAD"]).catch((error) => {
    if (typeof base !== "string") {
      assert2.fail(`${base.diagnosticSubject}とHEADの分岐点を求められません: ${base.ref}（${errorMessage(error)}）`);
    }
    throw new NoMergeBase(errorMessage(error));
  });
}
function nulSeparated(text) {
  return text.split("\x00").filter((path) => path !== "");
}
function prefixOf(root) {
  return git(root, ["rev-parse", "--show-prefix"]).then((prefix) => prefix.trim());
}
var wholeTree = ["--full-name", "-z", "--", ":/"];
function untrackedPaths(root, scope) {
  return git(root, ["ls-files", "--others", "--exclude-standard", ...scope]).then(nulSeparated);
}
async function isUntracked(root, path) {
  return (await untrackedPaths(root, ["-z", "--", path])).length > 0;
}
function outsideRoot(prefix, paths) {
  return paths.filter((path) => !path.startsWith(prefix)).map((path) => posix.relative(prefix, path));
}
async function trackedChanges(root, base, mode) {
  const [merged, untracked, prefix] = await Promise.all([
    mergeBase(root, base),
    untrackedPaths(root, mode === "status" ? wholeTree : ["-z"]),
    prefixOf(root)
  ]);
  const mergeBaseCommit = merged.trim();
  const fields = await git(root, [
    "diff",
    mode === "status" ? "--name-status" : "--name-only",
    "--no-renames",
    "--no-relative",
    ...mode === "existing" ? ["--diff-filter=d"] : [],
    "-z",
    mergeBaseCommit
  ]).then(nulSeparated);
  return { fields, untracked, prefix, mergeBaseCommit };
}
async function changesSince(root, base, existingOnly = false) {
  const mode = existingOnly ? "existing" : "all";
  const { fields, untracked, prefix, mergeBaseCommit } = await trackedChanges(root, base, mode);
  const up = "../".repeat(prefix.split("/").filter(Boolean).length);
  const inside = fields.filter((path) => path.startsWith(prefix)).map((path) => path.slice(prefix.length));
  return {
    mergeBaseCommit,
    changedInRoot: [...new Set([...inside, ...untracked])],
    untracked,
    changedOutsideRoot: outsideRoot(prefix, fields),
    prefix,
    gitRootPath: resolve(root, up)
  };
}
async function untrackedOutsideRoot(root) {
  const [prefix, untracked] = await Promise.all([prefixOf(root), untrackedPaths(root, wholeTree)]);
  return outsideRoot(prefix, untracked);
}
async function changesWithStatus(root, base) {
  const { fields, untracked, prefix } = await trackedChanges(root, base, "status");
  const fromRoot = (path) => posix.relative(prefix, path);
  return [
    ...fields.flatMap((status, index) => index % 2 === 0 ? [{ status, path: fromRoot(fields[index + 1] ?? "") }] : []),
    ...untracked.map((path) => ({ status: "A", path: fromRoot(path) }))
  ];
}
import { join as join5 } from "node:path";
import assert3 from "node:assert/strict";
import { existsSync as existsSync2, realpathSync, statSync } from "node:fs";
import { isAbsolute as isAbsolute2, join as join2, relative, resolve as resolve2, sep } from "node:path";
function legacyConfigDiagnostic(root) {
  if (existsSync2(join2(root, ".rein.json")) || !existsSync2(join2(root, ".feedback-loop.json"))) {
    return;
  }
  return ".feedback-loop.jsonは旧名feedback-loopの設定で、reinは読みません。https://github.com/thkt/rein/blob/main/CHANGELOG.md#060 の「更新のときに確認する点」に従って移してください";
}
function readConfig(root) {
  const legacy = legacyConfigDiagnostic(root);
  if (legacy !== undefined) {
    assert3.fail(legacy);
  }
  const value = readObject(join2(root, ".rein.json"));
  const {
    runner,
    base,
    collect,
    testGlobs,
    prepare = [],
    testArgs = [],
    globalChanges = [],
    ignoredChanges = [],
    bunArgs = [],
    bunWorkers = 4,
    allowSkipped = true,
    mutation = true,
    commitHook = true,
    assurance = [],
    dependencies: dependenciesValue = [],
    ...unknown
  } = value;
  const unknownKeys = Object.keys(unknown);
  assert3(unknownKeys.length === 0, `.rein.jsonの未知のキーです: ${unknownKeys.join(", ")}`);
  assert3(runner === "bun" || runner === "vitest", "runnerはbunまたはvitestです");
  assert3(base === undefined || nonblank(base), "比較元baseが必要です");
  if (collect !== undefined) {
    assertStringArray(collect, "collect");
    assert3(collect.length > 0, "収集コマンドは空にできません");
  }
  assertStringArray(testGlobs, "testGlobs");
  assertStringArray(prepare, "prepare");
  assertStringArray(testArgs, "testArgs");
  assertStringArray(globalChanges, "globalChanges");
  assertStringArray(ignoredChanges, "ignoredChanges");
  assert3(testGlobs.length > 0, "テストglobは必須です");
  assert3(typeof allowSkipped === "boolean", "allowSkippedはbooleanです");
  assert3(typeof mutation === "boolean", "mutationはbooleanです");
  assert3(typeof commitHook === "boolean", "commitHookはbooleanです");
  assertStringArray(bunArgs, "bunArgs");
  assert3(runner === "bun" || bunArgs.length === 0, "VitestにはbunArgsを指定できません");
  assert3(typeof bunWorkers === "number" && Number.isSafeInteger(bunWorkers) && bunWorkers > 0, "bunWorkersは正の安全な整数で指定してください");
  assert3(runner === "bun" || value.bunWorkers === undefined, "VitestにはbunWorkersを指定できません");
  const isolationFlag = /^--(?:no-)?(?:isolate|parallel)(?:=|$)/;
  assert3(runner !== "bun" || ![...bunArgs, ...testArgs].some((arg) => isolationFlag.test(arg)), "テストファイルごとの分離は固定です。並列数はbunWorkersで指定してください");
  const timeoutFlag = /^--timeout(?:=|$)/;
  assert3(runner !== "bun" || ![...bunArgs, ...testArgs].some((arg) => timeoutFlag.test(arg)), "Bunのテストのタイムアウトは、bunArgsとtestArgsには置けません。直接のbun testに届かないためです。テストのファイルの本体でsetDefaultTimeoutを呼ぶか、テストごとにタイムアウトを指定してください");
  assertStringArray(assurance, "assurance");
  assurance.forEach(assertRepoRelativePath);
  assert3(Array.isArray(dependenciesValue), "dependencies配列が必要です");
  const dependencies = dependenciesValue.map((entry) => {
    assertObject(entry);
    const { inputs, tests } = entry;
    assertStringArray(inputs, "dependenciesのinputs");
    assertStringArray(tests, "dependenciesのtests");
    assert3(inputs.length > 0 && tests.length > 0, "依存対応は空にできません");
    inputs.forEach(assertRepoRelativePath);
    tests.forEach(assertRepoRelativePath);
    return { inputs, tests };
  });
  testGlobs.forEach(assertRepoRelativePath);
  globalChanges.forEach(assertRepoRelativePath);
  ignoredChanges.forEach(assertRepoRelativePath);
  return {
    runner,
    base,
    collect,
    testGlobs,
    assurance,
    prepare,
    bunArgs,
    bunWorkers,
    testArgs,
    allowSkipped,
    mutation,
    commitHook,
    globalChanges,
    ignoredChanges,
    dependencies
  };
}
var globTokens = {
  "**/": "(?:.*/)?",
  "**": ".*",
  "*": "[^/]*",
  "?": "[^/]"
};
function matchesAny(path, globs) {
  return globs.some((glob) => {
    const pattern = glob.replace(/\*\*\/|\*\*|[.*+?^${}()|[\]\\]/g, (token) => globTokens[token] ?? `\\${token}`);
    return new RegExp(`^${pattern}$`).test(path);
  });
}
var mutantsRecordFile = "mutator.accepted.json";
function isAssurance(path, config) {
  return config.assurance.includes(path);
}
function mappedTests(path, config) {
  return config.dependencies.filter((entry) => matchesAny(path, entry.inputs)).flatMap((entry) => entry.tests);
}
function pathStat(path, use) {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch (error) {
    const parentIsRegularFile = hasErrorCode(error, "ENOTDIR");
    const candidatePathTooLong = use === "candidate" && hasErrorCode(error, "ENAMETOOLONG");
    if (parentIsRegularFile || candidatePathTooLong) {
      return;
    }
    throw error;
  }
}
function isFile(path) {
  return pathStat(path, "candidate")?.isFile() ?? false;
}
function relativeInside(root, absolute) {
  const local = relative(root, absolute);
  return local === ".." || local.startsWith(`..${sep}`) || isAbsolute2(local) ? undefined : local.split(sep).join("/");
}
function repoPath(root, path) {
  const absolute = resolve2(root, path);
  const canonical = existsSync2(absolute) ? realpathSync(absolute) : absolute;
  return relativeInside(root, canonical) ?? absolute;
}
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname as dirname2 } from "node:path";
var packageManagers = ["bun", "npm", "pnpm"];
var installedDirectory = "scripts/rein";
var runtimePath = `${installedDirectory}/runtime.mjs`;
var recorderPath = `${installedDirectory}/record-modules.ts`;
var mutationPreloadPath = `${installedDirectory}/mutation-preload.ts`;
function writePlaced(target, body) {
  mkdirSync(dirname2(target), { recursive: true });
  writeFileSync(target, body);
}
import { existsSync as existsSync3 } from "node:fs";
import { dirname as dirname3, join as join4, relative as relative2, sep as sep2 } from "node:path";
var names = {
  bun: "bun.lock",
  npm: "package-lock.json",
  yarn: "yarn.lock",
  pnpm: "pnpm-lock.yaml"
};
var lockfileNames = packageManagers.map((manager) => names[manager]);
function nearestLockfiles(root, top, ancestor) {
  for (let directory = root;; directory = dirname3(directory)) {
    const files = Object.entries(names).flatMap(([manager, name]) => {
      const absolute = join4(directory, name);
      const path = relative2(root, absolute).split(sep2).join("/");
      const found = directory !== root && ancestor ? ancestor(manager, path) : existsSync3(absolute);
      return found ? [{ manager, path }] : [];
    });
    if (files.length || directory === top || !directory.startsWith(top + sep2)) {
      return { directory, files };
    }
  }
}
function packageScripts(root) {
  const pkg = optionalObject(join5(root, "package.json"));
  return isRecord(pkg?.scripts) ? pkg.scripts : {};
}
import assert18 from "node:assert/strict";
import { basename as basename2, join as join19 } from "node:path";
import { fileURLToPath as fileURLToPath3 } from "node:url";
import { parseArgs as parseArgs2 } from "node:util";
import assert4 from "node:assert/strict";
import { existsSync as existsSync4 } from "node:fs";
import { join as join6 } from "node:path";
var baseVariable = "REIN_BASE";
function undecidable(root, reason) {
  const canSetOriginHead = gitOutput(root, ["remote", "get-url", "origin"]) !== undefined;
  return assert4.fail(`比較元を決められません（${reason}）。差分を取る比較元を、.rein.jsonのbase` + (canSetOriginHead ? '（例: "origin/main"）か、git remote set-head origin --autoで決めてください' : '（例: "main"）で決めてください'));
}
function runtimeBase(option) {
  const variable = process.env[baseVariable];
  delete process.env[baseVariable];
  if (option !== undefined) {
    return { ref: option, from: "option" };
  }
  if (variable === undefined) {
    return;
  }
  const ref = variable.trim();
  assert4(ref !== "", `${baseVariable}には参照を指定してください`);
  return { ref, from: "environment" };
}
var fullVariable = "REIN_FULL";
function runtimeFull() {
  const value = process.env[fullVariable]?.trim();
  delete process.env[fullVariable];
  if (value === undefined || value === "") {
    return false;
  }
  assert4(value === "1", `${fullVariable}に指定できる値は1だけです: ${value}`);
  return true;
}
var runtimeSources = {
  option: { diagnosticSubject: "--baseに指定した参照", runtimeDisplayLabel: "実行時の指定" },
  environment: {
    diagnosticSubject: `${baseVariable}に指定した参照`,
    runtimeDisplayLabel: `${baseVariable}の指定`
  }
};
function comparisonBase(root, config, runtime) {
  const ref = runtime?.ref ?? config.base;
  if (ref !== undefined) {
    const source = runtime === undefined ? { diagnosticSubject: ".rein.jsonのbase" } : runtimeSources[runtime.from];
    return { ...source, ref, commit: resolveCommit(root, ref, source.diagnosticSubject) };
  }
  const found = defaultBase(root);
  if (found.base === null) {
    return undecidable(root, found.reason);
  }
  return { diagnosticSubject: "既定の比較元", ref: found.base, commit: found.commit };
}
async function affectedChanges(root, base, manager) {
  const { mergeBaseCommit, changedInRoot, changedOutsideRoot, untracked, gitRootPath } = await changesSince(root, base);
  const { directory, files } = nearestLockfiles(root, gitRootPath, (owner, path) => owner === manager && (changedOutsideRoot.includes(path) || existsSync4(join6(root, path))));
  const lockfile = directory === root ? undefined : files[0]?.path;
  const changedAncestorLockfiles = lockfile !== undefined && (changedOutsideRoot.includes(lockfile) || await isUntracked(root, lockfile)) ? [lockfile] : [];
  const existingAncestorLockfiles = lockfile !== undefined && existsSync4(join6(root, lockfile)) ? [lockfile] : [];
  return {
    mergeBaseCommit,
    changedInRootAndAncestorLockfiles: [...changedInRoot, ...changedAncestorLockfiles],
    otherChangedOutsideRoot: changedOutsideRoot.filter((path) => !changedAncestorLockfiles.includes(path)),
    untracked,
    changedAncestorLockfiles,
    existingAncestorLockfiles
  };
}
import assert6 from "node:assert/strict";
import { lstatSync, readdirSync, statSync as statSync2 } from "node:fs";
import { join as join9 } from "node:path";
import assert5 from "node:assert/strict";
import { dirname as dirname4, join as join8 } from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { existsSync as existsSync5 } from "node:fs";
import { join as join7 } from "node:path";
function classifyInputs({ root, quality, changes, config, verified }) {
  const declared = new Set;
  const inputs = [];
  const deleted = [];
  const requests = changes.changedInRootAndAncestorLockfiles.map((path) => {
    const targets = [...quality.includes(path) ? [path] : [], ...mappedTests(path, config)];
    if (isFullRunInput(path, changes, config)) {
      if (!verified.has(path)) {
        inputs.push(path);
      }
    } else if (!targets.length && (matchesAny(path, config.ignoredChanges) || path === mutantsRecordFile)) {
      declared.add(path);
    } else if (config.runner === "vitest" && !existsSync5(join7(root, path)) && !verified.has(path)) {
      deleted.push(path);
    }
    return { path, targets: targets.filter((test) => quality.includes(test)) };
  });
  return { requests, inputs, deleted, declared };
}
async function selectQuality(ctx, source) {
  const { config, quality, changes: affected, verified } = ctx;
  if (ctx.fullRunRequested) {
    const reasons = {
      inputs: new Array,
      deleted: new Array,
      unreached: new Array,
      untracked: new Array,
      record: `${fullVariable}の指定`,
      reachConfirmed: false
    };
    return {
      kind: "all",
      reasons,
      files: quality,
      assuranceReach: new Array,
      verified: new Array,
      ignoredButUsed: new Array
    };
  }
  const { requests, inputs, deleted, declared } = classifyInputs(ctx);
  const exemptWhenUnreached = {
    ignored: new Array,
    mutantsRecord: new Array,
    assurance: new Array,
    assuranceReach: new Array,
    verified: new Array
  };
  const fullRun = new Set([...inputs, ...deleted]);
  const reachability = await source.reach(requests, fullRun.size > 0);
  const reachQueried = reachability !== undefined;
  const {
    unrecorded = [],
    alwaysSelected = unrecorded,
    reached,
    reachingOnlyAssurance
  } = reachability ?? {};
  const selected = new Set([...alwaysSelected, ...source.failing ?? []]);
  const runnerTargets = (path) => reached?.get(path) ?? [];
  const record = source.fullRunReason;
  const reasons = {
    inputs,
    deleted,
    unreached: new Array,
    untracked: new Array,
    ...record === undefined ? {} : { record },
    reachConfirmed: record === undefined && reachQueried && unrecorded.length === 0
  };
  const untracked = new Set(affected.untracked);
  const reasonOf = (path) => {
    const mapped = mappedTests(path, config).length > 0;
    if (!mapped && isAssurance(path, config)) {
      return exemptWhenUnreached.assurance;
    }
    if (declared.has(path)) {
      return path === mutantsRecordFile ? exemptWhenUnreached.mutantsRecord : exemptWhenUnreached.ignored;
    }
    if (!mapped && reachingOnlyAssurance?.has(path) === true) {
      return exemptWhenUnreached.assuranceReach;
    }
    if (verified.has(path)) {
      return exemptWhenUnreached.verified;
    }
    return untracked.has(path) ? reasons.untracked : reasons.unreached;
  };
  for (const { path, targets } of requests) {
    const files = [...targets, ...runnerTargets(path)];
    const alreadyFullRunReason = fullRun.has(path);
    if (files.length === 0 && reachQueried && !alreadyFullRunReason) {
      reasonOf(path).push(path);
    }
    files.forEach((file) => selected.add(file));
  }
  const details = {
    assuranceReach: exemptWhenUnreached.assuranceReach,
    verified: exemptWhenUnreached.verified,
    ignoredButUsed: requests.filter(({ path, targets }) => matchesAny(path, config.ignoredChanges) && (targets.length > 0 || runnerTargets(path).length > 0)).map(({ path }) => path)
  };
  if (fullRun.size + reasons.unreached.length + reasons.untracked.length > 0 || record !== undefined) {
    return { kind: "all", reasons, files: quality, ...details };
  }
  const files = quality.filter((file) => selected.has(file));
  if (files.length > 0) {
    return { kind: "some", files, ...details };
  }
  return Object.values(exemptWhenUnreached).some((paths) => paths.length > 0) ? { kind: "exempt", ...exemptWhenUnreached } : { kind: "none" };
}
var fullRunGlobs = [
  "package.json",
  ...lockfileNames,
  "tsconfig.json",
  ".rein.json",
  `${installedDirectory}/**`
];
function isFullRunInput(path, { changedAncestorLockfiles }, config) {
  return changedAncestorLockfiles.includes(path) || matchesAny(path, [...fullRunGlobs, ...config.globalChanges]);
}
function shownPath(path) {
  return /[,;"\p{Cc}]|^\s|\s$/u.test(path) ? JSON.stringify(path) : path;
}
function notice(paths, message) {
  if (paths.length) {
    console.log(message + ": " + paths.join(", "));
  }
}
async function runSelection(selected, execute) {
  if (selected.kind === "none") {
    return selected;
  }
  notice(selected.assuranceReach, "assuranceのテストにしか届かない変更は、このコマンドでは確かめません。全体checkとCIで実行します");
  notice(selected.verified.map(shownPath), "全件で確かめた中身のままのため、全件の理由にしません。テストが子プロセスやファイル読込みで使うファイルなら、dependenciesで対応を指定してください");
  if (selected.kind === "exempt") {
    return selected;
  }
  notice(selected.ignoredButUsed.map(shownPath), "ignoredChangesに当たりますが、テストに届くため選択に使いました。ignoredChangesの指定を見直してください");
  if (selected.kind === "all") {
    const { inputs, deleted, unreached, untracked, record, reachConfirmed } = selected.reasons;
    const groups = { 全件の入力: inputs, 削除: deleted, 依存先不明: unreached, 未追跡: untracked };
    const parts = Object.entries(groups).flatMap(([reason, paths]) => paths.length ? [`${reason}: ${paths.map(shownPath).join(", ")}`] : []);
    if (record !== undefined) {
      parts.push(record);
    }
    console.log(`quality全件の理由: ${parts.join("; ")}`);
    if (untracked.length > 0 && reachConfirmed) {
      console.log("未追跡のファイルがどのテストにも届きません。テストが読まないファイルなら.gitignoreかignoredChangesに、テストが読むファイルならdependenciesに足してください");
    }
  }
  await execute(selected);
  return { kind: "ran", full: selected.kind === "all" };
}
function vitestAPI(value) {
  assertObject(value);
  assert5(typeof value.parseCLI === "function" && typeof value.createVitest === "function", "導入版Vitestの公開収集APIを利用できません");
}
async function reachByImportGraphAndRecords(context, { root, config, quality, changes: { otherChangedOutsideRoot: outside } }, inside) {
  const reached = new Map;
  const assuranceOnly = new Map;
  const resolvedExperimental = context.config.experimental;
  const recordsEnabled = Boolean(resolvedExperimental?.recordDependencies);
  const query = async (paths, by) => {
    if (resolvedExperimental !== undefined && recordsEnabled) {
      resolvedExperimental.recordDependencies = by === "records";
    }
    context.config.related = paths.map((path) => join8(root, path));
    const specs = await context.getRelevantTestSpecifications();
    const files = specs.map((spec) => repoPath(root, spec.moduleId));
    const neitherQualityNorAssurance = files.filter((file) => !quality.includes(file) && !isAssurance(file, config));
    assert5(neitherQualityNorAssurance.length === 0, `Vitestの到達先がquality集合と一致しません: ${neitherQualityNorAssurance.join(", ")}`);
    return files;
  };
  const fileNoTestImports = runtimePath;
  const testsWithoutRecords = new Set(recordsEnabled ? await query([fileNoTestImports], "records") : []);
  const unrecordedQuality = quality.filter((file) => testsWithoutRecords.has(file));
  const targetsFor = async (paths, insidePath) => {
    const graph = await query(paths, "importGraph");
    const saved = recordsEnabled ? (await query(paths, "records")).filter((file) => !testsWithoutRecords.has(file)) : [];
    const evidence = new Set([...graph, ...saved]);
    const targets = quality.filter((file) => evidence.has(file));
    if (insidePath !== undefined && !targets.length && evidence.size && !isAssurance(insidePath, config)) {
      assuranceOnly.set(insidePath, saved.length ? "reachedByRecords" : graph);
    }
    return targets;
  };
  await Array.fromAsync(inside, async (path) => {
    reached.set(path, await targetsFor([path], path));
  });
  const appearingInGraphForAnyInput = new Set(assuranceOnly.size ? await query([fileNoTestImports], "importGraph") : []);
  const reachingOnlyAssurance = new Set([...assuranceOnly].filter(([, evidence]) => evidence === "reachedByRecords" || evidence.some((file) => !appearingInGraphForAnyInput.has(file))).map(([path]) => path));
  const outsideTargets = outside.length ? await targetsFor(outside) : [];
  return {
    reached,
    alwaysSelected: [...unrecordedQuality, ...outsideTargets],
    unrecorded: unrecordedQuality,
    reachingOnlyAssurance
  };
}
async function selectVitest(ctx, apiPath) {
  const { config, quality } = ctx;
  return selectQuality(ctx, {
    async reach(changes, fullRunKnown) {
      if (fullRunKnown) {
        return;
      }
      const inside = changes.map(({ path }) => path).filter((path) => !quality.includes(path) && !isFullRunInput(path, ctx.changes, config));
      const pending = [...inside, ...ctx.changes.otherChangedOutsideRoot];
      if (pending.length === 0) {
        return {};
      }
      const api = await import(pathToFileURL(apiPath).href);
      vitestAPI(api);
      const parsed = api.parseCLI(["vitest", "related", ...pending, ...config.testArgs, "--run"]);
      const { exclude: excludeThatWouldReplaceConfigExclude, ...parsedOptions } = parsed.options;
      const options = Object.fromEntries(Object.entries(parsedOptions).filter(([key]) => key !== "related"));
      const context = await api.createVitest("test", {
        ...options,
        ...excludeThatWouldReplaceConfigExclude === undefined ? {} : { cliExclude: [excludeThatWouldReplaceConfigExclude].flat() },
        watch: false
      });
      try {
        return await reachByImportGraphAndRecords(context, ctx, inside);
      } finally {
        await context.close();
      }
    }
  });
}
function excludePattern(root, path) {
  const rootEscapedLikeTinyglobby = root.replace(/(?<!\\)([()[\]{}*?|]|^!|[!+@](?=\())/g, "\\$&");
  const pathMatchedLiterally = path.replace(/[\\()[\]{}!*+?@|]/g, "\\$&");
  return `${rootEscapedLikeTinyglobby}/${pathMatchedLiterally}`;
}
function excludeArgs(root, paths) {
  return paths.flatMap((path) => ["--exclude", excludePattern(root, path)]);
}
function vitestPackage(root) {
  const require2 = createRequire(join8(root, "package.json"));
  const packagePath = require2.resolve("vitest/package.json");
  const installed = readObject(packagePath);
  assertObject(installed.bin);
  assert5(typeof installed.bin.vitest === "string", "Vitestの公開CLIがありません");
  const cli = join8(dirname4(packagePath), installed.bin.vitest);
  assert5(typeof installed.version === "string", "Vitestのバージョンがありません");
  return { require: require2, cli, version: installed.version };
}
async function listVitestTests(root, config, run) {
  const { cli } = vitestPackage(root);
  const dir = await mkdtemp(join8(tmpdir(), "rein-vitest-list-"));
  try {
    const listed = join8(dir, "tests.json");
    const node = process.versions.bun === undefined ? process.execPath : "node";
    await run([node, cli, "list", "--filesOnly", `--json=${listed}`, ...config.testArgs], {
      cwd: root,
      stdout: "capture"
    });
    const files = JSON.parse(await readFile(listed, "utf8"));
    assert5(Array.isArray(files), "vitest listの結果がテストファイルの配列ではありません");
    return [
      ...new Set(files.map((item) => {
        assertObject(item);
        assert5(typeof item.file === "string", "vitest listの結果にファイルのパスがありません");
        return repoPath(root, item.file);
      }))
    ];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
async function runVitestTests(ctx) {
  const { root, config, quality, run } = ctx;
  const { require: require2, cli, version } = vitestPackage(root);
  const relatedCommand = versionAtLeast(version, "5.1.0") ? ["related", "--no-since-last-run"] : ["related"];
  const exclude = excludeArgs(root, config.assurance);
  const envBeforeReachQuery = { ...process.env };
  const selected = await selectVitest(ctx, require2.resolve("vitest/node"));
  return runSelection(selected, async (ready) => {
    const selection = ready.kind === "all" ? ["run", ...quality] : [...relatedCommand, ...ready.files, "--run"];
    const dir = await mkdtemp(join8(tmpdir(), "feedback-vitest-"));
    try {
      const report = join8(dir, "results.json");
      await run([
        process.execPath,
        cli,
        ...selection,
        ...config.testArgs,
        ...exclude,
        "--reporter=default",
        "--reporter=json",
        `--outputFile=${report}`
      ], { env: envBeforeReachQuery });
      const result = JSON.parse(await readFile(report, "utf8"));
      assertObject(result);
      assert5(result.success === true && typeof result.numTotalTests === "number" && result.numTotalTests > 0, "Vitestが完了していません。候補0件または結果欠落");
      assert5(Array.isArray(result.testResults), "Vitestのファイル結果がありません");
      assert5(typeof result.numPassedTests === "number" && result.numPassedTests > 0, "未実行: Vitestで成功したテストがありません");
      if (!config.allowSkipped) {
        assert5(result.numPassedTests === result.numTotalTests, "未実行: Vitestにskipまたはtodoがあります");
      }
      const completed = new Set(result.testResults.map((item) => {
        assertObject(item);
        assert5(typeof item.name === "string", "Vitest結果のファイル名が不正です");
        return repoPath(root, item.name);
      }));
      assert5(completed.size > 0 && [...completed].every((file) => quality.includes(file)), "Vitestの実行結果がquality集合と一致しません");
      assert5(ready.files.every((file) => completed.has(file)), "Vitestの選択したテストの結果が欠落しています");
      console.log(`quality選択: ${completed.size}件（Vitestの実行結果）`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
function excluded(name, hiddenDirectory) {
  return name === ".git" || name === "node_modules" || hiddenDirectory && name.startsWith(".");
}
var bunTestPattern = /(?:\.test|_test|\.spec|_spec)\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts)$/;
function scanPaths(prefix, read, accept, mode = "leaves") {
  const paths = [];
  function visit(directory) {
    for (const entry of read(directory)) {
      const path = directory + entry.name;
      if (!accept(entry, path)) {
        continue;
      }
      if (mode !== "leaves" || !entry.isDirectory()) {
        paths.push(path);
      }
      if (mode !== "list" && entry.isDirectory()) {
        visit(path + "/");
      }
    }
  }
  visit(prefix);
  return paths;
}
function filesUnder(root, prefix, mode) {
  return scanPaths(prefix, (dir) => readdirSync(join9(root, dir), { withFileTypes: true }), (entry) => !excluded(entry.name, mode !== "collect" && entry.isDirectory()) && (entry.isDirectory() || (mode === "mutation" ? bunTestPattern.test(entry.name) : entry.isFile())));
}
function mismatchDiagnostic(root, config, collected, scannedMatchingTestGlobs) {
  const inCollected = new Set(collected);
  const inScanned = new Set(scannedMatchingTestGlobs);
  const missing = [];
  const unmatched = [];
  const unlisted = [];
  for (const path of collected.filter((candidate) => !inScanned.has(candidate))) {
    const entryExists = tryRead(() => lstatSync(join9(root, path), { throwIfNoEntry: false }));
    if (!entryExists) {
      missing.push(path);
    } else if (matchesAny(path, config.testGlobs)) {
      unlisted.push(path);
    } else {
      unmatched.push(path);
    }
  }
  const lines = ["通常収集とtestGlobsの集合が一致しません"];
  function describe(label, paths) {
    if (paths.length > 0) {
      lines.push(`${label}: ${JSON.stringify(paths.sort())}`);
    }
  }
  describe("収集にあって実在しない", missing);
  describe("収集にあってtestGlobsに当たらない", unmatched);
  if (unmatched.length > 0) {
    let exclusion = "テストでなければ、収集用コマンドの出力から外してください";
    if (config.collect === undefined) {
      exclusion = config.runner === "vitest" ? "テストでなければ、Vitestの設定のexcludeへ足してください" : "テストでなければ、拡張子の前が.test・_test・.spec・_specにならない名前へ変えてください";
    }
    lines.push(`直し方: 上のパスがテストなら、.rein.jsonのtestGlobsへ、そのパスに当たるglobを足してください。globに当たるテストは、同じファイルのassuranceへ登録しなければqualityになります。${exclusion}`);
  }
  describe("収集にあってtestGlobsに当たるが、探索で見つからない（シンボリックリンク、ディレクトリ、node_modules・.gitの下、表記の違いなど）", unlisted);
  describe("testGlobsに当たって収集にない", scannedMatchingTestGlobs.filter((path) => !inCollected.has(path)));
  return lines.join(`
`);
}
var shownOutputChars = 200;
function outputEnds(stdout) {
  const head = `標準出力の先頭: ${JSON.stringify(stdout.slice(0, shownOutputChars))}`;
  return stdout.length > shownOutputChars ? `${head}。標準出力の末尾: ${JSON.stringify(stdout.slice(-shownOutputChars))}` : head;
}
async function collectedTests(root, command, run) {
  const { stdout } = await run(command, { cwd: root, stdout: "capture" });
  let collected;
  try {
    collected = JSON.parse(stdout);
  } catch (error) {
    const oneLineReason = errorMessage(error).replaceAll(/\p{Cc}+/gu, " ").slice(0, shownOutputChars);
    assert6.fail(`収集用コマンドの標準出力をJSONとして読めません。標準出力にはJSONの文字列配列だけを出し、診断は標準エラーへ出してください。理由: ${oneLineReason}。${outputEnds(stdout)}`);
  }
  if (!isStringArray(collected)) {
    assert6.fail(`収集用コマンドの標準出力はJSONですが、空でない文字列だけの配列ではありません。${outputEnds(stdout)}`);
  }
  collected.forEach(assertRepoRelativePath);
  assert6(new Set(collected).size === collected.length, "収集結果が重複しています");
  return collected;
}
function mutationTestFiles(root) {
  return filesUnder(root, "", "mutation").sort();
}
async function classification(root, config, run) {
  const { collect } = config;
  const builtin = collect === undefined && config.runner === "bun";
  const prefixes = config.testGlobs.map((glob) => {
    const fixed = glob.split(/[*?]/, 1)[0] ?? "";
    return fixed.slice(0, fixed.lastIndexOf("/") + 1);
  });
  const roots = [...new Set(prefixes)].filter((prefix, _, all) => !all.some((parent) => parent !== prefix && prefix.startsWith(parent)));
  const files = roots.filter((prefix) => !prefix.split("/").some((part) => excluded(part, builtin))).filter((prefix) => {
    const found = statSync2(join9(root, prefix), { throwIfNoEntry: false })?.isDirectory() ?? false;
    assert6(found || !builtin, `testGlobsの探索場所がありません: ${prefix}`);
    return found;
  }).flatMap((prefix) => filesUnder(root, prefix, builtin ? "builtin" : "collect"));
  const expected = files.filter((path) => matchesAny(path, config.testGlobs)).sort();
  const inExpected = new Set(expected);
  const collected = async () => {
    if (collect !== undefined) {
      return collectedTests(root, collect, run);
    }
    const listed = await listVitestTests(root, config, run);
    listed.forEach(assertRepoRelativePath);
    return listed;
  };
  const actual = builtin ? files.filter((file) => bunTestPattern.test(file)) : await collected();
  const sameSet = actual.length === expected.length && actual.every((path) => inExpected.has(path));
  if (!sameSet) {
    assert6.fail(mismatchDiagnostic(root, config, actual, expected));
  }
  const assurance = new Set(config.assurance);
  assert6(assurance.size === config.assurance.length, "assurance指定が重複しています");
  assert6([...assurance].every((path) => inExpected.has(path)), "assuranceに存在しないテストか集合外の指定があります");
  assert6(config.dependencies.every((item) => item.tests.every((path) => inExpected.has(path))), "依存対応に集合外のテストがあります");
  return {
    all: expected,
    quality: expected.filter((path) => !assurance.has(path)),
    assurance: [...assurance]
  };
}
import assert7 from "node:assert/strict";
import {
  readdirSync as readdirSync2,
  readFileSync as readFileSync2,
  realpathSync as realpathSync2,
  renameSync,
  rmSync,
  writeFileSync as writeFileSync2
} from "node:fs";
import { dirname as dirname5, isAbsolute as isAbsolute3, join as join10, posix as posix2, resolve as resolve3 } from "node:path";
import { fileURLToPath } from "node:url";
var recordsDirectoryName = ".rein-records";
var recordsVersion = 4;
var unlistedNames = new Set([".git", recordsDirectoryName]);
var unrecordedSegments = new Set(["node_modules", ...unlistedNames]);
function verifiedPath(root) {
  return join10(root, recordsDirectoryName, "verified.json");
}
function recordsDirectory(root) {
  const directory = join10(root, recordsDirectoryName);
  writePlaced(join10(directory, ".gitignore"), `*
`);
  return directory;
}
function inputKey(root, path) {
  return tryRead(() => repoPath(root, path) || ".") ?? resolve3(root, path);
}
function listingKey(path, kind) {
  return kind === undefined ? path : `${path}\x00${kind}`;
}
function parsedKey(key) {
  const [path = key, kind] = key.split("\x00");
  return { path, kind: kind === "list" || kind === "tree" ? kind : undefined };
}
function readDependencyRecords(root, relocate) {
  const path = join10(root, recordsDirectoryName, "records.json");
  let text;
  try {
    text = readFileSync2(path, "utf8");
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return { kind: "missing" };
    }
    return {
      kind: "rejected",
      error,
      reason: `${path} を読めないため、記録なしとして扱います: ${errorMessage(error)}`
    };
  }
  try {
    const parsed = JSON.parse(text);
    assertObject(parsed);
    assert7(parsed.version === recordsVersion);
    assertObject(parsed.tests);
    const entries = new Map;
    for (const [file, value] of Object.entries(parsed.tests)) {
      assertObject(value);
      assert7(typeof value.basis === "string");
      assert7(value.failed === undefined || value.failed === true);
      let inputs = stringRecord(value.inputs);
      if (relocate) {
        inputs = Object.fromEntries(Object.entries(inputs).map(([key, digest]) => [relocate(key), digest]));
      }
      entries.set(file, { basis: value.basis, inputs, ...value.failed ? { failed: true } : {} });
    }
    return { kind: "valid", entries };
  } catch {
    return { kind: "rejected", reason: `${path} の形が不正なため、記録なしとして扱います` };
  }
}
function localFailedQuality(root, quality) {
  const loaded = readDependencyRecords(root);
  return loaded.kind === "valid" ? quality.filter((file) => loaded.entries.get(file)?.failed) : [];
}
function ignoredPaths(top) {
  let ignored;
  return (fromTop) => {
    ignored ??= new Set(gitText(top, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]).split("\x00").filter((path) => path !== "").map((path) => path.replace(/\/$/, "")));
    const segments = fromTop.split("/");
    return segments.some((_, index) => ignored?.has(segments.slice(0, index + 1).join("/")) === true);
  };
}
function listedPaths(workspace, absolute, kind) {
  return scanPaths("", (prefix) => readdirSync2(resolve3(absolute, prefix), { withFileTypes: true }), (entry, path) => {
    const local = relativeInside(workspace.top, join10(absolute, path));
    return !unlistedNames.has(entry.name) && (local === undefined || !workspace.ignored(local));
  }, kind);
}
function inputHash(workspace, key) {
  const { path, kind } = parsedKey(key);
  const absolute = resolve3(workspace.root, path);
  const stats = pathStat(absolute, "record");
  if (stats === undefined) {
    return "missing";
  }
  if (kind !== undefined && stats.isDirectory()) {
    const listed = listedPaths(workspace, absolute, kind);
    return `${kind}:${sha256(JSON.stringify(listed.sort()))}`;
  }
  return stats.isFile() ? sha256(readFileSync2(absolute)) : "type:other";
}
function worktreeEntries(root, top) {
  const prefix = gitOutput(root, ["rev-parse", "--show-prefix"]) ?? "";
  const common = gitOutput(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const listed = (gitOutput(root, ["worktree", "list", "--porcelain"]) ?? "").split(`
`).filter((line) => line.startsWith("worktree ")).map((line) => line.slice("worktree ".length));
  const submoduleTop = common === undefined ? undefined : gitOutput(common, ["rev-parse", "--show-toplevel"]);
  const candidates = [
    ...common === undefined ? [] : [dirname5(common)],
    ...submoduleTop === undefined ? [] : [submoduleTop],
    ...listed
  ];
  const resolved = candidates.map((candidate) => tryRead(() => realpathSync2(candidate)));
  const others = new Set(resolved.filter((path) => path !== undefined));
  others.delete(top);
  return [...others].flatMap((other) => {
    const loaded = readDependencyRecords(join10(other, prefix), (key) => {
      const { path, kind } = parsedKey(key);
      const local = isAbsolute3(path) ? relativeInside(other, path) : undefined;
      return listingKey(local === undefined ? path : join10(top, local), kind);
    });
    return loaded.kind === "valid" ? [loaded.entries] : [];
  });
}
var noRecords = "依存記録がありません";
var staleRecords = "依存記録が古いため採用しません";
function readInputs(workspace, reads, kind) {
  return [...reads].flatMap((path) => {
    const key = inputKey(workspace.root, path);
    const fromTop = relativeInside(workspace.top, resolve3(workspace.root, key));
    const recordable = fromTop !== undefined && !fromTop.split("/").some((segment) => unrecordedSegments.has(segment)) && !workspace.ignored(fromTop);
    return recordable ? [listingKey(key, kind)] : [];
  });
}
function diffHashes(workspace, paths) {
  return new Map(paths.map((path) => {
    const key = inputKey(workspace.root, path);
    return [key, tryRead(() => inputHash(workspace, key)) ?? "unreadable"];
  }));
}
function changedDuringRun(before, after) {
  const changed = new Set;
  const listings = { list: new Set, tree: new Set };
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const was = before.get(path);
    const now = after.get(path);
    if (was === now) {
      continue;
    }
    changed.add(path);
    const contentEditOnly = was !== undefined && now !== undefined && was !== "missing" && now !== "missing";
    if (contentEditOnly) {
      continue;
    }
    let parent = posix2.dirname(path);
    listings.list.add(parent);
    while (!listings.tree.has(parent)) {
      listings.tree.add(parent);
      parent = posix2.dirname(parent);
    }
  }
  return (key) => {
    const { path, kind } = parsedKey(key);
    return changed.has(path) || kind !== undefined && listings[kind].has(path);
  };
}
function snapshot(root, paths, ancestorLockfiles) {
  const top = realpathSync2(gitText(root, ["rev-parse", "--show-toplevel"]).trim());
  const workspace = { root, top, ignored: ignoredPaths(top) };
  const cache = new Map;
  const hash = (path) => {
    let value = cache.get(path);
    if (value === undefined) {
      value = inputHash(workspace, path);
      cache.set(path, value);
    }
    return value;
  };
  const contents = diffHashes(workspace, paths);
  const bundledRuntime = fileURLToPath(import.meta.url);
  const files = [
    bundledRuntime,
    join10(dirname5(bundledRuntime), "record-modules.ts"),
    ".rein.json",
    "bunfig.toml",
    "package.json",
    ...lockfileNames,
    ...ancestorLockfiles
  ];
  const basis = sha256(JSON.stringify([process.version, process.versions.bun, ...files.map(hash)]));
  return { workspace, contents, hash, basis };
}
function treeState(root, paths, ancestorLockfiles) {
  const { contents, basis } = snapshot(root, paths, ancestorLockfiles);
  return {
    basis,
    hashes: new Map(paths.map((path) => [path, contents.get(inputKey(root, path)) ?? "unreadable"]))
  };
}
function openRecords(root, current, testFiles) {
  const loaded = readDependencyRecords(root);
  const { workspace, contents, hash, basis } = snapshot(root, [...current.changedInRootAndAncestorLockfiles, ...current.otherChangedOutsideRoot], current.existingAncestorLockfiles);
  const seed = loaded.kind === "valid" ? loaded.entries : new Map;
  const sources = loaded.kind === "missing" ? worktreeEntries(root, workspace.top) : [seed];
  const previous = new Map;
  const failing = new Set;
  const inDiff = new Set(current.changedInRootAndAncestorLockfiles);
  let stale = 0;
  for (const file of new Set(testFiles)) {
    const found = sources.flatMap((entries) => entries.get(file) ?? []);
    const first = found.find(({ basis: recorded, inputs }) => recorded === basis && Object.entries(inputs).every(([path, digest]) => inDiff.has(path) || tryRead(() => hash(path)) === digest));
    if (first !== undefined) {
      seed.set(file, first);
      previous.set(file, new Set(Object.keys(first.inputs)));
      if (first.failed) {
        failing.add(file);
      }
    } else if (found.length > 0) {
      stale++;
    }
  }
  let fullRunReason;
  if (loaded.kind === "rejected") {
    fullRunReason = loaded.reason;
  } else if (previous.size > 0) {
    fullRunReason = undefined;
  } else if (stale > 0) {
    fullRunReason = staleRecords;
  } else {
    fullRunReason = noRecords;
  }
  return {
    previous,
    failing,
    stale,
    fullRunReason,
    top: workspace.top,
    inputsOf: ({ modules, reads, lists, trees }) => new Set([
      ...[...modules].map((module) => inputKey(root, module)),
      ...readInputs(workspace, reads),
      ...readInputs(workspace, lists, "list"),
      ...readInputs(workspace, trees, "tree")
    ]),
    save: (updates, changedAfterRun, settled) => {
      if ("error" in loaded) {
        throw loaded.error;
      }
      const entries = new Map(seed);
      const during = changedAfterRun === undefined ? undefined : changedDuringRun(contents, diffHashes(workspace, changedAfterRun));
      const savedEntry = ({
        inputs,
        failed
      }) => {
        const paths = [...inputs].sort();
        if (!settled || during === undefined || paths.some(during)) {
          return;
        }
        const hashed = tryRead(() => Object.fromEntries(paths.map((path) => [path, hash(path)])));
        return hashed && { basis, inputs: hashed, ...failed ? { failed: true } : {} };
      };
      for (const [file, update] of updates) {
        if (update === "keepPrevious") {
          continue;
        }
        const entry = update === "dropRecord" ? undefined : savedEntry(update);
        if (entry === undefined) {
          entries.delete(file);
        } else {
          entries.set(file, entry);
        }
      }
      saveRecordFile(root, "records.json", {
        version: recordsVersion,
        tests: Object.fromEntries(entries)
      });
    }
  };
}
function saveRecordFile(root, name, data) {
  const path = join10(recordsDirectory(root), name);
  const content = JSON.stringify(data, null, 2) + `
`;
  const temp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync2(temp, content);
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}
import assert9 from "node:assert/strict";
import { existsSync as existsSync6 } from "node:fs";
import { mkdir, mkdtemp as mkdtemp2, readFile as readFile2, rm as rm2 } from "node:fs/promises";
import { tmpdir as tmpdir2 } from "node:os";
import { join as join11 } from "node:path";
import { pathToFileURL as pathToFileURL2 } from "node:url";
import { stripVTControlCharacters } from "node:util";
import assert8 from "node:assert/strict";
function elements(node, name) {
  return node.children.filter((child) => typeof child !== "string" && ("name" in child) && child.name === name);
}
function testcasesInNestedSuites(node) {
  return [
    ...elements(node, "testcase"),
    ...elements(node, "testsuite").flatMap(testcasesInNestedSuites)
  ];
}
function junitCount(node, name, fallback) {
  const value = node.attributes[name] ?? fallback;
  assert8(value !== undefined && /^\d+$/.test(value), `JUnitの${name}が不正です`);
  const result = Number(value);
  assert8(Number.isSafeInteger(result), `JUnitの${name}が不正です`);
  return result;
}
function hasReportedFailure(node) {
  return junitCount(node, "failures") > 0 || junitCount(node, "errors", "0") > 0;
}
function readBunSuites(text, root) {
  const report = globalThis.Bun.XML.parse(text, { compact: false });
  assert8(report.name === "testsuites", "Bun JUnitのrootがありません");
  const suites = new Map;
  for (const suite of elements(report, "testsuite")) {
    const file = suite.attributes.file;
    assert8(file !== undefined && file.trim() !== "", "JUnitのテストファイルがありません");
    const owner = repoPath(root, file);
    assert8(!suites.has(owner), `JUnitのファイルが重複しています: ${file}`);
    suites.set(owner, suite);
  }
  return { report, suites };
}
function suiteResult(root, owner, suite) {
  const file = suite.attributes.file;
  const suiteTests = junitCount(suite, "tests");
  const suiteSkipped = junitCount(suite, "skipped");
  const cases = testcasesInNestedSuites(suite);
  assert8(cases.length === suiteTests, `JUnitのファイル別件数が一致しません: ${file}`);
  let skippedCases = 0;
  let failedCases = 0;
  for (const item of cases) {
    assert8(item.attributes.file !== undefined && item.attributes.file !== "" && repoPath(root, item.attributes.file) === owner, `JUnitのtestcaseのファイルが一致しません: ${file}`);
    if (elements(item, "failure").length > 0 || elements(item, "error").length > 0) {
      failedCases++;
    } else if (elements(item, "skipped").length > 0) {
      skippedCases++;
    }
  }
  assert8(skippedCases === suiteSkipped, `JUnitのskip件数が一致しません: ${file}`);
  return {
    tests: suiteTests,
    passed: suiteTests - suiteSkipped - failedCases,
    skipped: suiteSkipped,
    failedCases,
    failed: failedCases > 0 || hasReportedFailure(suite)
  };
}
function readBunReport(text, root, candidates, allowSkipped) {
  const { report, suites } = readBunSuites(text, root);
  if (allowSkipped !== undefined) {
    const tests = junitCount(report, "tests");
    const skipped = junitCount(report, "skipped");
    assert8(tests > 0 && skipped <= tests, "JUnitの完了件数が不正または0件です");
    assert8(allowSkipped || skipped === 0, "許可されていないskipがあります");
    assert8(!hasReportedFailure(report), "JUnitに失敗が記録されています");
  }
  const results = new Map;
  let tests = 0;
  let skipped = 0;
  for (const [owner, suite] of suites) {
    assert8(candidates.has(owner), `JUnitに候補外のファイルがあります: ${suite.attributes.file}`);
    const result = suiteResult(root, owner, suite);
    results.set(owner, result);
    tests += result.tests;
    skipped += result.skipped;
  }
  assert8(tests === junitCount(report, "tests") && skipped === junitCount(report, "skipped"), "JUnitのファイル別件数と全体件数が一致しません");
  if (allowSkipped !== undefined) {
    for (const [owner, result] of results) {
      assert8(result.tests > 0, "JUnitの完了件数が不正または0件です");
      assert8(result.failedCases === 0, `JUnitのtestcaseが失敗しています: ${owner}`);
      assert8(!result.failed, "JUnitに失敗が記録されています");
    }
  }
  return results;
}
function failedBunFiles(text, root) {
  const { suites } = readBunSuites(text, root);
  return [...suites].filter(([, suite]) => hasReportedFailure(suite) || testcasesInNestedSuites(suite).some((item) => elements(item, "failure").length > 0 || elements(item, "error").length > 0)).map(([owner]) => owner);
}
function recorderModule(value) {
  assertObject(value);
  assert9(typeof value.recorderEnv === "function" && typeof value.readRecords === "function", "記録器を読み込めません");
}
function batchRecorder({ root, config }, previous) {
  const states = new Map;
  async function apply(path, files, partial, recorded, { code, stderr }) {
    const candidates = new Set(files);
    const { allowSkipped } = config;
    const read = async (strict) => readBunReport(await readFile2(path, "utf8"), root, candidates, strict);
    const bunFoundNoAffectedTests = code === 0 && partial && !existsSync6(path) && recorded.size === 0 && /^--changed: (?:\d+ changed files?, but no test files are affected|no changed files, nothing to run)\r?$/m.test(stripVTControlCharacters(stderr));
    const results = bunFoundNoAffectedTests ? new Map : await (code === 0 ? read(allowSkipped) : read().catch(() => {
      return;
    }));
    if (results === undefined) {
      return false;
    }
    const loaded = [...results.keys()].every((file) => recorded.has(file));
    const complete = partial || results.size === candidates.size;
    if (code === 0) {
      assert9(loaded && recorded.size === results.size, "読み込んだテストとJUnitのファイル集合が一致しません");
      assert9(complete, "指定したテストの結果が欠落しています");
    } else if (!loaded || !complete || ![...results.values()].some((result) => result.failed)) {
      return false;
    }
    const update = (file) => {
      const modules = recorded.get(file);
      if (modules === undefined) {
        return "keepPrevious";
      }
      const result = results.get(file);
      if (!result || result.failed) {
        const inputs = previous.get(file)?.union(modules);
        if (inputs === undefined && result?.failed !== true) {
          return "dropRecord";
        }
        return { inputs: inputs ?? modules, failed: true };
      }
      return result.passed > 0 && (allowSkipped || result.skipped === 0) ? { inputs: modules, failed: false } : "dropRecord";
    };
    candidates.forEach((file) => states.set(file, update(file)));
    return true;
  }
  return { states, apply };
}
async function changedAfterRun(root, mergeBaseCommit) {
  try {
    const [{ changedInRoot, changedOutsideRoot }, untracked] = await Promise.all([
      changesSince(root, mergeBaseCommit),
      untrackedOutsideRoot(root)
    ]);
    return [...changedInRoot, ...changedOutsideRoot, ...untracked];
  } catch {
    return;
  }
}
function selectBunQuality(ctx, previous, { fullRunReason, failing = new Set } = {}) {
  return selectQuality(ctx, {
    fullRunReason,
    failing,
    async reach(changes) {
      const directlyMapped = new Set(changes.flatMap(({ targets }) => targets));
      const reached = new Map(changes.map(({ path }) => [path, new Array]));
      for (const file of ctx.quality) {
        for (const path of previous.get(file)?.intersection(reached) ?? []) {
          reached.get(path)?.push(file);
        }
      }
      const unrecorded = ctx.quality.filter((file) => !previous.has(file) && !directlyMapped.has(file));
      return { reached, unrecorded };
    }
  });
}
async function runBunTests(ctx, retry) {
  const { root, quality, config, run } = ctx;
  const { mergeBaseCommit } = ctx.changes;
  const records = openRecords(root, {
    ...ctx.changes,
    otherChangedOutsideRoot: [
      ...ctx.changes.otherChangedOutsideRoot,
      ...await untrackedOutsideRoot(root)
    ]
  }, quality);
  const { previous, failing, stale, fullRunReason } = records;
  const selected = retry ? await selectQuality(ctx, { failing: new Set(retry), reach: async () => {
    return;
  } }) : await selectBunQuality(ctx, previous, { fullRunReason, failing });
  return runSelection(selected, async (ready) => {
    if (!retry && ready.kind === "some" && stale > 0) {
      console.log(`依存記録が古いため、${stale}件のqualityを記録なしとして選びます`);
    }
    const recorderFile = join11(root, recorderPath);
    const recorder = await import(pathToFileURL2(recorderFile).href);
    recorderModule(recorder);
    const dir = await mkdtemp2(join11(tmpdir2(), "rein-"));
    const { states, apply } = batchRecorder({ root, config }, previous);
    let settled = false;
    const runBatch = async (files, index) => {
      const partial = index === 0 && ready.kind === "some" && mergeBaseCommit !== undefined;
      for (const file of files) {
        states.set(file, "dropRecord");
      }
      const batchDir = join11(dir, String(index));
      const report = join11(batchDir, "results.xml");
      const recordDir = join11(batchDir, "records");
      await mkdir(recordDir, { recursive: true });
      const argv = [
        process.versions.bun ? process.execPath : "bun",
        ...config.bunArgs,
        "test",
        ...files.map((file) => `./${file}`),
        ...config.testArgs,
        `--parallel=${config.bunWorkers}`,
        "--reporter=junit",
        "--reporter-outfile",
        report,
        ...partial ? [`--changed=${mergeBaseCommit}`] : []
      ];
      const outcome = await run(argv, {
        env: recorder.recorderEnv(process.env, recordDir, recorderFile, records.top),
        allowFailure: true
      });
      const { code, signal } = outcome;
      if (signal !== null) {
        assert9.fail(`検査失敗または取消: ${signal}`);
      }
      const recorded = new Map([...await recorder.readRecords(recordDir)].map(([owner, inputs]) => [
        repoPath(root, owner),
        records.inputsOf(inputs)
      ]));
      const usable = await apply(report, files, partial, recorded, outcome);
      if (code !== 0) {
        settled = usable;
        assert9.fail(`検査失敗または取消: ${code}`);
      }
    };
    try {
      await runBatch(retry ?? quality, retry ? 1 : 0);
      if (!retry && ready.kind === "some") {
        const remaining = ready.files.filter((file) => states.get(file) === "keepPrevious");
        if (remaining.length > 0) {
          await runBatch(remaining, 1);
        }
      }
      const executed = [...states.values()].filter((update) => update !== "keepPrevious");
      console.log(`quality選択: ${executed.length}件（Bunの実行結果と補完依存の和集合）`);
      assert9(executed.length > 0, "候補0件: 関連テストがありません");
      const allSkipped = executed.every((update) => update === "dropRecord");
      assert9(!allSkipped, "未実行: 選択したテストがすべてskipされています");
      settled = true;
    } finally {
      try {
        if (!retry || settled) {
          records.save(states, await changedAfterRun(root, mergeBaseCommit), settled);
        }
      } finally {
        await rm2(dir, { recursive: true, force: true });
      }
    }
  });
}
import assert10 from "node:assert/strict";
import { spawn, spawnSync as spawnSync2 } from "node:child_process";
import { constants } from "node:os";
function isSignal(value) {
  return typeof value === "string" && Object.hasOwn(constants.signals, value);
}
function exitStatus(value) {
  assertObject(value);
  const { code, signal } = value;
  const invalid = "監視プロセスから届いたコマンドの終わり方が不正です";
  assert10(code === null || typeof code === "number" && Number.isSafeInteger(code), invalid);
  assert10(signal === null || isSignal(signal), invalid);
  return { code, signal };
}
function sendToParent(message) {
  return new Promise((done, fail) => {
    const sending = process.send?.(message, undefined, {}, (error) => error ? fail(error) : done());
    if (sending === undefined) {
      fail(new Error("内部の検査監視には親とのIPC接続が必要です"));
    }
  });
}

class FailureAlreadyReported extends Error {
}
var reportedFailureExitCode = 79;
var cancellationSignals = [
  "SIGINT",
  "SIGTERM",
  "SIGHUP"
];
var sigkillAfterCancelMs = 1000;
var pipeCloseWaitMs = 1000;
function commandRunner(runtime, retryCommand) {
  return async (argv, options = {}) => {
    assert10(argv[0] !== undefined && argv[0] !== "", "実行コマンドがありません");
    const {
      cwd = process.cwd(),
      env = process.env,
      stdout = "inherit",
      allowFailure = false,
      displayedArgv = argv,
      timeoutMs
    } = options;
    const log = stdout === "inherit" ? console.log : console.error;
    const operation = stdout === "capture" ? "収集" : "実行";
    log(`${operation}: ${displayedArgv.join(" ")}; 再実行: ${retryCommand}`);
    const monitorEnvWithoutPreloads = { ...env };
    delete monitorEnvWithoutPreloads.BUN_OPTIONS;
    delete monitorEnvWithoutPreloads.NODE_OPTIONS;
    return superviseCommand(process.execPath, [...process.versions.bun ? ["--no-env-file"] : [], runtime, "execute-child"], {
      stdio: ["inherit", stdout === "capture" ? "pipe" : stdout, "pipe", "ipc"],
      cwd,
      env: monitorEnvWithoutPreloads
    }, {
      message: {
        argv,
        env,
        allowFailure,
        relayStdout: stdout === "inherit" && !process.stdout.isTTY
      },
      timeoutMs
    });
  };
}
function keepMonitoringAfterParentPipeCloses() {
  process.exitCode = 1;
  if (process.connected) {
    process.disconnect?.();
  }
}
async function runMonitor() {
  assert10(process.connected && typeof process.send === "function", "内部の検査監視には親とのIPC接続が必要です");
  const input = await new Promise((done, fail) => {
    const disconnected = () => {
      process.off("message", received);
      fail(new Error("検査の開始前に親との接続が切れました"));
    };
    const received = (value) => {
      process.off("disconnect", disconnected);
      done(value);
    };
    process.once("disconnect", disconnected);
    process.once("message", received);
  });
  assertObject(input);
  const { argv, env, allowFailure = false, relayStdout } = input;
  assert10(typeof allowFailure === "boolean");
  assert10(typeof relayStdout === "boolean");
  assert10(Array.isArray(argv) && argv.length > 0 && argv.every((arg) => typeof arg === "string"));
  const environment = stringRecord(env);
  process.stderr.on("error", keepMonitoringAfterParentPipeCloses);
  const [command, ...args] = argv;
  assert10(command !== undefined && command !== "", "実行コマンドがありません");
  await superviseCommand(command, args, {
    stdio: ["inherit", relayStdout ? "pipe" : "inherit", "pipe"],
    cwd: process.cwd(),
    env: environment
  }, { relayStdout, allowFailure });
}
function commandResult(result, failure, cancelledBy, output, allowFailure, childReports, reported, timedOut = false) {
  if ("error" in result) {
    throw result.error;
  }
  if (failure !== undefined) {
    assert10.fail(`子プロセスの終了を確認できません: ${String(failure.error)}`);
  }
  if (timedOut && cancelledBy === undefined) {
    return { ...output, code: null, signal: null, timedOut };
  }
  const failed = allowFailure ? cancellationSignals.some((signal) => signal === result.signal) : result.code !== 0;
  if (cancelledBy !== undefined || failed) {
    if (childReports && result.code === reportedFailureExitCode) {
      throw new FailureAlreadyReported("監視プロセスが診断を表示しました");
    }
    const reason = cancelledBy ?? result.signal ?? result.code;
    assert10.fail(`検査失敗または取消: ${reason}`);
  }
  if (result.signal !== null) {
    console.error(`コマンドが${result.signal}で終わりました`);
  }
  if (!childReports) {
    return { ...output, code: result.code, signal: result.signal, timedOut };
  }
  assert10(reported, "監視プロセスからコマンドの終わり方が届きません");
  return { ...output, ...reported, timedOut };
}
function signalProcessGroup(pgid, signal, kill = (pid, sent) => process.kill(pid, sent), readProcessList = listProcesses) {
  try {
    kill(-pgid, signal);
  } catch (error) {
    if (hasErrorCode(error, "ESRCH")) {
      return;
    }
    if (!hasErrorCode(error, "EPERM")) {
      return { error };
    }
    return deniedGroupFailure(pgid, error, readProcessList);
  }
  return;
}
function deniedGroupFailure(pgid, error, readProcessList) {
  try {
    return countLiveMembers(readProcessList(), pgid) === 0 ? undefined : { error };
  } catch (listError) {
    if (hasErrorCode(listError, "EPERM")) {
      console.error(`プロセスグループ${pgid}の終了を確かめられません。psの起動が拒否されました: ${errorMessage(listError)}`);
      return;
    }
    return {
      error: new Error(`${errorMessage(error)}。プロセスの一覧を読めません: ${errorMessage(listError)}`, { cause: error })
    };
  }
}
function listProcesses() {
  const result = spawnSync2("ps", ["-A", "-o", "pid=,pgid=,stat="], { encoding: "utf8" });
  if (result.error) {
    throw result.error;
  }
  assert10(result.status === 0, `psが${result.signal ?? result.status}で終わりました: ${result.stderr.trim()}`);
  return result.stdout;
}
function countLiveMembers(processList, pgid) {
  return processList.split(`
`).filter((line) => {
    const [, group, stat] = line.trim().split(/\s+/);
    return Number(group) === pgid && stat !== undefined && !stat.startsWith("Z");
  }).length;
}
function relay(output) {
  process.stdout.on("error", () => {
    output.unpipe(process.stdout);
    output.resume();
  });
  output.pipe(process.stdout, { end: false });
}
var relayDrainLimitBytes = 1024 * 1024;
var keptStderrChars = 4096;
function drainRelay(output) {
  output.unpipe(process.stdout);
  let drainedBytes = 0;
  output.on("data", (chunk) => {
    drainedBytes += chunk.length;
    if (drainedBytes > relayDrainLimitBytes) {
      console.error(`出力のpipe: 終了したプロセスの標準出力のpipeへ、別のプロセスが${relayDrainLimitBytes}バイトを超えて書き続けるため、閉じるのを待たずに終えます`);
      output.destroy();
      return;
    }
    if (!process.stdout.destroyed) {
      process.stdout.write(chunk);
    }
  });
  output.resume();
}
async function superviseCommand(executable, args, options, command) {
  const monitorsParent = !("message" in command);
  assert10(!monitorsParent || process.connected, "検査の開始前に親との接続が切れました");
  let firstFailure;
  const stop = (child, signal) => {
    if (child.pid === undefined) {
      return;
    }
    const sent = signal === "SIGHUP" && monitorsParent ? "SIGTERM" : signal;
    const signalFailure = signalProcessGroup(child.pid, sent);
    firstFailure ??= signalFailure;
  };
  let active;
  let cancelledBy;
  let killTimer;
  let pipeWait;
  let limitTimer;
  let timedOut = false;
  let stdout = "";
  let stdoutBytes = 0;
  let stderr = "";
  let reported;
  let reportFailure;
  const cancel = (signal) => {
    const child = active;
    if (child === undefined) {
      return;
    }
    const first = cancelledBy === undefined;
    cancelledBy ??= signal;
    stop(child, signal);
    if (first && monitorsParent) {
      killTimer = setTimeout(() => stop(child, "SIGKILL"), sigkillAfterCancelMs);
      killTimer.unref();
    }
  };
  const terminate = () => cancel("SIGTERM");
  const collect = (chunk) => {
    stdoutBytes += Buffer.byteLength(chunk);
    if (stdoutBytes > 64 * 1024 * 1024) {
      firstFailure ??= { error: new Error("テスト収集の出力が64MiBを超えました") };
      cancel("SIGTERM");
    } else {
      stdout += chunk;
    }
  };
  const sent = (error) => {
    if (error) {
      firstFailure ??= { error };
      cancel("SIGKILL");
    }
  };
  for (const signal of cancellationSignals) {
    process.on(signal, cancel);
  }
  if (monitorsParent) {
    process.on("disconnect", terminate);
  }
  try {
    const result = await new Promise((done) => {
      const child = spawn(executable, args, { ...options, detached: true, serialization: "json" });
      const relayed = monitorsParent && command.relayStdout ? child.stdout : null;
      child.once("error", (error) => done({ error }));
      child.once("close", (code, signal) => {
        active = undefined;
        clearTimeout(killTimer);
        clearTimeout(limitTimer);
        done({ code, signal });
      });
      child.once("exit", () => {
        stop(child, "SIGKILL");
        if (relayed !== null) {
          drainRelay(relayed);
        }
        pipeWait = setTimeout(() => {
          for (const [name, pipe] of [
            ["標準出力", child.stdout],
            ["標準エラー", child.stderr]
          ]) {
            if (pipe !== null && !pipe.readableEnded && !pipe.destroyed) {
              console.error(`出力のpipe: 終了したプロセスの${name}のpipeを、別のプロセスが${pipeCloseWaitMs}ミリ秒たっても開いたままのため、閉じるのを待たずに終えます`);
            }
            pipe?.destroy();
          }
        }, pipeCloseWaitMs);
      });
      assert10(child.stderr);
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        if (!process.stderr.destroyed) {
          process.stderr.write(chunk);
        }
        stderr += chunk.slice(0, Math.max(0, keptStderrChars - stderr.length));
      });
      if (relayed === null) {
        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", collect);
      } else {
        relay(relayed);
      }
      if (!monitorsParent) {
        child.on("message", (message) => {
          try {
            reported = exitStatus(message);
          } catch (error) {
            reportFailure ??= { error };
          }
        });
      }
      active = child;
      if (!monitorsParent) {
        child.send(command.message, sent);
        if (command.timeoutMs !== undefined) {
          limitTimer = setTimeout(() => {
            timedOut = true;
            console.error(`時間の上限（${command.timeoutMs}ミリ秒）を超えたため、コマンドを止めます`);
            stop(child, "SIGTERM");
          }, command.timeoutMs);
        }
      }
    });
    const output = commandResult(result, firstFailure ?? reportFailure, cancelledBy, { stdout, stderr }, monitorsParent && command.allowFailure, !monitorsParent, reported, timedOut);
    if (monitorsParent && process.connected) {
      await sendToParent({ code: output.code, signal: output.signal });
    }
    return output;
  } finally {
    for (const signal of cancellationSignals) {
      process.off(signal, cancel);
    }
    process.off("disconnect", terminate);
    clearTimeout(pipeWait);
    clearTimeout(killTimer);
    clearTimeout(limitTimer);
    if (monitorsParent && process.connected) {
      process.disconnect?.();
    }
  }
}
import assert14 from "node:assert/strict";
import { execFile as execFile2, spawn as spawn2, spawnSync as spawnSync3 } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  existsSync as existsSync8,
  mkdirSync as mkdirSync3,
  readFileSync as readFileSync5,
  realpathSync as realpathSync4,
  rmSync as rmSync4,
  writeFileSync as writeFileSync4
} from "node:fs";
import { dirname as dirname8, join as join14, posix as posix4, relative as relative4, resolve as resolve5, sep as sep4 } from "node:path";
import { isDeepStrictEqual, parseArgs, promisify } from "node:util";
import { fileURLToPath as fileURLToPath2 } from "node:url";
import assert11 from "node:assert/strict";
import {
  realpathSync as realpathSync3,
  fchmodSync,
  lstatSync as lstatSync2,
  readFileSync as readFileSync3,
  writeFileSync as writeFileSync3,
  renameSync as renameSync2,
  rmSync as rmSync2,
  openSync,
  closeSync
} from "node:fs";
import { dirname as dirname6, join as join12, posix as posix3 } from "node:path";
function contents(path) {
  const stat = lstatSync2(path, { throwIfNoEntry: false });
  if (!stat) {
    return null;
  }
  assert11(stat.isFile() && stat.nlink === 1, `通常のファイルだけを変更できます: ${path}`);
  const bytes = readFileSync3(path);
  const text = bytes.toString("utf8");
  assert11(Buffer.from(text).equals(bytes), `UTF-8のファイルが必要です: ${path}`);
  return text;
}
function replace(path, before, after, mode) {
  const lock = path + ".rein-lock";
  const originalMode = mode ?? lstatSync2(path, { throwIfNoEntry: false })?.mode;
  const fd = openSync(lock, "wx", 384);
  let moved = false;
  try {
    if (after !== null) {
      writeFileSync3(fd, after);
      if (originalMode !== undefined) {
        fchmodSync(fd, originalMode & 511);
      }
    }
    assert11(contents(path) === before, `実行中にファイルが変わりました: ${path}`);
    if (after === null) {
      rmSync2(path);
    } else {
      renameSync2(lock, path);
      moved = true;
    }
  } finally {
    closeSync(fd);
    if (!moved) {
      rmSync2(lock, { force: true });
    }
  }
}
function acceptMutation(root, key, reason) {
  const path = join12(root, mutantsRecordFile);
  const before = contents(path);
  const records = JSON.parse(before ?? "{}");
  assert11(isRecord(records), `${mutantsRecordFile}の形式が不正です`);
  for (const [name, entry] of Object.entries(records)) {
    assert11(isRecord(entry) && typeof entry.reason === "string", `記録の理由を読めません: ${name}`);
  }
  if (Object.hasOwn(records, key)) {
    const previous = records[key];
    assert11(isRecord(previous) && previous.reason === reason, `別の理由で記録されています: ${key}`);
    return { added: false };
  }
  const prefix = before?.trimEnd().slice(0, -1).trimEnd() ?? "{";
  const separator = Object.keys(records).length ? "," : "";
  replace(path, before, `${prefix}${separator}
  ${JSON.stringify(key)}: ${JSON.stringify({ reason })}
}
`);
  return { added: true };
}
var lintFile = /(?:^|\/)(?:\.(?:oxlint|eslint)rc(?:\.[\w]+)?|(?:eslint|oxlint)\.config\.[\w]+|biome\.jsonc?|sgconfig\.ya?ml)$|(?:^|\/)(?:ast-grep|rules|rule-tests)\/.+\.ya?ml$/;
function checkLocation(path) {
  assert11(realpathSync3(dirname6(path)) === dirname6(path), `リンク先には書き込めません: ${path}`);
}
function plannedEdits(root, kind, file) {
  const edits = readJson(file);
  assert11(Array.isArray(edits) && edits.length > 0, "空でない差分の配列が必要です");
  const globs = kind === "tests" ? readConfig(root).testGlobs : undefined;
  const paths = new Set;
  return edits.map((edit) => {
    assertObject(edit);
    const { path, before, after } = edit;
    assert11(nonblank(path) && posix3.normalize(path) === path && !paths.has(path), "差分のパスが不正か重複しています");
    paths.add(path);
    assertRepoRelativePath(path);
    assert11(!/(^|\/)(\.git|\.github|node_modules)(\/|$)/i.test(path), `変更できないパスです: ${path}`);
    assert11(globs ? matchesAny(path, globs) && after !== null : lintFile.test(path), `対象外の変更です: ${path}`);
    assert11((before === null || typeof before === "string") && (after === null || typeof after === "string") && before !== after, "beforeとafterには変更前後の全文か不在を表すnullが必要です");
    const target = join12(root, path);
    checkLocation(target);
    assert11(contents(target) === before, `変更前の内容が一致しません: ${path}`);
    return {
      path,
      target,
      before,
      after,
      mode: lstatSync2(target, { throwIfNoEntry: false })?.mode
    };
  });
}
function restore(edits) {
  const conflicts = [];
  for (const { target, before, after, mode } of edits.reverse()) {
    try {
      checkLocation(target);
      replace(target, after, before, mode);
    } catch (error) {
      conflicts.push(errorMessage(error));
    }
  }
  assert11(conflicts.length === 0, `復元できない変更があります: ${conflicts.join("、")}`);
}
async function withEdits(root, kind, file, check) {
  if (file === undefined) {
    return check([]);
  }
  const edits = plannedEdits(root, kind, file);
  const applied = [];
  let keep = false;
  try {
    for (const edit of edits) {
      checkLocation(edit.target);
      replace(edit.target, edit.before, edit.after);
      applied.push(edit);
    }
    const result = await check(edits.map(({ path }) => path));
    for (const { target, after } of edits) {
      checkLocation(target);
      assert11(contents(target) === after, `検査中にファイルが変わりました: ${target}`);
    }
    keep = process.exitCode === undefined || process.exitCode === 0;
    return result;
  } finally {
    if (!keep) {
      restore(applied);
    }
  }
}
import assert12 from "node:assert/strict";
import { existsSync as existsSync7, mkdirSync as mkdirSync2, mkdtempSync, readFileSync as readFileSync4, rmSync as rmSync3 } from "node:fs";
import { dirname as dirname7, join as join13, resolve as resolve4 } from "node:path";
function pendingPath(root) {
  return resolve4(root, gitText(root, ["rev-parse", "--git-dir"]).trim(), "rein/pending-pr.json");
}
function requireSettled(root) {
  const path = pendingPath(root);
  assert12(!existsSync7(path), `PR作成が未完了です。同じimprove prを再実行してください: ${path}`);
}
function worktreeTree(root, dir) {
  const tmp = mkdtempSync(join13(dir, "pr-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join13(tmp, "index") };
    assert12(gitOutput(root, ["read-tree", "HEAD"], env) !== undefined, "HEADを読めません");
    assert12(gitOutput(root, ["add", "--all", "--", ":/"], env) !== undefined, "変更を読めません");
    const tree = gitOutput(root, ["write-tree"], env);
    assert12(nonblank(tree), "変更の内容を記録できません");
    return tree;
  } finally {
    rmSync3(tmp, { recursive: true, force: true });
  }
}
function resume(text, request, prefix) {
  const saved = JSON.parse(text);
  assertObject(saved);
  const { branch, original, parent, tree, index, commit } = saved;
  assert12(saved.request === request, "未完了のPRと引数・本文・取り込み先・originが一致しません");
  assert12(nonblank(branch) && branch.startsWith(prefix) && /^\d{14}$/.test(branch.slice(prefix.length)) && typeof original === "string" && nonblank(parent) && nonblank(tree) && nonblank(index) && (commit === undefined || nonblank(commit)), "PRの再開記録を読めません");
  return { branch, original, parent, tree, index, request, commit };
}
function commitChanges(root, saved, title) {
  const { branch, parent, tree } = saved;
  const current = gitText(root, ["branch", "--show-current"]).trim();
  const head = gitText(root, ["rev-parse", "HEAD"]).trim();
  if (current !== branch) {
    assert12(saved.commit === undefined && current === saved.original && head === parent, "再開するbranchと一致しません");
    gitText(root, ["switch", "--create", branch]);
  }
  if (head === parent && saved.commit === undefined) {
    gitText(root, ["add", "--all", "--", ":/"]);
    assert12(gitText(root, ["write-tree"]).trim() === tree, "commit前に差分が変わりました");
    gitText(root, ["commit", "--message", title]);
  }
  const commit = gitText(root, ["rev-parse", "HEAD"]).trim();
  assert12(saved.commit === undefined || saved.commit === commit, "再開するcommitと一致しません");
  assert12(gitText(root, ["log", "-1", "--format=%P%n%T%n%B"]).trim() === `${parent}
${tree}
${title.trim()}`, "commitの親・内容・題が変わっています");
  assert12(!gitText(root, ["status", "--porcelain"]), "commit後に新しい変更があります");
  return commit;
}
function preparePullRequest(root, prefix, title, requestData) {
  const path = pendingPath(root);
  mkdirSync2(dirname7(path), { recursive: true });
  const request = sha256(JSON.stringify([
    root,
    prefix,
    title,
    gitText(root, ["remote", "get-url", "origin"]),
    gitText(root, ["remote", "get-url", "--push", "origin"]),
    ...requestData
  ]));
  const previous = existsSync7(path) ? readFileSync4(path, "utf8") : null;
  const tree = worktreeTree(root, dirname7(path));
  const saved = previous === null ? {
    branch: prefix + new Date().toISOString().replaceAll(/\D/g, "").slice(0, 14),
    index: gitText(root, ["write-tree"]).trim(),
    original: gitText(root, ["branch", "--show-current"]).trim(),
    parent: gitText(root, ["rev-parse", "HEAD"]).trim(),
    tree,
    request
  } : resume(previous, request, prefix);
  assert12(saved.tree === tree, "未完了のPRと作業ツリーの内容が一致しません");
  const index = gitText(root, ["write-tree"]).trim();
  assert12(index === saved.index || index === tree, "ステージ済みの内容が変わったため再開しません");
  if (previous === null) {
    replace(path, null, JSON.stringify(saved));
  }
  const commit = commitChanges(root, saved, title);
  if (saved.commit === undefined) {
    replace(path, previous ?? JSON.stringify(saved), JSON.stringify({ ...saved, commit }));
  }
  const branch = saved.branch;
  const remote = gitText(root, ["ls-remote", "--heads", "origin", `refs/heads/${branch}`]).trim();
  assert12(remote === "" || remote === `${commit}	refs/heads/${branch}`, "originのbranchが別のcommitを指しています");
  return { path, branch, commit, resuming: previous !== null, needsPush: remote === "" };
}
import assert13 from "node:assert/strict";
async function changesOutsideImprovement(root, config) {
  const changes = await changesWithStatus(root, comparisonBase(root, config));
  return changes.flatMap(({ status, path }) => {
    if (path.startsWith("../")) {
      return [`${path}（package.jsonのディレクトリの外の変更）`];
    }
    if (path.startsWith(".github/")) {
      return [`${path}（.github/の下の変更）`];
    }
    if (status === "A") {
      return [];
    }
    if (status === "D") {
      return [`${path}（比較元にあるファイルの削除）`];
    }
    const editable = status === "M" && (path === mutantsRecordFile || matchesAny(path, config.testGlobs));
    return editable ? [] : [`${path}（テストのファイルと${mutantsRecordFile}の外の変更）`];
  });
}
async function assertNoChangesOutsideImprovement(root, config) {
  const outside = await changesOutsideImprovement(root, config);
  assert13(outside.length === 0, `改善の処理が変えてよいファイルの外の変更があります: ${outside.join(", ")}`);
}
var forms = {
  start: "start <tests|lint>",
  findings: "findings",
  accept: "accept --key <鍵> --reason <理由>",
  review: "review <収集結果> --items <起点候補>",
  diagnose: "diagnose <件数>",
  verify: "verify <モジュール> --key <鍵> [--items <差分>]",
  apply: "apply lint --items <差分> -- <検査>",
  scan: "scan --module <モジュール> [--timeout-ms <ミリ秒>]",
  count: "count <収集結果> --items <指摘>",
  "ast-grep-init": "ast-grep-init",
  body: "body <tests|lint|review|report>",
  pr: "pr <tests|lint> --title <題> --body-file <本文のファイル> [--path <変えたパス>]...",
  run: "run <tests|lint> [--module <モジュールのpathspec>]... -- <エージェントのコマンド>",
  finish: "finish tests --exit <0|1>",
  finishLint: "finish lint --exit <0|1> --body-file <報告のファイル>"
};
var usage = `improveは${Object.values(forms).map((form) => `「improve ${form}」`).join("か")}の形で呼びます`;
var branchPrefixes = { tests: "rein/improve-tests-", lint: "rein/improve-lint-" };
var requiredScripts = { tests: "mutation", lint: "check:feedback" };
var astGrepPackage = "@ast-grep/cli";
var astGrepConfig = "sgconfig.yml";
var astGrepDirectories = {
  ruleDirectory: "ast-grep/rules",
  testDirectory: "ast-grep/rule-tests"
};
var astGrepScanBeforeFeedback = "ast-grep scan && ";
var lintCommands = {
  npm: {
    checkFeedback: "npm run check:feedback",
    astGrep: "npx ast-grep",
    install: ["install", "--save-dev", "--save-exact", astGrepPackage]
  },
  pnpm: {
    checkFeedback: "pnpm check:feedback",
    astGrep: "pnpm exec ast-grep",
    install: [
      "add",
      "--save-dev",
      "--save-exact",
      `--allow-build=${astGrepPackage}`,
      astGrepPackage
    ]
  },
  bun: {
    checkFeedback: "bun run check:feedback",
    astGrep: "bun x ast-grep",
    install: ["add", "--dev", "--exact", "--trust", astGrepPackage]
  }
};
var bodySections = {
  tests: [
    ["埋めた壊し方", "鍵、パスと行、規則、置き換えの前後、足したテスト、--keyで確かめたverdict"],
    ["記録へ足した壊し方", "鍵、パスと行、置き換えの前後、動作が変わらない理由"],
    ["埋めていない壊し方", "鍵、パスと行、置き換えの前後、埋めなかった理由"],
    [
      "飛ばしたモジュール",
      "未完了に数えたモジュールのパスと、mutationが非ゼロで終わった理由か、時間の上限で止めたこと。一覧のJSONのerrorsがあれば、各壊し方の鍵、パスと行、reason"
    ]
  ],
  lint: [
    [
      "足した規則",
      "規則の名前、表した道具（既存のlinterかast-grep）、強さ、既存のコードで当たった件数"
    ],
    ["元になった指摘", "規則ごとに、指摘が出たPRの番号と、コメントのURLか、revertのcommit"],
    [
      "規則を確かめた結果",
      "規則ごとに、違反の例と許容の例、実行したコマンド、違反の例だけを報告した結果"
    ],
    ["閾値に届かない候補", "指摘の中身と、指摘が出たPRの番号"],
    ["表せなかった指摘", "指摘の中身、指摘が出たPRの番号、規則にしなかった理由"]
  ],
  review: [
    ["見直した規則", "規則の名前と、規則を足したPRの番号"],
    [
      "判断と理由",
      "規則ごとの判断（維持、対象の限定、書き方の修正、撤回、保留）と理由。読んだPRの番号、同じ指摘、抑える指示とその理由"
    ],
    [
      "変える前と後の診断の件数",
      "限定、書き方の修正、撤回を提案する規則ごとに、違反の例、許容の例、既存のコードの診断の件数を、変える前と後で並べる"
    ],
    ["利用者に尋ねたいこと", "保留にした規則で、確かめたい点"]
  ],
  report: [
    [
      "見直した規則",
      "規則ごとに、規則の名前、判断、理由。保留では確かめたい点。中身を集める前に終わったら「<理由>のため数えていない」"
    ],
    [
      "候補",
      "閾値に届かない指摘の中身と、指摘が出たPRの番号。中身を集める前に終わったら「<理由>のため数えていない」"
    ],
    [
      "採らなかった指摘",
      "PRの本文が直さなかった、または採らなかったと書いた指摘の中身と、指摘が出たPRの番号。規則にするかは利用者が決める。中身を集める前に終わったら「<理由>のため数えていない」"
    ]
  ]
};
var unfilledSection = (guide) => `<${guide}。該当がなければ「なし」>`;
function bodyTemplate(kind, filled = {}) {
  return bodySections[kind].map(([heading, guide]) => `## ${heading}

${filled[heading] ?? unfilledSection(guide)}`).join(`

`);
}
function bodyProblems(body, kind) {
  const lines = new Set(body.split(/\r?\n/).map((line) => line.trim()));
  return bodySections[kind].flatMap(([heading, guide]) => {
    if (!lines.has(`## ${heading}`)) {
      return [`「## ${heading}」の節がありません`];
    }
    return lines.has(unfilledSection(guide)) ? [`「## ${heading}」の節を埋めていません`] : [];
  });
}
function assertBodyFilled(body, kind) {
  const candidates = kind === "tests" ? ["tests"] : ["lint", "review"];
  const problems = candidates.map((candidate) => ({
    candidate,
    found: bodyProblems(body, candidate)
  }));
  assert14(problems.some(({ found }) => found.length === 0), `PRの本文が「improve body」の雛形の節を持っていません
${problems.map(({ candidate, found }) => `improve body ${candidate}: ${found.join("、")}`).join(`
`)}`);
}
var outputLimit = 64 * 1024 * 1024;
var readPullRequestsAtOnce = 10;
var pullRequestsReadForFindings = 100;
var execute = promisify(execFile2);
async function gh(root, args) {
  const { stdout } = await execute("gh", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: outputLimit
  });
  return stdout;
}
async function ghJson(root, args) {
  return JSON.parse(await gh(root, args));
}
function records(value, message = "ghの出力が配列ではありません") {
  assert14(Array.isArray(value), message);
  return value.map((entry) => {
    assertObject(entry);
    return entry;
  });
}
var text = (value) => typeof value === "string" ? value : "";
var login = (value) => isRecord(value) ? text(value.login) : "";
async function defaultBranch(root) {
  const name = await gh(root, [
    "repo",
    "view",
    "--json",
    "defaultBranchRef",
    "--jq",
    ".defaultBranchRef.name"
  ]);
  return name.trim();
}
async function start(root, kind, manager) {
  requireSettled(root);
  const script = requiredScripts[kind];
  assert14(typeof packageScripts(root)[script] === "string", `package.jsonのscriptsに${script}がありません`);
  const changed = gitText(root, ["status", "--porcelain"]);
  assert14(changed === "", `作業ツリーに変更があります
${changed}`);
  await gh(root, ["auth", "status"]);
  const open = await ghJson(root, [
    "pr",
    "list",
    "--state",
    "open",
    "--limit",
    "1000",
    "--json",
    "headRefName"
  ]);
  const openPullRequests = records(open).map((pullRequest) => text(pullRequest.headRefName)).filter((branch) => Object.values(branchPrefixes).some((prefix) => branch.startsWith(prefix)));
  if (openPullRequests.length > 0) {
    return { proceed: false, openPullRequests };
  }
  const { checkFeedback, astGrep } = lintCommands[manager];
  const steps = improvementSteps(kind, readConfig(root).runner);
  const path = evidencePath(root, kind);
  mkdirSync3(dirname8(path), { recursive: true });
  writeFileSync4(path, "");
  return kind === "lint" ? { proceed: true, steps, commands: { checkFeedback, astGrep } } : { proceed: true, steps };
}
function feedbackScript(root) {
  const feedback = packageScripts(root)["check:feedback"];
  assert14(typeof feedback === "string", "package.jsonのscriptsにcheck:feedbackがありません");
  return feedback;
}
function initAstGrep(root, manager) {
  if (existsSync8(join14(root, astGrepConfig))) {
    return { created: false };
  }
  const feedback = feedbackScript(root);
  const installed = spawnSync3(manager, lintCommands[manager].install, {
    cwd: root,
    stdio: ["ignore", 2, 2]
  });
  assert14(installed.status === 0, `${astGrepPackage}を入れられません。何も足していません`);
  const packagePath = join14(root, "package.json");
  const pkg = readObject(packagePath);
  const scripts = {
    ...packageScripts(root),
    "check:feedback": astGrepScanBeforeFeedback + feedback
  };
  writeFileSync4(packagePath, `${JSON.stringify({ ...pkg, scripts }, null, 2)}
`);
  const { ruleDirectory, testDirectory } = astGrepDirectories;
  mkdirSync3(join14(root, ruleDirectory), { recursive: true });
  mkdirSync3(join14(root, testDirectory), { recursive: true });
  writeFileSync4(join14(root, astGrepConfig), `ruleDirs:
  - ${ruleDirectory}
testConfigs:
  - testDir: ${testDirectory}
`);
  return { created: true, ...astGrepDirectories };
}
function withoutAstGrepSetup(pkg, feedbackAtHead) {
  const devDependencies = Object.fromEntries(Object.entries(isRecord(pkg.devDependencies) ? pkg.devDependencies : {}).filter(([name]) => name !== astGrepPackage));
  const scripts = isRecord(pkg.scripts) ? pkg.scripts : {};
  const trusted = Array.isArray(pkg.trustedDependencies) ? pkg.trustedDependencies : [];
  return {
    ...pkg,
    devDependencies,
    scripts: {
      ...scripts,
      "check:feedback": scripts["check:feedback"] === astGrepScanBeforeFeedback + feedbackAtHead ? feedbackAtHead : scripts["check:feedback"]
    },
    trustedDependencies: trusted.filter((name) => name !== astGrepPackage).map(String).sort()
  };
}
function lintChangesOutsideDeclared(root, changed, paths) {
  let installedAstGrep = false;
  if (changed.includes("package.json")) {
    const atHead = JSON.parse(gitText(root, ["show", "HEAD:./package.json"]));
    assertObject(atHead);
    const now = readObject(join14(root, "package.json"));
    const feedbackAtHead = isRecord(atHead.scripts) ? atHead.scripts["check:feedback"] : undefined;
    assert14(typeof feedbackAtHead === "string", "HEADのpackage.jsonのscriptsにcheck:feedbackがありません");
    assert14(isDeepStrictEqual(withoutAstGrepSetup(atHead, feedbackAtHead), withoutAstGrepSetup(now, feedbackAtHead)), `package.jsonに、${astGrepPackage}の追加とcheck:feedbackの先頭の「${astGrepScanBeforeFeedback.trim()}」のほかの変更があります`);
    const has = (pkg) => isRecord(pkg.devDependencies) && (astGrepPackage in pkg.devDependencies);
    installedAstGrep = has(now) && !has(atHead);
  }
  const installFiles = new Set([...lockfileNames, "pnpm-workspace.yaml"]);
  const declared = new Set(paths.map((path) => posix4.normalize(path)));
  return changed.filter((path) => !declared.has(path) && path !== "package.json" && path !== astGrepConfig && !path.startsWith("ast-grep/") && !(installedAstGrep && installFiles.has(posix4.basename(path))));
}
async function pullRequestDetails(root, number) {
  const [viewed, reviewComments] = await Promise.all([
    ghJson(root, ["pr", "view", String(number), "--json", "body,reviews,comments,files"]),
    gh(root, [
      "api",
      "--paginate",
      `repos/{owner}/{repo}/pulls/${number}/comments`,
      "--jq",
      ".[] | {author: .user.login, body, path, line, url: .html_url}"
    ])
  ]);
  assertObject(viewed);
  return {
    body: text(viewed.body),
    reviews: records(viewed.reviews).map((review) => ({
      author: login(review.author),
      state: text(review.state),
      body: text(review.body)
    })),
    comments: records(viewed.comments).map((comment) => ({
      author: login(comment.author),
      body: text(comment.body),
      url: text(comment.url)
    })),
    reviewComments: reviewComments.split(`
`).filter(Boolean).map((line) => JSON.parse(line)),
    files: records(viewed.files).map((file) => text(file.path))
  };
}
async function inBatches(items, read) {
  function* batches() {
    for (let index = 0;index < items.length; index += readPullRequestsAtOnce) {
      yield items.slice(index, index + readPullRequestsAtOnce);
    }
  }
  const results = await Array.fromAsync(batches(), (batch) => Promise.all(batch.map(read)));
  return results.flat();
}
function revertsSince(root, since) {
  return gitText(root, [
    "log",
    `--since=${since}`,
    "--format=%H%x00%s%x00%b%x01",
    '--grep=^Revert "',
    "HEAD"
  ]).split("\x01").map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const [commit = "", subject = "", body = ""] = entry.split("\x00");
    return {
      commit,
      subject,
      reverted: /This reverts commit ([0-9a-f]{7,64})/.exec(body)?.[1],
      body: body.trim()
    };
  });
}
async function findings(root) {
  const base = await defaultBranch(root);
  const listed = await ghJson(root, [
    "pr",
    "list",
    "--state",
    "merged",
    "--base",
    base,
    "--limit",
    "1000",
    "--json",
    "number,mergedAt,headRefName"
  ]);
  const merged = records(listed).map((pullRequest) => ({
    number: Number(pullRequest.number),
    mergedAt: text(pullRequest.mergedAt),
    headRefName: text(pullRequest.headRefName)
  })).sort((a, b) => b.mergedAt.localeCompare(a.mergedAt));
  const read = merged.slice(0, pullRequestsReadForFindings);
  const pullRequests = await inBatches(read, async (pullRequest) => ({
    ...pullRequest,
    ...await pullRequestDetails(root, pullRequest.number)
  }));
  const oldest = read.at(-1);
  const reverts = await inBatches(oldest ? revertsSince(root, oldest.mergedAt) : [], async (revert) => {
    const found = revert.reverted === undefined ? [] : await ghJson(root, [
      "pr",
      "list",
      "--state",
      "merged",
      "--search",
      revert.reverted,
      "--json",
      "number"
    ]);
    return {
      ...revert,
      pullRequests: records(found).map((pullRequest) => Number(pullRequest.number))
    };
  });
  return { merged, pullRequests, reverts };
}
function reviewOrigins(source, items) {
  const merged = records(source.merged).map(({ number, headRefName, mergedAt }) => {
    assert14(nonblank(headRefName) && nonblank(mergedAt) && Number.isFinite(Date.parse(mergedAt)), "mergeしたPRの情報が不足しています");
    return { number: prNumber(number), headRefName, time: Date.parse(mergedAt) };
  });
  const origins = new Map;
  for (const { rule, pr } of records(items, "起点候補の配列が必要です")) {
    assert14(nonblank(rule), "規則名が必要です");
    const candidate = merged.find((entry) => entry.number === pr);
    assert14(candidate !== undefined && candidate.headRefName.startsWith(branchPrefixes.lint), `改善のPRを確認できません: ${String(pr)}`);
    const previous = origins.get(rule);
    if (!previous || previous.time < candidate.time) {
      origins.set(rule, candidate);
    }
  }
  return [...origins].map(([rule, origin]) => ({
    rule,
    origin: origin.number,
    prs: merged.filter((entry) => entry.time > origin.time).map((entry) => entry.number)
  }));
}
function mutationItem(item, name) {
  return isRecord(item) && nonblank(item.key) && nonblank(item.path) && Number.isSafeInteger(item.line) && nonblank(item.rule) && typeof item.original === "string" && typeof item.replacement === "string" && (name !== "errors" || nonblank(item.reason));
}
function mutationList(stdout) {
  const report = tryRead(() => JSON.parse(stdout));
  if (!isRecord(report)) {
    return;
  }
  for (const name of ["survived", "uncovered", "timedOut", "errors"]) {
    const items = report[name];
    if (!Array.isArray(items) || !items.every((item) => mutationItem(item, name))) {
      return;
    }
  }
  return report;
}
function checkModule(root, path) {
  assert14(nonblank(path) && !path.startsWith("-"), usage);
  assertRepoRelativePath(repoPath(root, path));
}
function runMutation(root, manager, args, timeoutMs) {
  const run = commandRunner(fileURLToPath2(import.meta.url), "mutationを同じ引数で再実行");
  const prefix = manager === "bun" ? ["bun", "run", "mutation"] : [manager, "-s", "run", "mutation", ...manager === "npm" ? ["--"] : []];
  return run([...prefix, ...args], { cwd: root, stdout: "capture", allowFailure: true, timeoutMs });
}
async function scanModules(root, manager, modules, timeoutMs) {
  for (const path of modules) {
    checkModule(root, path);
  }
  const results = [];
  const incomplete = [];
  await Array.fromAsync(modules, async (module) => {
    const { stdout, code, signal, timedOut } = await runMutation(root, manager, [module], timeoutMs);
    const report = mutationList(stdout);
    if (report) {
      results.push({ module, report });
    }
    if (timedOut) {
      incomplete.push({ module, reason: "時間切れ" });
    } else if (code !== 0) {
      incomplete.push({ module, reason: `終了${signal ?? code}` });
    } else if (!report) {
      incomplete.push({ module, reason: "一覧のJSONを読めません" });
    }
  });
  if (incomplete.length > 0) {
    process.exitCode = 1;
  }
  return { results, incomplete };
}
function prNumber(value) {
  assert14(typeof value === "number" && Number.isSafeInteger(value) && value > 0, "PR番号は正の整数で指定してください");
  return value;
}
function countFindings(source, items) {
  const known = new Set(records(source.pullRequests).map((pr) => prNumber(pr.number)));
  for (const revert of records(source.reverts)) {
    assert14(Array.isArray(revert.pullRequests), "revertのPR番号の配列が必要です");
    for (const number of revert.pullRequests) {
      known.add(prNumber(number));
    }
  }
  const groups = new Map;
  for (const item of records(items, "指摘の配列が必要です")) {
    const { issue, pr } = item;
    assert14(nonblank(issue), "指摘の名前が必要です");
    const number = prNumber(pr);
    assert14(known.has(number), `収集結果にないPRです: ${number}`);
    const prs = groups.get(issue) ?? new Set;
    prs.add(number);
    groups.set(issue, prs);
  }
  const counted = [...groups].map(([issue, prs]) => ({
    issue,
    prs: [...prs].sort((a, b) => a - b)
  }));
  return {
    rules: counted.filter(({ prs }) => prs.length >= 2),
    candidates: counted.filter(({ prs }) => prs.length === 1)
  };
}
var codeFile = /\.(?:[cm]?[jt]s|[jt]sx)$/;
var configFile = /(?:^|\/)(?:\.[^/]+|[^/]+\.config\.[^/]+)$/;
function fileOutsideCheckout(root, bodyFile, option = "--body-file") {
  const top = realpathSync4(gitText(root, ["rev-parse", "--show-toplevel"]).trim());
  const body = realpathSync4(resolve5(root, bodyFile));
  assert14(relative4(top, body).startsWith(".." + sep4), `${option}はcheckoutの外に置いてください: ${bodyFile}`);
  return body;
}
async function checkPullRequest(root, kind, manager, paths) {
  const feedback = spawnSync3(manager, ["run", "check:feedback"], {
    cwd: root,
    stdio: ["ignore", 2, 2]
  });
  assert14(feedback.status === 0, "check:feedbackが通りません。PRを作りません");
  if (kind === "tests") {
    await assertNoChangesOutsideImprovement(root, readConfig(root));
  }
  const changed = (await changesWithStatus(root, "HEAD")).map(({ path }) => path);
  assert14(changed.length > 0, "作業ツリーに変更がありません。PRを作りません");
  if (kind === "lint") {
    const code = paths.map((path) => posix4.normalize(path)).filter((path) => codeFile.test(path) && !configFile.test(path));
    assert14(code.length === 0, `--pathに、linterの設定でないコードのファイルがあります: ${code.join(", ")}`);
    const undeclared = lintChangesOutsideDeclared(root, changed, paths);
    assert14(undeclared.length === 0, `--pathに無い変更があります: ${undeclared.join(", ")}`);
  }
}
async function existingDraft(root, branch, base, commit) {
  const matches = records(await ghJson(root, [
    "pr",
    "list",
    "--head",
    branch,
    "--state",
    "all",
    "--json",
    "headRefName,headRefOid,baseRefName,isDraft,isCrossRepository,state,url"
  ]));
  if (matches.length === 0) {
    return;
  }
  const [pr] = matches;
  assert14(matches.length === 1 && pr && pr.headRefName === branch && pr.headRefOid === commit && pr.baseRefName === base && pr.isDraft === true && pr.isCrossRepository === false && pr.state === "OPEN" && nonblank(pr.url), "既存PRが再開するdraft PRと一致しません");
  return pr.url;
}
async function openPullRequest(root, kind, manager, { title, bodyFile, paths }) {
  const body = fileOutsideCheckout(root, bodyFile);
  const bodyText = readFileSync5(body, "utf8");
  assertBodyFilled(bodyText, kind);
  if (!existsSync8(pendingPath(root))) {
    await checkPullRequest(root, kind, manager, paths);
  }
  const base = await defaultBranch(root);
  const { path, branch, commit, resuming, needsPush } = preparePullRequest(root, branchPrefixes[kind], title, [base, bodyText, ...paths]);
  const existing = resuming ? await existingDraft(root, branch, base, commit) : undefined;
  if (needsPush) {
    assert14(existing === undefined, "既存PRのbranchがoriginにありません");
    gitText(root, ["push", "--set-upstream", "origin", branch]);
  }
  assert14(readFileSync5(body, "utf8") === bodyText, "PRの本文が変わりました");
  const url = existing ?? await gh(root, [
    "pr",
    "create",
    "--draft",
    "--base",
    base,
    "--head",
    branch,
    "--title",
    title,
    "--body-file",
    body
  ]);
  assert14(nonblank(url), "PRのURLを取得できません");
  rmSync4(path);
  return { branch, url: url.trim() };
}
function improvementSteps(kind, runner) {
  const steps = kind === "tests" ? [
    forms.scan,
    "非ゼロでもresultsを調べ、incomplete・errorsは報告。survived・uncoveredのchildProcessは先に差分なしで再検査。検出済み・観測不能は理由を残す。",
    forms.verify,
    "製品を変えず独立した期待値で境界を検査。未検出の再試行は1回。同等・無価値な変異だけ理由付きで受容。",
    forms.accept,
    "検出・記録を追加した場合のみ: body tests → pr tests --title <題> --body-file <本文>",
    forms.finish
  ] : [
    forms.findings,
    "mergedのrein/improve-lint-*で現役の規則を[{rule,pr}]にし、prsの差分と議論を確認。誤検知は限定、再発は修正か撤回、不明は保留。変更時は診断の前後をbody reviewに記し新規集計を省く。",
    forms.review,
    "採用された機械判定可能な修正依頼だけを[{issue,pr}]にまとめる。revertは元PRへ。未採用・主観・bot・CIは除外。",
    forms.count,
    "rulesのみ。既存lint優先、型依存は型認識lint限定。他は必要ならast-grep-init。違反・許容・既存の診断件数{invalid,valid,existing}からseverityを決める。",
    forms.diagnose,
    forms.apply,
    "提案時のみ: body lintまたはbody review → pr lint --title <題> --body-file <本文> [--path <自分で変えた設定>]...",
    "提案なしでもbody reportを埋める。未集計なら理由を記す。",
    forms.finishLint
  ];
  return [
    `${runner === "bun" ? "bun" : "node"} scripts/rein/runtime.mjs improve`,
    "作業ファイルはcheckout外。差分は[{path,before,after}]の全文JSON（不在はnull）。本文・報告は雛形を補完。競合は上書きせず、merge禁止。未完了・失敗はexit 1、成功は0。",
    ...steps
  ];
}
function evidencePath(root, kind) {
  return join14(dirname8(resultPath(root)), `improve-${kind}.jsonl`);
}
function recordEvidence(root, kind, entry) {
  const path = tryRead(() => evidencePath(root, kind));
  if (path !== undefined && existsSync8(path)) {
    appendFileSync(path, JSON.stringify(entry) + `
`);
  }
}
function reportSections(root, kind) {
  if (kind === "review") {
    return {};
  }
  const path = tryRead(() => evidencePath(root, kind === "tests" ? "tests" : "lint"));
  if (path === undefined || !existsSync8(path)) {
    return {};
  }
  const entries = readFileSync5(path, "utf8").split(`
`).filter(Boolean).map((line) => {
    const entry = JSON.parse(line);
    assertObject(entry);
    return entry;
  });
  if (kind !== "tests") {
    const candidates = text(entries.at(-1)?.candidates);
    return candidates ? { 候補: candidates, 閾値に届かない候補: candidates } : {};
  }
  return verificationSections(entries);
}
function verificationDetails(report) {
  return mutationItem(report, "verify") ? `${text(report.path)}:${String(report.line)} ${text(report.rule)} ${JSON.stringify(report.original)} → ${JSON.stringify(report.replacement)}` : "";
}
function verificationResult(entry, item, edits) {
  const { verdict, detected, unobserved } = entry;
  if (unobserved === true) {
    return `${text(verdict)}（観測不能）`;
  }
  if (detected !== true) {
    if (entry.edited !== true && (verdict === "survived" || verdict === "uncovered")) {
      item.missedAt = edits.length;
    }
    return verdict === "killed" ? "killed（検証失敗）" : text(verdict);
  }
  if (edits.length === 0 || item.existing) {
    item.existing = true;
    return "killed（既存テストで検出済み）";
  }
  const from = entry.edited === true ? edits.length - 1 : item.missedAt;
  if (from !== undefined && from < edits.length && !item.added) {
    item.added = true;
    const files = [...new Set(edits.slice(from).flat())];
    item.details = [text(entry.details), ...files].filter(Boolean).join("、");
  }
  return item.added ? "killed" : "killed（変更前の検出状況は未確認）";
}
function verificationSections(entries) {
  const attempts = new Map;
  const edits = [];
  for (const entry of entries) {
    const { module, key, details, paths } = entry;
    if (entry.detected === true && entry.edited === true) {
      edits.push(isStringArray(paths) ? paths : []);
    }
    const id = JSON.stringify([module, key]);
    const item = attempts.get(id) ?? {
      id: `${text(module)} ${text(key)}`,
      history: [],
      existing: false,
      added: false,
      details: text(details)
    };
    if (entry.detected !== true) {
      item.added = false;
    }
    item.history.push(verificationResult(entry, item, edits));
    attempts.set(id, item);
  }
  const filled = {};
  for (const { id, history, added, details } of attempts.values()) {
    const heading = added ? "埋めた壊し方" : "埋めていない壊し方";
    filled[heading] = [
      filled[heading],
      [`- ${id}: ${history.join(" → ")}`, details].filter(Boolean).join("、")
    ].filter(Boolean).join(`
`);
  }
  return filled;
}
function resultPath(root) {
  return resolve5(root, gitText(root, ["rev-parse", "--git-dir"]).trim(), "rein/improve-result.json");
}
function finish(root, kind, exit, bodyFile) {
  let report;
  if (bodyFile !== undefined) {
    report = readFileSync5(fileOutsideCheckout(root, bodyFile), "utf8");
    const problems = bodyProblems(report, "report");
    assert14(problems.length === 0, `報告が「improve body report」の雛形の節を持っていません: ${problems.join("、")}`);
  }
  const path = resultPath(root);
  mkdirSync3(dirname8(path), { recursive: true });
  writeFileSync4(path, `${JSON.stringify({ kind, exit, report })}
`);
  rmSync4(evidencePath(root, kind), { force: true });
  return report;
}
function readResult(path, kind) {
  let result;
  try {
    result = JSON.parse(readFileSync5(path, "utf8"));
  } catch (error) {
    assert14(!hasErrorCode(error, "ENOENT"), `エージェントが「improve finish ${kind}」を呼ばずに終わりました`);
    throw new Error(`improve finishの結果を読めません: ${path}`, { cause: error });
  }
  assert14(isRecord(result) && (result.exit === 0 || result.exit === 1), `improve finishの結果を読めません: ${path}`);
  assert14(result.kind === kind, `エージェントが「improve finish ${String(result.kind)}」を呼びました。「improve finish ${kind}」ではありません`);
  assert14(kind === "tests" || typeof result.report === "string", `improve finishの結果に報告がありません: ${path}`);
  return { exit: result.exit, report: kind === "lint" ? String(result.report) : undefined };
}
async function runAgent(root, manager, kind, modulePathspecs, command) {
  requireSettled(root);
  const result = resultPath(root);
  rmSync4(result, { force: true });
  gitText(root, ["fetch", "origin"]);
  gitText(root, ["checkout", "--detach", `origin/${await defaultBranch(root)}`]);
  const prompt = [];
  if (kind === "tests") {
    const since = gitText(root, ["rev-list", "-1", "--before=7 days ago", "HEAD"]).trim();
    const modules = gitText(root, since === "" ? ["ls-files", "-z", "--", ...modulePathspecs] : [
      "diff",
      "--name-only",
      "--relative",
      "--diff-filter=AM",
      "-z",
      since,
      "HEAD",
      "--",
      ...modulePathspecs
    ]).split("\x00").filter(Boolean);
    if (modules.length === 0) {
      console.error("直近7日に追加・変更したモジュールがありません。エージェントを起動しません");
      return;
    }
    prompt.push(`モジュール: ${modules.join(" ")}`);
  }
  const plan = await start(root, kind, manager);
  if (!plan.proceed) {
    const reason = `改善PRが開いているため数えていない: ${plan.openPullRequests.join("、")}`;
    console.error(reason);
    if (kind === "lint") {
      console.log(bodyTemplate("report", Object.fromEntries(bodySections.report.map(([heading]) => [heading, reason]))));
    }
    return;
  }
  prompt.unshift(...plan.steps);
  if (plan.commands) {
    prompt.push(JSON.stringify(plan.commands));
  }
  const [file = "", ...leading] = command;
  try {
    const agent = spawn2(file, [...leading, prompt.join(`
`)], { cwd: root, stdio: "inherit" });
    await once(agent, "close");
    const { exit, report } = readResult(result, kind);
    if (report !== undefined) {
      console.log(report);
    }
    process.exitCode = exit;
  } finally {
    rmSync4(evidencePath(root, kind), { force: true });
    rmSync4(result, { force: true });
  }
}
var isKind = (kind) => kind === "tests" || kind === "lint";
var optionsWithin = ({ options }, allowed) => Object.keys(options).every((option) => allowed.includes(option));
var actions = {
  accept(call) {
    const { key, reason } = call.options;
    assert14(call.kind === undefined && nonblank(key) && nonblank(reason) && optionsWithin(call, ["key", "reason"]), usage);
    return acceptMutation(call.root, key, reason);
  },
  apply(call) {
    const {
      root,
      command,
      options: { items }
    } = call;
    assert14(call.kind === "lint" && nonblank(items) && command !== undefined && command.length > 0 && optionsWithin(call, ["items"]), usage);
    return withEdits(root, "lint", fileOutsideCheckout(root, items, "--items"), async () => {
      const run = commandRunner(fileURLToPath2(import.meta.url), "差分と検査を確認してimprove apply lintを再実行");
      async function check(argv, message) {
        const { code, stdout } = await run(argv, {
          cwd: root,
          stdout: "capture",
          allowFailure: true
        });
        process.stderr.write(stdout);
        assert14(code === 0, message);
      }
      await check(command, "規則の検査に失敗しました");
      const feedback = [call.manager, "run", "check:feedback"];
      if (!isDeepStrictEqual(command, feedback)) {
        await check(feedback, "check:feedbackが通りません");
      }
      return { applied: true };
    });
  },
  async verify(call) {
    const {
      root,
      manager,
      kind,
      options: { key, items }
    } = call;
    assert14(nonblank(kind) && nonblank(key) && optionsWithin(call, ["key", "items"]), usage);
    checkModule(root, kind);
    const verified = await withEdits(root, "tests", items === undefined ? undefined : fileOutsideCheckout(root, items, "--items"), async (paths) => {
      const { stdout, code } = await runMutation(root, manager, [kind, "--key", key]);
      const report = JSON.parse(stdout);
      assertObject(report);
      assert14(report.key === key && nonblank(report.verdict), "指定した鍵の判定を読めません");
      const detected = code === 0 && report.verdict === "killed" && report.unobserved === undefined;
      if (!detected) {
        process.exitCode = 1;
      }
      return { report, detected, paths };
    });
    recordEvidence(root, "tests", {
      module: kind,
      key,
      verdict: verified.report.verdict,
      detected: verified.detected,
      unobserved: verified.report.unobserved !== undefined,
      edited: verified.paths.length > 0,
      paths: verified.detected ? verified.paths : [],
      details: verificationDetails(verified.report)
    });
    return verified.report;
  },
  scan(call) {
    const { module: modules = [], "timeout-ms": limit } = call.options;
    assert14(call.kind === undefined && modules.length > 0 && optionsWithin(call, ["module", "timeout-ms"]), usage);
    const timeoutMs = limit === undefined ? undefined : Number(limit);
    assert14(timeoutMs === undefined || Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2147483647, usage);
    return scanModules(call.root, call.manager, modules, timeoutMs);
  },
  diagnose(call) {
    assert14(nonblank(call.kind) && optionsWithin(call, []), usage);
    const { invalid, valid, existing } = readObject(call.kind);
    for (const count of [invalid, valid, existing]) {
      assert14(typeof count === "number" && Number.isSafeInteger(count) && count >= 0, "診断の件数には0以上の整数が必要です");
    }
    assert14(invalid !== 0 && valid === 0, "違反の例だけを報告する規則にしてください");
    return { severity: existing === 0 ? "error" : "warning" };
  },
  review(call) {
    const {
      kind,
      options: { items }
    } = call;
    assert14(nonblank(kind) && nonblank(items) && optionsWithin(call, ["items"]), usage);
    return reviewOrigins(readObject(kind), readJson(items));
  },
  count(call) {
    const {
      kind,
      options: { items }
    } = call;
    assert14(nonblank(kind) && nonblank(items) && optionsWithin(call, ["items"]), usage);
    const counted = countFindings(readObject(kind), readJson(items));
    const candidates = counted.candidates.map(({ issue, prs }) => `- 閾値未満: ${issue} (#${prs.join(", #")}、重複を除き${prs.length} PR)`).join(`
`) || "なし";
    recordEvidence(call.root, "lint", { candidates });
    return counted;
  },
  findings(call) {
    assert14(call.kind === undefined && optionsWithin(call, []), usage);
    return findings(call.root);
  },
  "ast-grep-init"(call) {
    assert14(call.kind === undefined && optionsWithin(call, []), usage);
    return initAstGrep(call.root, call.manager);
  },
  body(call) {
    const { kind } = call;
    assert14((kind === "review" || kind === "report" || isKind(kind)) && optionsWithin(call, []), usage);
    return bodyTemplate(kind, reportSections(call.root, kind));
  },
  start(call) {
    const { kind } = call;
    assert14(isKind(kind) && optionsWithin(call, []), usage);
    return start(call.root, kind, call.manager);
  },
  pr(call) {
    const { kind } = call;
    const { title, "body-file": bodyFile, path: paths = [] } = call.options;
    assert14(isKind(kind) && title !== undefined && title !== "" && bodyFile !== undefined && bodyFile !== "" && optionsWithin(call, ["title", "body-file", ...kind === "lint" ? ["path"] : []]), usage);
    return openPullRequest(call.root, kind, call.manager, { title, bodyFile, paths });
  },
  run(call) {
    const { kind, command = [] } = call;
    const { module: modules = [] } = call.options;
    assert14(isKind(kind) && command.length > 0 && optionsWithin(call, ["module"]) && (kind === "tests" ? modules.length > 0 : modules.length === 0), usage);
    return runAgent(call.root, call.manager, kind, modules, command);
  },
  finish(call) {
    const { kind } = call;
    const { exit, "body-file": bodyFile } = call.options;
    assert14(isKind(kind) && (exit === "0" || exit === "1") && (kind === "tests" || bodyFile !== undefined && bodyFile !== "") && optionsWithin(call, ["exit", ...kind === "lint" ? ["body-file"] : []]), usage);
    return finish(call.root, kind, exit === "0" ? 0 : 1, bodyFile);
  }
};
function improve(root, args, manager) {
  const separator = args.indexOf("--");
  const command = separator === -1 ? undefined : args.slice(separator + 1);
  const { values: options, positionals } = parseArgs({
    args: separator === -1 ? args : args.slice(0, separator),
    allowPositionals: true,
    options: {
      reason: { type: "string" },
      key: { type: "string" },
      "timeout-ms": { type: "string" },
      items: { type: "string" },
      title: { type: "string" },
      "body-file": { type: "string" },
      path: { type: "string", multiple: true },
      module: { type: "string", multiple: true },
      exit: { type: "string" }
    }
  });
  const [action = "", kind, ...rest] = positionals;
  const handler = Object.hasOwn(actions, action) ? actions[action] : undefined;
  assert14(handler !== undefined && rest.length === 0 && (command === undefined || action === "run" || action === "apply"), usage);
  return handler({ root, manager, kind, options, command });
}
var verifiedVersion = 1;
function openVerified(root, changes) {
  const state = tryRead(() => treeState(root, changes.changedInRootAndAncestorLockfiles, changes.existingAncestorLockfiles));
  if (!state) {
    return { unchanged: new Set, save: () => {} };
  }
  const { hashes, basis } = state;
  const recorded = tryRead(() => {
    const data = readObject(verifiedPath(root));
    return data.version === verifiedVersion && data.comparison === changes.mergeBaseCommit && data.basis === basis ? stringRecord(data.files) : undefined;
  });
  const readable = [...hashes].filter(([, hash]) => hash !== "unreadable");
  return {
    unchanged: new Set(readable.filter(([path, hash]) => recorded?.[path] === hash).map(([path]) => path)),
    save() {
      try {
        const files = Object.fromEntries(readable);
        const content = {
          version: verifiedVersion,
          comparison: changes.mergeBaseCommit,
          basis,
          files
        };
        saveRecordFile(root, "verified.json", content);
      } catch (error) {
        console.log(`全件で確かめた中身を記録できませんでした。次の実行で全件の理由が残ることがあります: ${errorMessage(error)}`);
      }
    }
  };
}
import assert17 from "node:assert/strict";
import { existsSync as existsSync10, mkdtempSync as mkdtempSync3, realpathSync as realpathSync6, rmSync as rmSync6, writeFileSync as writeFileSync7 } from "node:fs";
import { createRequire as createRequire2 } from "node:module";
import { tmpdir as tmpdir4 } from "node:os";
import { dirname as dirname10, join as join18 } from "node:path";
import { pathToFileURL as pathToFileURL3 } from "node:url";
import { join as join15 } from "node:path";
function bunfigHasSettingsOutsideInstall(root) {
  let lastHeaderIsInstall;
  for (const raw of existingText(join15(root, "bunfig.toml"))?.split(/\r?\n/) ?? []) {
    const line = raw.trim();
    const header = /^\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/.exec(line);
    if (header) {
      lastHeaderIsInstall = /^install(?:\.|$)/.test(header[1] ?? "");
    } else if (line !== "" && !line.startsWith("#")) {
      const isDottedInstallKey = line.startsWith("install.");
      if (!(lastHeaderIsInstall ?? isDottedInstallKey)) {
        return true;
      }
    }
  }
  return false;
}
import { spawnSync as spawnSync4 } from "node:child_process";
import {
  constants as constants2,
  cpSync,
  lstatSync as lstatSync3,
  mkdirSync as mkdirSync4,
  mkdtempSync as mkdtempSync2,
  readFileSync as readFileSync6,
  realpathSync as realpathSync5,
  renameSync as renameSync3,
  rmSync as rmSync5,
  writeFileSync as writeFileSync5
} from "node:fs";
import { tmpdir as tmpdir3 } from "node:os";
import { basename, dirname as dirname9, join as join16, relative as relative5 } from "node:path";
import { isDeepStrictEqual as isDeepStrictEqual2 } from "node:util";
import assert15 from "node:assert/strict";
function failedVitestFiles(text, root) {
  const report = JSON.parse(text);
  assertObject(report);
  assert15(Array.isArray(report.testResults), "VitestのtestResultsが配列ではありません");
  const failed = [];
  for (const file of report.testResults) {
    assertObject(file);
    assert15(typeof file.name === "string", "Vitestの結果のファイル名がありません");
    const path = relativeInside(root, file.name);
    assert15(path !== undefined && path !== "", `写しの外のテストファイルです: ${file.name}`);
    assert15(Array.isArray(file.assertionResults), "VitestのassertionResultsが配列ではありません");
    const failedAssertion = file.assertionResults.some((result) => isRecord(result) && result.status === "failed");
    if (failedAssertion || typeof file.message === "string" && file.message !== "") {
      failed.push(path);
    }
  }
  return failed;
}
var gitLocationVariables = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX"
]);
var cancellationSignals2 = ["SIGINT", "SIGTERM", "SIGHUP"];
var limitFactor = 3;

class Unobserved extends Error {
}
function signalsArrivedDuringSyncWorkDelivered() {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}
function withTemporaryDirectory(env, directory) {
  return { ...env, TMPDIR: directory, TMP: directory, TEMP: directory };
}
function withoutGitLocation(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !gitLocationVariables.has(name)));
}
function git2(cwd, env, args) {
  const result = spawnSync4("git", args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")}が${result.signal ?? result.status}で終わりました: ${result.stderr.trim()}`);
  }
  return result.stdout;
}
function exists(path) {
  return tryRead(() => lstatSync3(path)) !== undefined;
}
function copyEntry(from, to) {
  mkdirSync4(dirname9(to), { recursive: true });
  cpSync(from, to, {
    recursive: true,
    verbatimSymlinks: true,
    force: true,
    mode: constants2.COPYFILE_FICLONE
  });
}
function readHead(root, env) {
  const top = tryRead(() => git2(root, env, ["rev-parse", "--show-toplevel"]).trim());
  if (top === undefined || top === "") {
    throw new Unobserved("導入先のGitのrepoを読めないため、写しを作れません");
  }
  const commit = tryRead(() => git2(root, env, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]));
  if (commit === undefined || commit.trim() === "") {
    throw new Unobserved("導入先のHEADにcommitがないため、写しを作れません");
  }
  const branch = tryRead(() => git2(root, env, ["symbolic-ref", "--quiet", "HEAD"]))?.trim();
  return {
    top: realpathSync5(top),
    commit: commit.trim(),
    branch: branch === "" ? undefined : branch
  };
}
function listed(top, env, args) {
  return [
    ...new Set(git2(top, env, ["ls-files", "-z", ...args]).split("\x00").filter(Boolean))
  ];
}
function makeCopy(head, copyTop, env) {
  const { top, commit, branch } = head;
  git2(top, env, ["clone", "--shared", "--no-checkout", "--quiet", top, copyTop]);
  git2(copyTop, env, ["remote", "remove", "origin"]);
  if (branch === undefined) {
    git2(copyTop, env, ["update-ref", "--no-deref", "HEAD", commit]);
  } else {
    git2(copyTop, env, ["update-ref", branch, commit]);
    git2(copyTop, env, ["symbolic-ref", "HEAD", branch]);
  }
  for (const ref of git2(copyTop, env, ["for-each-ref", "--format=%(refname)", "refs/heads"]).split(`
`).filter((name) => name !== "" && name !== branch)) {
    git2(copyTop, env, ["update-ref", "-d", ref]);
  }
  for (const path of listed(top, env, ["-co", "--exclude-standard"])) {
    if (exists(join16(top, path))) {
      copyEntry(join16(top, path), join16(copyTop, path));
    }
  }
  git2(copyTop, env, ["reset", "--quiet"]);
  for (const manifest of listed(top, env, ["-c"])) {
    if (basename(manifest) !== "package.json") {
      continue;
    }
    const modules = join16(dirname9(manifest), "node_modules");
    if (exists(join16(top, modules)) && !exists(join16(copyTop, modules))) {
      copyEntry(join16(top, modules), join16(copyTop, modules));
    }
  }
}
function bunRunner(config, tests) {
  const testCommand = (files) => [
    process.versions.bun ? process.execPath : "bun",
    ...config.bunArgs,
    "test",
    ...files.map((file) => `./${file}`),
    ...config.testArgs,
    `--parallel=${config.bunWorkers}`,
    "--bail",
    "--reporter=junit",
    "--reporter-outfile"
  ];
  return {
    report: { label: "JUnit", file: "report.xml" },
    baselineCommand: testCommand(tests),
    command: (copy, files) => [...testCommand(files), copy.report],
    failedFiles: failedBunFiles
  };
}
function vitestRunner(config, tests) {
  const testSet = new Set(tests);
  const excluded = config.assurance.filter((path) => !testSet.has(path));
  return {
    report: { label: "VitestのJSON", file: "report.json" },
    baselineCommand: ["vitest", "run", ...tests, ...config.testArgs, ...excluded, "--bail=1"],
    command: (copy, files) => {
      let cli;
      try {
        cli = vitestPackage(copy.root).cli;
      } catch (error) {
        throw new Unobserved(`写しからVitestのCLIを解決できません（${errorMessage(error)}）`);
      }
      return [
        process.execPath,
        cli,
        "run",
        ...files,
        ...config.testArgs,
        ...excludeArgs(copy.root, excluded),
        "--bail=1",
        "--reporter=json",
        `--outputFile=${copy.report}`
      ];
    },
    failedFiles: failedVitestFiles
  };
}
function listedFiles(files) {
  return files && files.length > 0 ? `: ${files.join(", ")}` : "";
}
async function judgeInCopy(request) {
  const { root, config, run, env } = request;
  const runner = config.runner === "bun" ? bunRunner(config, request.tests) : vitestRunner(config, request.tests);
  const failedFiles = (copy) => tryRead(() => runner.failedFiles(readFileSync6(copy.report, "utf8"), copy.root));
  let cancelled;
  const onSignal = (signal) => {
    cancelled ??= signal;
  };
  const assertNotCancelled = () => {
    if (cancelled !== undefined) {
      throw new Error(`検査失敗または取消: ${cancelled}`);
    }
  };
  for (const signal of cancellationSignals2) {
    process.on(signal, onSignal);
  }
  try {
    const head = readHead(root, env);
    const relativeRoot = relative5(head.top, realpathSync5(root));
    const withCopy = async (body) => {
      const temp = realpathSync5(mkdtempSync2(join16(tmpdir3(), "rein-mutation-")));
      try {
        const copyTop = join16(temp, "repo");
        try {
          makeCopy(head, copyTop, env);
        } catch (error) {
          assertNotCancelled();
          throw new Unobserved(`写しを作れません（${errorMessage(error)}）`);
        }
        assertNotCancelled();
        const temporary = join16(temp, "tmp");
        mkdirSync4(temporary);
        return await body({
          root: join16(copyTop, relativeRoot),
          report: join16(temp, runner.report.file),
          env: withTemporaryDirectory(env, temporary)
        });
      } finally {
        rmSync5(temp, { recursive: true, force: true });
      }
    };
    const runTests = async (copy, files, timeoutMs) => {
      assertNotCancelled();
      if (config.prepare.length > 0) {
        const prepared = await run(config.prepare, {
          cwd: copy.root,
          env: copy.env,
          stdout: "ignore",
          allowFailure: true
        });
        if (prepared.code !== 0) {
          throw new Unobserved(`写しでprepareが${prepared.signal ?? prepared.code}で終わりました`);
        }
      }
      rmSync5(copy.report, { force: true });
      const started = performance.now();
      const result = await run(runner.command(copy, files), {
        cwd: copy.root,
        env: copy.env,
        stdout: "ignore",
        allowFailure: true,
        timeoutMs
      });
      return { ...result, seconds: (performance.now() - started) / 1000 };
    };
    const baselineFile = join16(recordsDirectory(root), "mutator", "copy-baseline.json");
    const expected = {
      head: head.commit,
      prepare: config.prepare,
      command: runner.baselineCommand
    };
    const saved = optionalObject(baselineFile);
    let seconds = saved !== undefined && isDeepStrictEqual2({ head: saved.head, prepare: saved.prepare, command: saved.command }, expected) && typeof saved.seconds === "number" && saved.seconds >= 0 ? saved.seconds : undefined;
    if (seconds === undefined) {
      seconds = await withCopy(async (copy) => {
        const baseline = await runTests(copy, request.tests);
        if (baseline.code !== 0) {
          throw new Unobserved(`壊していない写しでテストが${baseline.signal ?? baseline.code}で終わりました${listedFiles(failedFiles(copy))}`);
        }
        return baseline.seconds;
      });
      mkdirSync4(dirname9(baselineFile), { recursive: true });
      const temporary = `${baselineFile}.${process.pid}.tmp`;
      writeFileSync5(temporary, `${JSON.stringify({ ...expected, seconds })}
`);
      renameSync3(temporary, baselineFile);
    }
    const limitMs = Math.ceil(seconds * 1000 * limitFactor) + request.testTimeoutMs;
    const overLimit = `時間の上限（${Math.ceil(limitMs / 1000)}秒）を超えたため止めました`;
    const judgment = await withCopy(async (copy) => {
      const target = join16(copy.root, request.path);
      writeFileSync5(target, request.mutated);
      const mutated = await runTests(copy, request.tests, limitMs);
      if (mutated.timedOut) {
        throw new Unobserved(`壊したコードのテストが${overLimit}`);
      }
      if (mutated.code === 0) {
        return "unchanged";
      }
      if (mutated.signal !== null) {
        throw new Unobserved(`壊したコードのテストが${mutated.signal}で終わりました`);
      }
      const failed = failedFiles(copy);
      if (failed === undefined) {
        throw new Unobserved(`壊したコードのテストの${runner.report.label}の報告を読めません`);
      }
      if (failed.length === 0) {
        throw new Unobserved(`壊したコードのテストが${mutated.code}で終わりましたが、${runner.report.label}の報告に落ちたテストファイルがありません`);
      }
      const { source } = request;
      writeFileSync5(target, `${source}${source.endsWith(`
`) ? "" : `
`}// rein
`);
      const confirmed = await runTests(copy, failed, limitMs);
      if (confirmed.timedOut) {
        throw new Unobserved(`壊す前のコードでの確かめが${overLimit}${listedFiles(failed)}`);
      }
      if (confirmed.code !== 0) {
        throw new Unobserved(`壊す前のコードに1行のコメントを足しただけでも落ちるテストがあります${listedFiles(failedFiles(copy) ?? failed)}`);
      }
      return "killed";
    });
    await signalsArrivedDuringSyncWorkDelivered();
    assertNotCancelled();
    return judgment;
  } catch (error) {
    if (error instanceof Unobserved) {
      await signalsArrivedDuringSyncWorkDelivered();
      if (cancelled === undefined) {
        return { unobserved: error.message };
      }
    }
    throw error;
  } finally {
    for (const signal of cancellationSignals2) {
      process.off(signal, onSignal);
    }
  }
}
import assert16 from "node:assert/strict";
import { existsSync as existsSync9, writeFileSync as writeFileSync6 } from "node:fs";
import { join as join17, resolve as resolve6 } from "node:path";
var configNames = ["vitest.config", "vite.config"];
var configExtensions = ["ts", "mts", "cts", "js", "mjs", "cjs"];
function vitestRunnerArgs(root, config) {
  let given;
  for (const { name, value } of optionValues(config.testArgs, "--config", "-c")) {
    assert16(value !== undefined && value !== "" && !value.startsWith("-"), `testArgs の ${name} に、Vitest の設定ファイルのパスがありません`);
    given = value;
  }
  return (tests, directory) => {
    const repoConfig = given === undefined ? configNames.flatMap((name) => configExtensions.map((ext) => join17(root, name + "." + ext))).find((path) => existsSync9(path)) : resolve6(root, given);
    const file = join17(directory, "vitest.config.mjs");
    const include = tests.map((path) => excludePattern(root, path));
    const load = repoConfig === undefined ? `const loaded = {};
` : `import loaded from ${JSON.stringify(repoConfig)};
`;
    writeFileSync6(file, `${load}export default async (env) => {
  const resolved = (await (typeof loaded === 'function' ? loaded(env) : loaded)) ?? {};
  if (resolved.test?.projects !== undefined) {
    throw new Error("test.projects を持つ Vitest の設定では、mutation を使えません");
  }
  if ((resolved.test?.includeSource ?? []).length > 0) {
    throw new Error("test.includeSource を持つ Vitest の設定では、mutation を使えません");
  }
  return { ...resolved, test: { ...resolved.test, include: ${JSON.stringify(include)} } };
};
`);
    return ["--runner", "vitest", "--config", file];
  };
}
var childProcessReason = "possibly reached in a child process";
var bunDefaultTimeoutMs = 5000;
var vitestDefaultTimeoutMs = { test: 5000, hook: 1e4 };
var timeoutFactor = 3;
var baselineFailureExitCode = 4;
var preloadOriginalVariable = "REIN_MUTATION_BUN_OPTIONS";
var instrumentationPreloadVariable = "REIN_MUTATOR_BUN_PRELOAD";
var userPreloadsVariable = "REIN_MUTATION_USER_PRELOADS";
var userPreloadPrefix = "--preload=";
var mutatorTestVariables = new Set([
  "MUTATOR_ACTIVE",
  "MUTATOR_BUN_MANIFEST",
  "MUTATOR_BUN_OUT",
  "MUTATOR_HIT_LIMIT",
  "MUTATOR_WATCH_PARENT"
]);
var wrappingGuide = "setup-reinスキルの「ファイルの配置と接続」のとおり、環境変数はcheck:affectedとmutationのscriptを包んで渡してください";
function escapeGlob(path) {
  return path.replace(/[*?[\]{}()]/g, "[$&]");
}
function vitestTimeoutMs(testArgs) {
  const lastGiven = (names, fallback) => {
    const value = [...optionValues(testArgs, ...names)].at(-1)?.value;
    const parsed = Number(value ?? fallback);
    assert17(Number.isSafeInteger(parsed) && parsed >= 0, `testArgsの${names[0]}を0以上の整数として読めません: ${value}`);
    return parsed === 0 ? fallback : parsed;
  };
  return Math.max(lastGiven(["--testTimeout", "--test-timeout"], vitestDefaultTimeoutMs.test), lastGiven(["--hookTimeout", "--hook-timeout"], vitestDefaultTimeoutMs.hook));
}
function resolveMutator(root) {
  const manifest = nearestFile(root, "node_modules/@mizchi/mutator/package.json") ?? assert17.fail(`@mizchi/mutatorを読み込めません。導入先のdevDependenciesに固定版で入れてください: ${root}から親のディレクトリのnode_modulesにありません`);
  return join18(dirname10(realpathSync6(manifest)), "dist", "index.js");
}
function resolveInstrumentationPreload(mutatorEntry) {
  let bunEntry;
  try {
    bunEntry = realpathSync6(createRequire2(mutatorEntry).resolve("@mizchi/mutator-bun"));
  } catch {
    assert17.fail(`@mizchi/mutator-bunを読み込めません。壊し方を実行せずに止めます。@mizchi/mutatorの版を確かめてください: ${mutatorEntry}から解決できません`);
  }
  const preload = join18(dirname10(dirname10(bunEntry)), "src", "preload.js");
  assert17(isFile(preload), `@mizchi/mutator-bunの計測のpreloadがありません。壊し方を実行せずに止めます。@mizchi/mutatorの版を確かめてください: ${preload}`);
  return preload;
}
function mutatorFiles(root) {
  const directory = join18(recordsDirectory(root), "mutator");
  const config = join18(directory, "mutator.config.json");
  writePlaced(config, `{}
`);
  const report = join18(directory, "report");
  rmSync6(report, { recursive: true, force: true });
  writePlaced(join18(root, ".mutator", ".gitignore"), `*
`);
  return { directory, config, report };
}
function bunRunnerArgs(root, config, tests, directory) {
  const testSet = new Set(tests);
  const ignored = mutationTestFiles(root).filter((file) => !testSet.has(file));
  const bunfig = join18(directory, "bunfig.toml");
  writeFileSync7(bunfig, `[test]
preload = [${JSON.stringify(join18(root, mutationPreloadPath))}]
pathIgnorePatterns = [${ignored.map((file) => JSON.stringify(escapeGlob(file))).join(", ")}]
`);
  const workers = String(config.bunWorkers);
  return [
    "--runner",
    "bun",
    "--bun-config",
    bunfig,
    "--no-typecheck",
    "--concurrency",
    workers,
    "--max-workers",
    workers
  ];
}
function inheritedEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !mutatorTestVariables.has(name)));
}
function bunTestEnvironment(root, config) {
  const user = process.env.BUN_OPTIONS;
  const timeout = bunDefaultTimeoutMs * timeoutFactor;
  const offending = config.bunArgs.find((arg) => !arg.startsWith("-") || /\s/.test(arg));
  assert17(offending === undefined, `bunArgsの「${offending}」は、mutationでは渡せません。壊し方を実行せずに止めます。bunArgsの各要素は-で始め、空白を含めず、値を取る引数は--env-file=.env.testのように=でつないでください。スクリプトなら、${wrappingGuide}`);
  const options = [
    `"--preload=${join18(root, mutationPreloadPath)}"`,
    ...user === undefined || user.trim() === "" ? [] : [user],
    `--timeout=${timeout}`,
    ...config.bunArgs.filter((arg) => !arg.startsWith(userPreloadPrefix))
  ];
  const preloads = config.bunArgs.filter((arg) => arg.startsWith(userPreloadPrefix)).map((arg) => arg.slice(userPreloadPrefix.length));
  const env = {
    ...inheritedEnvironment(),
    BUN_OPTIONS: options.join(" "),
    [preloadOriginalVariable]: JSON.stringify(user ?? null),
    [userPreloadsVariable]: JSON.stringify([root, ...preloads])
  };
  assert17(!bunfigHasSettingsOutsideInstall(root), "bunfig.tomlが[install]のほかの設定を持つため、壊し方を実行せずに止めます。mutationは導入先のbunfig.tomlを引き継がず、[install]だけのbunfig.tomlで動きます");
  return env;
}
function offset(lineStarts, { line, column }) {
  const start = lineStarts[line - 1];
  assert17(start !== undefined, `mutatorの報告の行がソースにありません: ${line}`);
  return start + column - 1;
}
function readJudged(directory, path) {
  const file = join18(directory, "mutation.json");
  assert17(existsSync10(file), "mutatorが報告を書かずに終わりました。標準エラーのmutatorの診断を確かめてください（壊す前のテストの失敗など）");
  const report = readObject(file);
  assertObject(report.files);
  const entry = report.files[path];
  if (entry === undefined) {
    return [];
  }
  assertObject(entry);
  assert17(typeof entry.source === "string" && Array.isArray(entry.mutants));
  const { source } = entry;
  const mutants = entry.mutants;
  assertMteMutants(mutants);
  const starts = [0, ...Array.from(source.matchAll(/\n/g), (match) => match.index + 1)];
  return mutants.map((mutant) => {
    const range = {
      start: offset(starts, mutant.location.start),
      end: offset(starts, mutant.location.end)
    };
    return {
      item: {
        key: mutant.id,
        path,
        line: mutant.location.start.line,
        rule: mutant.mutatorName,
        original: source.slice(range.start, range.end),
        replacement: mutant.replacement,
        ...typeof mutant.statusReason === "string" && mutant.statusReason.startsWith(childProcessReason) ? { childProcess: true } : {}
      },
      range,
      source,
      outcome: verdicts.get(mutant.status) ?? {
        reason: `mutatorが判定を返しませんでした（${mutant.status}${typeof mutant.statusReason === "string" ? `: ${mutant.statusReason}` : ""}）`
      }
    };
  });
}
function assertMteMutants(mutants) {
  for (const value of mutants) {
    assertObject(value);
    assert17(typeof value.id === "string" && typeof value.mutatorName === "string" && typeof value.replacement === "string" && typeof value.status === "string" && isRecord(value.location), "mutatorの報告の壊し方の形が想定と違います");
    const { start, end } = value.location;
    assert17(isRecord(start) && isRecord(end));
    assert17(typeof start.line === "number" && typeof start.column === "number" && typeof end.line === "number" && typeof end.column === "number");
  }
}
var verdicts = new Map(Object.entries({
  Killed: "killed",
  RuntimeError: "killed",
  Survived: "survived",
  NoCoverage: "uncovered",
  Timeout: "timedOut",
  Ignored: "ignored",
  CompileError: "uncompilable"
}));
function isCallable(value) {
  return typeof value === "function";
}
function method(target, name) {
  const value = target[name];
  assert17(isCallable(value), `createBunCheckerの戻り値に${name}がありません`);
  return (...args) => value.apply(target, args);
}
async function typeErrors(root, mutatorEntry, candidates) {
  const tsconfig = join18(root, "tsconfig.json");
  if (candidates.length === 0 || !existsSync10(tsconfig)) {
    return new Map;
  }
  console.error(`型検査: ${candidates.length}件`);
  const typecheckEntry = realpathSync6(createRequire2(mutatorEntry).resolve("@mizchi/mutator-typecheck"));
  const module = await import(pathToFileURL3(join18(dirname10(typecheckEntry), "bun.js")).href);
  assert17(isRecord(module) && isCallable(module.createBunChecker), "@mizchi/mutator-typecheckのcreateBunCheckerを読み込めません。mutatorの版を確かめてください");
  const createBunChecker = module.createBunChecker;
  const checker = createBunChecker({ root, tsconfig }, "bun check");
  assertObject(checker);
  const close = method(checker, "close");
  try {
    const check = method(checker, "check");
    const changes = candidates.map(({ item, range }) => ({
      key: item.key,
      file: join18(root, item.path),
      range,
      replacement: item.replacement
    }));
    const value = check(changes);
    assert17(value instanceof Map && [...value].every(([key, error]) => typeof key === "string" && typeof error === "string"), "createBunCheckerの検査の結果の形が想定と違います");
    return new Map(value);
  } finally {
    close();
  }
}
async function mutation(root, config, run, request) {
  const path = repoPath(root, request.module);
  assertRepoRelativePath(path);
  assert17(isFile(join18(root, path)), `対象のモジュールがrepoの中のファイルではありません: ${request.module}`);
  const bun = config.runner === "bun";
  const env = bun ? bunTestEnvironment(root, config) : undefined;
  const entry = resolveMutator(root);
  if (bun) {
    assert17(isFile(join18(root, mutationPreloadPath)), `${mutationPreloadPath}がありません。setup-reinのapply --updateで置いてください`);
  }
  const environment = env === undefined ? inheritedEnvironment() : { ...env, [instrumentationPreloadVariable]: resolveInstrumentationPreload(entry) };
  const vitestArgs = bun ? undefined : vitestRunnerArgs(root, config);
  const classes = await classification(root, config, run);
  assert17(classes.quality.length > 0, "候補0件: qualityがありません");
  const tests = request.withAssurance ? [...classes.quality, ...classes.assurance] : classes.quality;
  const temporary = mkdtempSync3(join18(tmpdir4(), "rein-tmp-"));
  let files;
  let exit;
  try {
    if (config.prepare.length > 0) {
      await run(config.prepare, {
        env: withTemporaryDirectory(process.env, temporary),
        stdout: "ignore"
      });
    }
    files = mutatorFiles(root);
    const runtime = config.runner === "bun" && !process.versions.bun ? "bun" : process.execPath;
    const args = vitestArgs ? vitestArgs(tests, files.directory) : bunRunnerArgs(root, config, tests, files.directory);
    const argv = [
      runtime,
      ...bun ? ["--preload", join18(root, mutationPreloadPath)] : [],
      join18(dirname10(entry), "cli.js"),
      ...args,
      "--include",
      escapeGlob(path),
      "--config-file",
      files.config,
      "--no-arid",
      "--reporter",
      "json",
      "--report-dir",
      files.report,
      ...request.key === undefined ? [] : ["--only", request.key]
    ];
    if (request.key !== undefined) {
      assertUnrecorded(root, request.key);
    }
    exit = await run(argv, {
      cwd: root,
      env: withTemporaryDirectory(environment, temporary),
      stdout: "ignore",
      allowFailure: true
    });
  } finally {
    rmSync6(temporary, { recursive: true, force: true });
  }
  assert17(!bun || exit.code !== baselineFailureExitCode, "壊す前の実行で、テストが落ちました。落ちたテストは、標準エラーのmutatorの表示（tests fail without mutants）にあります。mutationを使わずに同じテストを実行すると、通常の実行でも落ちるかを確認できます。通常は通っても、計測で処理が遅くなり、時間切れになることがあります。mutationは、テストのファイルに書いたタイムアウトを伸ばしません。");
  const judged = readJudged(files.report, path);
  const found = judged.find(({ item }) => item.key === request.key);
  assert17(request.key === undefined || found, `鍵に当たる壊し方が今の${path}から作られません: ${request.key}`);
  const report = await mutationReport(path, found, judged, bun ? (candidates) => typeErrors(root, entry, candidates) : undefined);
  return copyVerdict(report, found, path, { root, config, run, tests });
}
async function copyVerdict(report, found, path, target) {
  if (!("verdict" in report) || found === undefined || !report.childProcess || report.verdict !== "survived" && report.verdict !== "uncovered") {
    return report;
  }
  const { source, range } = found;
  const judgment = await judgeInCopy({
    ...target,
    env: withoutGitLocation(inheritedEnvironment()),
    path,
    source,
    mutated: source.slice(0, range.start) + found.item.replacement + source.slice(range.end),
    testTimeoutMs: target.config.runner === "bun" ? bunDefaultTimeoutMs : vitestTimeoutMs(target.config.testArgs)
  });
  if (judgment === "unchanged") {
    return report;
  }
  return judgment === "killed" ? { ...report, verdict: "killed" } : { ...report, ...judgment };
}
function unreadableRecords(detail) {
  return `${mutantsRecordFile}を読めません。{"<鍵>": {"reason": "<理由>"}}の形で書いてください（${detail}）`;
}
function assertUnrecorded(root, key) {
  const file = join18(root, mutantsRecordFile);
  if (!existsSync10(file)) {
    return;
  }
  let records;
  try {
    records = readJson(file);
  } catch {
    assert17.fail(unreadableRecords("JSONとして読めません"));
  }
  assert17(isRecord(records), unreadableRecords("全体が鍵を名前に持つオブジェクトではありません"));
  let reason;
  for (const [name, entry] of Object.entries(records)) {
    assert17(isRecord(entry) && typeof entry.reason === "string", unreadableRecords(name));
    if (name === key) {
      reason = entry.reason;
    }
  }
  assert17(reason === undefined, `この鍵は${mutantsRecordFile}に記録されています${reason !== undefined && reason !== "" ? `（${reason}）` : ""}。記録にある鍵は、壊し方を実行せずに止めます。記録から外すと、結果を標準出力に書きます: ${key}`);
}
async function mutationReport(path, found, judged, checkTypes) {
  if (judged.length === 0) {
    console.error(`mutatorは${path}から壊し方を作りませんでした。mutatorが対象にしないファイルか、壊せるコードが無いファイルです`);
  }
  const candidates = (found ? [found] : judged).filter(({ outcome }) => outcome === "survived" || outcome === "uncovered");
  const errors = candidates.length ? await checkTypes?.(candidates) : undefined;
  if (found) {
    return singleVerdict(found, errors?.get(found.item.key));
  }
  const report = { survived: [], uncovered: [], timedOut: [], errors: [] };
  for (const { item, outcome } of judged) {
    if (errors?.has(item.key) === true) {
      continue;
    }
    if (typeof outcome !== "string") {
      report.errors.push({ ...item, ...outcome });
    } else if (outcome === "survived" || outcome === "uncovered" || outcome === "timedOut") {
      report[outcome].push(item);
    }
  }
  return report;
}
function singleVerdict({ item, outcome }, typeError) {
  assert17(outcome !== "ignored", `この鍵の壊し方は、mutatorが実行の対象から外しました: ${item.key}`);
  if (typeof outcome !== "string") {
    return { ...item, verdict: "error", ...outcome };
  }
  if (outcome === "uncompilable" || typeError !== undefined) {
    return { ...item, verdict: "error", reason: typeError ?? "型検査に通りません" };
  }
  return { ...item, verdict: outcome };
}
function callsOperation(script, operation) {
  return typeof script === "string" && script.split(runtimePath).slice(1).some((rest) => new RegExp(`^["']?\\s+${operation}(\\s|$)`).test(rest));
}
var argumentSeparator = { bun: "", npm: " --", pnpm: "" };
function directCommand() {
  return [basename2(process.execPath), ...process.argv.slice(1)].map(shellQuote).join(" ");
}
function retryCommand(root, operation, options) {
  if (operation === "mutation") {
    return directCommand();
  }
  if (operation === "changed") {
    const name = process.env.npm_lifecycle_event ?? "";
    return callsOperation(packageScripts(root)[name], operation) ? `__REIN_TARGET_PACKAGE_MANAGER__ run ${name}` : directCommand();
  }
  const scripts = packageScripts(root);
  const connected = `check:${operation}`;
  let name = connected;
  if (typeof scripts[connected] !== "string") {
    const candidates = [
      process.env.npm_lifecycle_event ?? "",
      `test:${operation}`,
      ...Object.keys(scripts)
    ];
    name = candidates.find((candidate) => callsOperation(scripts[candidate], operation)) ?? connected;
  }
  const suffix = options.length ? argumentSeparator["__REIN_TARGET_PACKAGE_MANAGER__"] + " " + options.map(shellQuote).join(" ") : "";
  return `__REIN_TARGET_PACKAGE_MANAGER__ run ${name}${suffix}`;
}
function showBase(base, evenWhenNotGivenAtRuntime = false) {
  if (base.runtimeDisplayLabel !== undefined || evenWhenNotGivenAtRuntime) {
    console.log(`比較元: ${base.ref}（${base.runtimeDisplayLabel ?? base.diagnosticSubject}）`);
  }
}
function baseOverride(args) {
  const lastGiven = [...optionValues(args, "--base")].at(-1);
  if (!lastGiven) {
    const npmConsumedBaseAndPassedOnlyTheRef = argumentSeparator["__REIN_TARGET_PACKAGE_MANAGER__"] !== "" && process.env.npm_config_base === "true" && args.length > 0;
    assert18(!npmConsumedBaseAndPassedOnlyTheRef, `npmが--baseを自分の設定として読み、参照だけを渡しました（${args.join(" ")}）。check:affectedを呼ぶscriptを「npm run <script> -- --base <参照>」の形で直接呼んでください`);
    return;
  }
  const base = lastGiven.value;
  assert18(base !== undefined && base !== "", `--baseには参照を指定してください: ${args.join(" ")}`);
  return base;
}
function jsonRequested(args) {
  assert18(args.every((arg) => arg === "--" || arg === "--json"), `classificationの指定は--jsonだけです: ${args.join(" ")}`);
  return args.includes("--json");
}
function changedRequest(args) {
  const separator = args.indexOf("--");
  assert18(separator !== -1 && separator < args.length - 1, "changedは「changed [--ext <拡張子>] [--base <参照>] [--git-root] -- <コマンド>」の形で呼びます");
  const options = args.slice(0, separator);
  let values;
  try {
    values = parseArgs2({
      args: options,
      options: {
        ext: { type: "string", multiple: true },
        base: { type: "string" },
        "git-root": { type: "boolean" }
      }
    }).values;
  } catch {
    const valueless = options.some((option, index) => option === "--base" && (options[index + 1] ?? "-").startsWith("-"));
    assert18(!valueless, `--baseには参照を指定してください: ${options.join(" ")}`);
    assert18.fail(`changedの指定は--ext <拡張子>と--base <参照>と--git-rootだけです: ${options.join(" ")}`);
  }
  assert18(values.base !== "", `--baseには参照を指定してください: ${options.join(" ")}`);
  const extensions = values.ext?.flatMap((value) => value.split(",")).map((extension) => extension.startsWith(".") ? extension : `.${extension}`);
  assert18(extensions === undefined || extensions.every((extension) => /^\.[\w.-]+$/.test(extension)), `--extには拡張子をカンマ区切りで指定してください: ${values.ext?.join(" ")}`);
  return {
    extensions,
    base: values.base,
    gitRoot: values["git-root"] === true,
    command: args.slice(separator + 1)
  };
}
var shownFilesPerRun = 20;
var maxPathBytesPerRun = 1e5;
function notReadAsOption(path) {
  return path.startsWith("-") ? `./${path}` : path;
}
function* batches(files) {
  let batch = [];
  let size = 0;
  for (const file of files) {
    const length = Buffer.byteLength(file) + 1;
    if (batch.length && size + length > maxPathBytesPerRun) {
      yield batch;
      batch = [];
      size = 0;
    }
    batch.push(file);
    size += length;
  }
  if (batch.length) {
    yield batch;
  }
}
function comparisonRun(root, operation, option, full = false) {
  const specified = runtimeBase(option);
  const options = operation === "affected" && option !== undefined ? ["--base", option] : [];
  const run = runnerFor(root, operation, options, specified, full);
  const config = readConfig(root);
  return { run, config, base: comparisonBase(root, config, specified) };
}
async function runOnChanged(root, args) {
  const { extensions, command, base, gitRoot } = changedRequest(args);
  const { run, base: comparison } = comparisonRun(root, "changed", base);
  const { changedInRoot, prefix, gitRootPath } = await changesSince(root, comparison, true);
  const files = changedInRoot.filter((path) => (extensions === undefined || extensions.some((extension) => path.endsWith(extension))) && isFile(join19(root, path))).sort().map((path) => gitRoot ? `${prefix}${path}` : path).map(notReadAsOption);
  showBase(comparison, files.length === 0);
  if (files.length === 0) {
    console.log(`変更したファイルがありません。コマンドを実行しません: ${command.join(" ")}`);
    return;
  }
  await Array.fromAsync(batches(files), async (batch) => {
    const shown = batch.slice(0, shownFilesPerRun);
    const rest = batch.length - shown.length;
    await run([...command, ...batch], {
      ...gitRoot ? { cwd: gitRootPath } : {},
      displayedArgv: [...command, ...shown, ...rest > 0 ? [`…ほか${rest}件`] : []]
    });
  });
}
function settledValue(result) {
  if (result.status === "rejected") {
    throw result.reason;
  }
  return result.value;
}
async function affected(root, args) {
  const option = baseOverride(args);
  const full = runtimeFull();
  const { run, config, base } = comparisonRun(root, "affected", option, full);
  const [collected, compared] = await Promise.allSettled([
    classification(root, config, run),
    affectedChanges(root, base, "__REIN_TARGET_PACKAGE_MANAGER__")
  ]);
  const { quality } = settledValue(collected);
  const changes = settledValue(compared);
  const { changedInRootAndAncestorLockfiles: changed, otherChangedOutsideRoot } = changes;
  showBase(base);
  console.log(`quality候補: ${quality.length}件（全体checkではありません）`);
  const vitestMayReachFromOutsideRoot = config.runner === "vitest" && otherChangedOutsideRoot.length > 0;
  let retry;
  if (!full && changed.length === 0 && !vitestMayReachFromOutsideRoot) {
    retry = config.runner === "bun" ? localFailedQuality(root, quality) : [];
    assert18(retry.length > 0, "変更なし: テストを実行しません");
  }
  assert18(quality.length > 0, "候補0件: qualityがありません");
  if (config.prepare.length > 0) {
    await run(config.prepare);
  }
  const assurance = changed.filter((path) => isAssurance(path, config));
  if (assurance.length > 0) {
    console.log(`assuranceのテストファイルは、このコマンドの実行対象に選びません。全体checkとCIで実行します: ${assurance.join(", ")}`);
  }
  const verified = openVerified(root, changes);
  const execute = config.runner === "bun" ? runBunTests : runVitestTests;
  const outcome = await execute({
    root,
    config,
    quality,
    changes,
    run,
    verified: verified.unchanged,
    fullRunRequested: full
  }, retry);
  assert18(outcome.kind !== "none", "変更なし: テストを実行しません");
  if (outcome.kind === "ran") {
    if (outcome.full) {
      verified.save();
    }
    console.log("選択したqualityが成功しました。全体checkの成功ではありません");
    return;
  }
  const reasons = [
    [outcome.ignored, "ignoredChangesに当たる変更"],
    [outcome.mutantsRecord, "壊し方の記録ファイルの変更"],
    [outcome.assurance, "assuranceのテストファイルの変更"],
    [outcome.assuranceReach, "assuranceのテストにしか届かない変更"],
    [outcome.verified, "全件で確かめた中身のままの変更"]
  ];
  const subjects = reasons.filter(([paths]) => paths.length > 0).map(([, label]) => label);
  console.log(`変更なし: ${subjects.join("と")}だけのため、テストを実行していません`);
}
function mutationRequest(args) {
  const usage = `mutationは「mutation <モジュール> [--with-assurance]」か「mutation <モジュール> --key <鍵> [--with-assurance]」の形で呼びます: ${args.join(" ")}`;
  const given = args.filter((arg) => arg !== "--");
  const [module, ...options] = given;
  const rest = options.filter((option) => option !== "--with-assurance");
  const withAssurance = rest.length < options.length;
  assert18(module !== undefined && !module.startsWith("-") && options.length - rest.length <= 1, usage);
  const [flag, key, ...extra] = rest;
  assert18(flag === undefined || flag === "--key" && key !== undefined && key !== "" && extra.length === 0, usage);
  return { module, key, withAssurance };
}
function reportMutation(report) {
  console.log(JSON.stringify(report, null, 2));
  if ("verdict" in report) {
    assert18(report.unobserved === undefined, `既存のテストがこの壊し方を拾っているかを判定できませんでした（${report.unobserved}）: ${report.key}`);
    assert18(report.verdict !== "survived" && report.verdict !== "uncovered", `テストは、この壊し方を拾いません（${report.verdict}）: ${report.key}`);
    if (report.verdict === "error") {
      assert18.fail(`壊し方を判定できませんでした: ${report.reason}`);
    }
    return;
  }
  assert18(report.errors.length === 0, `mutatorが判定を返さなかった壊し方が${report.errors.length}件あります。errorsのreasonを確かめてください`);
  if (report.survived.length + report.uncovered.length === 0) {
    console.error(`テストをすり抜けた壊し方は0件です（時間切れ${report.timedOut.length}件）`);
  }
}
function runnerFor(root, operation, options, specified, full = false) {
  const envAssignmentsForRetry = (full ? `${fullVariable}=1 ` : "") + (specified?.from === "environment" ? `${baseVariable}=${shellQuote(specified.ref)} ` : "");
  return commandRunner(fileURLToPath3(import.meta.url), envAssignmentsForRetry + retryCommand(root, operation, options));
}
var operations = {
  async classification(root, args) {
    const json = jsonRequested(args);
    const run = runnerFor(root, "classification", json ? ["--json"] : []);
    const classes = await classification(root, readConfig(root), run);
    console.log(json ? JSON.stringify(classes, null, 2) : `分類: all ${classes.all.length}件、quality ${classes.quality.length}件、assurance ${classes.assurance.length}件（パスの一覧: ${retryCommand(root, "classification", ["--json"])}）`);
  },
  affected,
  changed: runOnChanged,
  async mutation(root, args) {
    const request = mutationRequest(args);
    const run = runnerFor(root, "mutation", []);
    reportMutation(await mutation(root, readConfig(root), run, request));
  },
  async improve(root, args) {
    const result = await improve(root, args, "__REIN_TARGET_PACKAGE_MANAGER__");
    if (result !== undefined) {
      console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
    }
  }
};
function isOperation(name) {
  return name !== undefined && Object.hasOwn(operations, name);
}
try {
  const [operation, ...args] = process.argv.slice(2);
  if (operation === "execute-child") {
    await runMonitor();
  } else {
    for (const output of [process.stdout, process.stderr]) {
      output.on("error", () => {});
    }
    assert18(isOperation(operation), "操作はclassification・affected・changed・mutation・improveのいずれかです");
    await operations[operation](process.cwd(), args);
  }
} catch (error) {
  if (!(error instanceof FailureAlreadyReported)) {
    console.error(`rein未完了: ${errorMessage(error)}`);
  }
  process.exitCode = process.argv[2] === "execute-child" ? reportedFailureExitCode : 1;
}
