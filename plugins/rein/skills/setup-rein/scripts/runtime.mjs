export const reinVersion = '0.9.0';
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
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    assert(typeof item === "string", `${key}は文字列で指定してください`);
    return [key, item];
  }));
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
function gitDirectory(root) {
  return resolve(root, gitText(root, ["rev-parse", "--git-dir"]).replace(/\n$/, ""));
}
function gitOutput(root, args, env) {
  const result = gitSync(root, args, env);
  return result.status === 0 && result.error === undefined ? result.stdout.replace(/\n$/, "") : undefined;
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
  const remoteHead = gitOutput(root, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  if (remoteHead !== undefined && remoteHead !== "") {
    const base = remoteHead.replace(/^refs\/remotes\//, "");
    const commit = gitOutput(root, ["rev-parse", "--verify", "--quiet", remoteHead]);
    return commit !== undefined && commit !== "" ? { base, commit } : { base: null, reason: `origin/HEADの指す先の${base}がありません` };
  }
  const names = ["main", "master"];
  const groups = [
    ["refs/remotes/origin/", "origin/"],
    ["refs/heads/", ""]
  ];
  const refs = gitText(root, [
    "for-each-ref",
    "--format=%(refname) %(objectname)",
    ...groups.flatMap(([prefix]) => names.map((name) => prefix + name))
  ]).split(`
`);
  for (const [prefix, label] of groups) {
    const found = names.flatMap((name) => {
      const ref = prefix + name + " ";
      const commit = refs.find((line) => line.startsWith(ref))?.slice(ref.length);
      return commit === undefined ? [] : [{ base: label + name, commit }];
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
  return git(root, ["rev-parse", "--show-prefix"]).then((prefix) => prefix.trimEnd());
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
async function untrackedOutsideRoot(root, top) {
  if (root === top) {
    return [];
  }
  return outsideRoot(posix.relative(top, root) + "/", await untrackedPaths(root, wholeTree));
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
var configExample = `Bunで **/*.test.ts を実行し、mutationを使わない場合の設定例です。runner（bun または vitest）とtestGlobsは通常のテストに合わせてください。
{"runner":"bun","testGlobs":["**/*.test.ts"],"mutation":false}`;
function readConfig(root) {
  const legacy = legacyConfigDiagnostic(root);
  if (legacy !== undefined) {
    assert3.fail(legacy);
  }
  const path = join2(root, ".rein.json");
  assert3(existsSync2(path), `${path}がありません。次の例を参考に作成してください。
${configExample}`);
  const value = readObject(path);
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
  return local === ".." || local.startsWith(`..${sep}`) || isAbsolute2(local) ? undefined : local.replaceAll(sep, "/");
}
function repoPath(root, path) {
  const absolute = resolve2(root, path);
  const canonical = existsSync2(absolute) ? realpathSync(absolute) : absolute;
  return relativeInside(root, canonical) ?? absolute;
}
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname as dirname2, join as join3 } from "node:path";
var packageManagers = ["bun", "npm", "pnpm"];
var installedDirectory = "scripts/rein";
var runtimePath = `${installedDirectory}/runtime.mjs`;
function verificationPath(directory, root, operation) {
  return join3(directory, sha256(root), operation);
}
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
      const path = relative2(root, absolute).replaceAll(sep2, "/");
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
import assert21 from "node:assert/strict";
import { mkdirSync as mkdirSync6 } from "node:fs";
import { basename as basename2, join as join22 } from "node:path";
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
    gitRootPath,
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
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import { existsSync as existsSync5 } from "node:fs";
import { join as join7 } from "node:path";
async function classifyInputs(ctx, source) {
  const { root, quality, changes, config, verified, fullRunRequested } = ctx;
  const tests = new Set(quality);
  const globals = [...fullRunGlobs, ...config.globalChanges];
  const inputs = [];
  const deleted = [];
  const paths = fullRunRequested ? [] : changes.changedInRootAndAncestorLockfiles;
  const requests = paths.map((path) => {
    const rules = config.dependencies.filter((rule) => matchesAny(path, rule.inputs));
    const mapped = rules.flatMap((rule) => rule.tests);
    const ignored = matchesAny(path, config.ignoredChanges);
    const test = tests.has(path);
    const global = changes.changedAncestorLockfiles.includes(path) || matchesAny(path, globals);
    const declared = !global && !test && !mapped.length && (ignored || path === mutantsRecordFile);
    const full = !verified.has(path) && (global || !declared && config.runner === "vitest" && !existsSync5(join7(root, path)));
    if (full) {
      (global ? inputs : deleted).push(path);
    }
    return {
      path,
      ignored,
      declared,
      full,
      traceImports: !test && !global,
      rules,
      targets: (test ? [path, ...mapped] : mapped).filter((file) => tests.has(file))
    };
  });
  const fullRun = inputs.length + deleted.length > 0;
  const reach = fullRunRequested ? undefined : await source.reach(requests, fullRun);
  const record = fullRunRequested ? `${fullVariable}の指定` : source.fullRunReason;
  const reasons = {
    inputs,
    deleted,
    unreached: new Array,
    untracked: new Array,
    ...record === undefined ? {} : { record },
    reachConfirmed: record === undefined && reach !== undefined && (reach.unrecorded?.length ?? 0) === 0
  };
  return { requests, reasons, fullRun, reach };
}
async function selectQuality(ctx, source) {
  const { config, quality, changes: affected, verified } = ctx;
  const { requests, reasons, fullRun, reach } = await classifyInputs(ctx, source);
  const exemptWhenUnreached = {
    ignored: new Array,
    mutantsRecord: new Array,
    assurance: new Array,
    assuranceReach: new Array,
    verified: new Array
  };
  const {
    unrecorded = [],
    alwaysSelected = unrecorded,
    reached,
    reachingOnlyAssurance
  } = reach ?? {};
  const selected = new Set([...alwaysSelected, ...source.failing ?? []]);
  const ignoredButUsed = [];
  const untracked = new Set(affected.untracked);
  const reasonOf = ({ path, rules, declared }) => {
    if (!rules.length && isAssurance(path, config)) {
      return exemptWhenUnreached.assurance;
    }
    if (declared) {
      return path === mutantsRecordFile ? exemptWhenUnreached.mutantsRecord : exemptWhenUnreached.ignored;
    }
    if (!rules.length && reachingOnlyAssurance?.has(path) === true) {
      return exemptWhenUnreached.assuranceReach;
    }
    if (verified.has(path)) {
      return exemptWhenUnreached.verified;
    }
    return untracked.has(path) ? reasons.untracked : reasons.unreached;
  };
  for (const request of requests) {
    const { path, targets, ignored, full } = request;
    const files = [...targets, ...reached?.get(path) ?? []];
    if (files.length === 0 && reach !== undefined && !full) {
      reasonOf(request).push(path);
    }
    if (ignored && files.length > 0) {
      ignoredButUsed.push(path);
    }
    files.forEach((file) => selected.add(file));
  }
  const { assuranceReach, verified: unchanged } = exemptWhenUnreached;
  const details = { assuranceReach, verified: unchanged, ignoredButUsed };
  if (fullRun || reasons.unreached.length + reasons.untracked.length > 0 || reasons.record !== undefined) {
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
async function reachByImportGraphAndRecords(context, root, config, quality, outside, inside) {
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
  for (const path of inside) {
    reached.set(path, await targetsFor([path], path));
  }
  const appearingInGraphForAnyInput = new Set(assuranceOnly.size ? await query([fileNoTestImports], "importGraph") : []);
  const reachingOnlyAssurance = new Set([...assuranceOnly].filter(([, evidence]) => evidence === "reachedByRecords" || evidence.some((file) => !appearingInGraphForAnyInput.has(file))).map(([path]) => path));
  const outsideTargets = outside.length ? await targetsFor(outside) : [];
  return {
    reached: Object.fromEntries(reached),
    alwaysSelected: [...unrecordedQuality, ...outsideTargets],
    unrecorded: unrecordedQuality,
    reachingOnlyAssurance: [...reachingOnlyAssurance]
  };
}
async function queryVitestGraph(dir) {
  const root = process.cwd();
  const config = readConfig(root);
  const { quality, inside, outside } = readObject(join8(dir, "input.json"));
  assertStringArray(quality, "quality");
  assertStringArray(inside, "inside");
  assertStringArray(outside, "outside");
  const pending = [...inside, ...outside];
  const apiPath = vitestPackage(root).require.resolve("vitest/node");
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
    const result = await reachByImportGraphAndRecords(context, root, config, quality, outside, inside);
    await writeFile(join8(dir, "result.json"), JSON.stringify(result), { flag: "wx" });
  } finally {
    await context.close();
  }
}
function selectVitest(ctx) {
  return selectQuality(ctx, {
    async reach(changes, fullRunKnown) {
      if (fullRunKnown) {
        return;
      }
      const inside = changes.filter(({ traceImports }) => traceImports).map(({ path }) => path);
      const outside = ctx.changes.otherChangedOutsideRoot;
      if (!inside.length && !outside.length) {
        return {};
      }
      const dir = await mkdtemp(join8(tmpdir(), "rein-vitest-graph-"));
      try {
        await writeFile(join8(dir, "input.json"), JSON.stringify({ inside, outside, quality: ctx.quality }));
        await ctx.run(["node", fileURLToPath(import.meta.url), "vitest-graph", dir], {
          cwd: ctx.root,
          stdout: "ignore"
        });
        const result = readObject(join8(dir, "result.json"));
        assertObject(result.reached);
        const reached = new Map;
        for (const [path, files] of Object.entries(result.reached)) {
          assertStringArray(files, path);
          reached.set(path, files);
        }
        const { alwaysSelected, unrecorded, reachingOnlyAssurance } = result;
        assertStringArray(alwaysSelected, "alwaysSelected");
        assertStringArray(unrecorded, "unrecorded");
        assertStringArray(reachingOnlyAssurance, "reachingOnlyAssurance");
        return {
          reached,
          alwaysSelected,
          unrecorded,
          reachingOnlyAssurance: new Set(reachingOnlyAssurance)
        };
      } finally {
        await rm(dir, { recursive: true, force: true });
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
    await run(["node", cli, "list", "--filesOnly", `--json=${listed}`, ...config.testArgs], {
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
  const { cli, version } = vitestPackage(root);
  const relatedCommand = versionAtLeast(version, "5.1.0") ? ["related", "--no-since-last-run"] : ["related"];
  const exclude = excludeArgs(root, config.assurance);
  const selected = await selectVitest(ctx);
  return runSelection(selected, async (ready) => {
    const selection = ready.kind === "all" ? ["run", ...quality] : [...relatedCommand, ...ready.files, "--run"];
    const dir = await mkdtemp(join8(tmpdir(), "feedback-vitest-"));
    try {
      const report = join8(dir, "results.json");
      await run([
        "node",
        cli,
        ...selection,
        ...config.testArgs,
        ...exclude,
        "--reporter=default",
        "--reporter=json",
        `--outputFile=${report}`
      ]);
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
      assert5(completed.size > 0 && completed.isSubsetOf(new Set(quality)), "Vitestの実行結果がquality集合と一致しません");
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
  assert6(assurance.isSubsetOf(inExpected), "assuranceに存在しないテストか集合外の指定があります");
  assert6(config.dependencies.every((item) => item.tests.every((path) => inExpected.has(path))), "依存対応に集合外のテストがあります");
  return {
    all: expected,
    quality: [...inExpected.difference(assurance)],
    assurance: [...assurance]
  };
}
import assert7 from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  readdirSync as readdirSync2,
  readFileSync as readFileSync2,
  realpathSync as realpathSync2,
  renameSync,
  rmSync,
  writeFileSync as writeFileSync2
} from "node:fs";
import { dirname as dirname5, isAbsolute as isAbsolute3, join as join10, posix as posix2, resolve as resolve3 } from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";
var recordsDirectoryName = ".rein-records";
var recordsVersion = 4;
var unlistedNames = new Set([".git", recordsDirectoryName]);
var unrecordedSegments = new Set(["node_modules", ...unlistedNames]);
function verifiedPath(root) {
  return join10(root, recordsDirectoryName, "verified.json");
}
function recordsDirectory(root) {
  const directory = join10(root, recordsDirectoryName);
  const ignore = join10(directory, ".gitignore");
  if (tryRead(() => readFileSync2(ignore, "utf8")) !== `*
`) {
    writePlaced(ignore, `*
`);
  }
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
  const prefix = posix2.relative(top, root);
  const common = gitOutput(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const listed = (gitOutput(root, ["worktree", "list", "--porcelain", "-z"]) ?? "").split("\x00").filter((line) => line.startsWith("worktree ")).map((line) => line.slice("worktree ".length));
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
    const recordable = fromTop !== undefined && !fromTop.split("/").some((segment) => unrecordedSegments.has(segment)) && (kind === undefined || !workspace.ignored(fromTop));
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
function cachedHash(workspace) {
  const cache = new Map;
  return (path) => {
    let value = cache.get(path);
    if (value === undefined) {
      value = inputHash(workspace, path);
      cache.set(path, value);
    }
    return value;
  };
}
function snapshot(root, { gitRootPath: top, existingAncestorLockfiles }, paths) {
  const workspace = { root, top, ignored: ignoredPaths(top) };
  const hash = cachedHash(workspace);
  const contents = diffHashes(workspace, paths);
  const bundledRuntime = fileURLToPath2(import.meta.url);
  const files = [
    bundledRuntime,
    join10(dirname5(bundledRuntime), "record-modules.ts"),
    ".rein.json",
    "bunfig.toml",
    "package.json",
    ...lockfileNames,
    ...existingAncestorLockfiles
  ];
  const basis = sha256(JSON.stringify([process.version, process.versions.bun, ...files.map(hash)]));
  return { workspace, contents, hash, basis };
}
var verifiedVersion = 1;
function openVerified(root, runner, changes) {
  const state = tryRead(() => {
    const paths = changes.changedInRootAndAncestorLockfiles;
    const { contents, basis } = snapshot(root, changes, paths);
    const readable = paths.flatMap((path) => {
      const hash = contents.get(inputKey(root, path));
      return hash === undefined || hash === "unreadable" ? [] : [[path, hash]];
    });
    if (runner === "vitest") {
      const nodeVersion = execFileSync("node", ["--version"], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"]
      }).trim();
      assert7(nodeVersion.length > 0);
      return { readable, basis: sha256(JSON.stringify([basis, nodeVersion])) };
    }
    return { readable, basis };
  });
  if (!state) {
    return { unchanged: new Set, save: () => {} };
  }
  const { readable, basis } = state;
  const recorded = tryRead(() => {
    const data = readObject(verifiedPath(root));
    return data.version === verifiedVersion && data.comparison === changes.mergeBaseCommit && data.basis === basis ? stringRecord(data.files) : undefined;
  });
  return {
    unchanged: new Set(readable.filter(([path, hash]) => recorded?.[path] === hash).map(([path]) => path)),
    save() {
      try {
        saveRecordFile(root, "verified.json", {
          version: verifiedVersion,
          comparison: changes.mergeBaseCommit,
          basis,
          files: Object.fromEntries(readable)
        });
      } catch (error) {
        console.log(`全件で確かめた中身を記録できませんでした。次の実行で全件の理由が残ることがあります: ${errorMessage(error)}`);
      }
    }
  };
}
async function changedAfterRun(root, { mergeBaseCommit, gitRootPath }) {
  try {
    const [{ changedInRoot, changedOutsideRoot }, untracked] = await Promise.all([
      changesSince(root, mergeBaseCommit),
      untrackedOutsideRoot(root, gitRootPath)
    ]);
    return [...changedInRoot, ...changedOutsideRoot, ...untracked];
  } catch {
    return;
  }
}
async function openRecords(root, current, testFiles) {
  const untracked = await untrackedOutsideRoot(root, current.gitRootPath);
  const loaded = readDependencyRecords(root);
  const { workspace, contents, hash, basis } = snapshot(root, current, [
    ...current.changedInRootAndAncestorLockfiles,
    ...current.otherChangedOutsideRoot,
    ...untracked
  ]);
  const seed = loaded.kind === "valid" ? loaded.entries : new Map;
  let others;
  const candidates = (file) => {
    const local = seed.get(file);
    const found = local ? [local] : [];
    if (loaded.kind === "missing" || local !== undefined && !local.failed && local.basis !== basis) {
      others ??= worktreeEntries(root, workspace.top);
      for (const entries of others) {
        const entry = entries.get(file);
        if (entry) {
          found.push(entry);
        }
      }
    }
    return found;
  };
  const previous = new Map;
  const failing = new Set;
  const inDiff = new Set(current.changedInRootAndAncestorLockfiles);
  const stale = new Set;
  for (const file of new Set(testFiles)) {
    const found = candidates(file);
    const first = found.find(({ basis: recorded, inputs }) => recorded === basis && Object.entries(inputs).every(([path, digest]) => inDiff.has(path) || tryRead(() => hash(path)) === digest));
    if (first !== undefined) {
      seed.set(file, first);
      previous.set(file, new Set(Object.keys(first.inputs)));
      if (first.failed) {
        failing.add(file);
      }
    } else if (found.length > 0) {
      stale.add(file);
    }
  }
  const missingReason = stale.size > 0 ? staleRecords : noRecords;
  const fallback = previous.size === 0 ? missingReason : undefined;
  const fullRunReason = loaded.kind === "rejected" ? loaded.reason : fallback;
  const checks = new Map;
  return {
    previous,
    failing,
    stale,
    fullRunReason,
    inputsOf(file, { modules, reads, lists, trees, checks: observed }) {
      checks.set(file, observed);
      return new Set([
        ...Array.from(modules, (module) => inputKey(root, module)),
        ...readInputs(workspace, reads),
        ...readInputs(workspace, lists, "list"),
        ...readInputs(workspace, trees, "tree")
      ]);
    },
    async save(updates, settled) {
      const changed = await changedAfterRun(root, current);
      if ("error" in loaded) {
        throw loaded.error;
      }
      const entries = new Map(seed);
      const during = changed === undefined ? undefined : changedDuringRun(contents, diffHashes(workspace, changed));
      const savedHash = cachedHash(workspace);
      const savedEntry = ({
        inputs,
        failed
      }) => {
        const paths = [...inputs].sort();
        if (!settled || during === undefined || paths.some(during)) {
          return;
        }
        const hashed = tryRead(() => Object.fromEntries(paths.map((path) => [path, savedHash(path)])));
        return hashed && { basis, inputs: hashed, ...failed ? { failed: true } : {} };
      };
      for (const [file, update] of updates) {
        if (update === "keepPrevious") {
          continue;
        }
        const entry = update === "dropRecord" ? undefined : savedEntry(update);
        if (entry === undefined || checks.get(file)?.every((check) => check()) === false) {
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
  if (tryRead(() => readFileSync2(path, "utf8")) === content) {
    return;
  }
  const temp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync2(temp, content);
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}
import assert11 from "node:assert/strict";
import { existsSync as existsSync6 } from "node:fs";
import { mkdir, mkdtemp as mkdtemp2, readFile as readFile2, realpath, rm as rm2 } from "node:fs/promises";
import { tmpdir as tmpdir3 } from "node:os";
import { join as join12 } from "node:path";
import { pathToFileURL as pathToFileURL2 } from "node:url";
import { stripVTControlCharacters } from "node:util";
import assert10 from "node:assert/strict";
import { spawnSync as spawnSync2 } from "node:child_process";
import {
  constants,
  cpSync,
  lstatSync as lstatSync2,
  mkdirSync as mkdirSync2,
  mkdtempSync,
  readFileSync as readFileSync3,
  realpathSync as realpathSync3,
  renameSync as renameSync2,
  rmSync as rmSync2,
  writeFileSync as writeFileSync3
} from "node:fs";
import { tmpdir as tmpdir2 } from "node:os";
import { basename, dirname as dirname6, join as join11, relative as relative4 } from "node:path";
import { isDeepStrictEqual } from "node:util";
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
function durationMs(time) {
  if (time === undefined || !/^\d+(?:\.\d+)?$/.test(time)) {
    return;
  }
  const ms = Number(time) * 1000;
  return Number.isFinite(ms) ? ms : undefined;
}
function slowestLine(cases) {
  const lines = new Map;
  for (const item of cases) {
    if (elements(item, "skipped").length) {
      continue;
    }
    const number = Number(item.attributes.line);
    const ms = durationMs(item.attributes.time);
    if (!Number.isSafeInteger(number) || number < 1 || ms === undefined) {
      return;
    }
    const line = lines.get(number) ?? { number, count: 0, ms: 0 };
    line.count++;
    line.ms += ms;
    lines.set(number, line);
  }
  return [...lines.values()].sort((a, b) => b.ms - a.ms)[0];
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
    time: suite.attributes.time,
    suite,
    slowestLine: () => suiteTests - suiteSkipped > 1 ? slowestLine(cases) : undefined,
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
function probeCommand(config, file, report, preload) {
  return [
    process.execPath,
    ...config.bunArgs,
    ...preload === undefined ? [] : ["--preload=" + preload],
    "test",
    "./" + file,
    ...config.testArgs,
    "--parallel=1",
    "--reporter=junit",
    "--reporter-outfile",
    report
  ];
}
function probeCases(text, root, file, mode = "probe") {
  const result = readBunReport(text, root, new Set([file]), mode === "measure" ? false : undefined).get(file);
  assert8(result, "JUnitに対象ファイルがありません");
  const tests = [];
  const failed = [];
  const label = (name) => mode === "measure" ? name.replaceAll("\\", "\\\\").replaceAll(">", "\\>") : name;
  const separator = mode === "measure" ? " > " : " ";
  function visit(node, prefix) {
    for (const child of elements(node, "testsuite")) {
      visit(child, prefix + label(child.attributes.name ?? "") + separator);
    }
    for (const item of elements(node, "testcase")) {
      if (elements(item, "skipped").length) {
        continue;
      }
      const name = item.attributes.name;
      assert8(name !== undefined && name !== "", "JUnitにテスト名がありません");
      tests.push(prefix + label(name));
      const problems = [...elements(item, "failure"), ...elements(item, "error")];
      assert8(!problems.some((problem) => problem.attributes.type === "TimeoutError"), "時間切れで判定できません: " + prefix + name);
      if (problems.length) {
        failed.push(prefix + label(name));
      }
    }
  }
  visit(result.suite, "");
  assert8(tests.length && new Set(tests).size === tests.length, "実行テストが0件かテスト名が重複しています");
  assert8(result.failed === failed.length > 0, "ファイルとケースの失敗が一致しません");
  return { tests: tests.sort(), failed: failed.sort() };
}
import assert9 from "node:assert/strict";
function failedVitestFiles(text, root) {
  const report = JSON.parse(text);
  assertObject(report);
  assert9(Array.isArray(report.testResults), "VitestのtestResultsが配列ではありません");
  const failed = [];
  for (const file of report.testResults) {
    assertObject(file);
    assert9(typeof file.name === "string", "Vitestの結果のファイル名がありません");
    const path = relativeInside(root, file.name);
    assert9(path !== undefined && path !== "", `写しの外のテストファイルです: ${file.name}`);
    assert9(Array.isArray(file.assertionResults), "VitestのassertionResultsが配列ではありません");
    const failedAssertion = file.assertionResults.some((result) => isRecord(result) && result.status === "failed");
    if (failedAssertion || typeof file.message === "string" && file.message !== "") {
      failed.push(path);
    }
  }
  return failed;
}
var bunDefaultTimeoutMs = 5000;
var vitestDefaultTimeoutMs = { test: 5000, hook: 1e4 };
var mutatorTestVariables = new Set([
  "MUTATOR_ACTIVE",
  "MUTATOR_BUN_MANIFEST",
  "MUTATOR_BUN_OUT",
  "MUTATOR_HIT_LIMIT",
  "MUTATOR_WATCH_PARENT"
]);
var gitLocationVariables = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX"
]);
var cancellationSignals = ["SIGINT", "SIGTERM", "SIGHUP"];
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
function mutationEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !mutatorTestVariables.has(name)));
}
function vitestTimeoutMs(testArgs) {
  const lastGiven = (names, fallback) => {
    const value = [...optionValues(testArgs, ...names)].at(-1)?.value;
    const parsed = Number(value ?? fallback);
    assert10(Number.isSafeInteger(parsed) && parsed >= 0, `testArgsの${names[0]}を0以上の整数として読めません: ${value}`);
    return parsed === 0 ? fallback : parsed;
  };
  return Math.max(lastGiven(["--testTimeout", "--test-timeout"], vitestDefaultTimeoutMs.test), lastGiven(["--hookTimeout", "--hook-timeout"], vitestDefaultTimeoutMs.hook));
}
function withoutGitLocation(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !gitLocationVariables.has(name)));
}
function git2(cwd, env, args) {
  const result = spawnSync2("git", args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 268435456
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
  return tryRead(() => lstatSync2(path)) !== undefined;
}
function copyEntry(from, to) {
  mkdirSync2(dirname6(to), { recursive: true });
  cpSync(from, to, {
    recursive: true,
    verbatimSymlinks: true,
    force: true,
    mode: constants.COPYFILE_FICLONE
  });
}
function readHead(root, env) {
  const top = gitOutput(root, ["rev-parse", "--show-toplevel"], env);
  if (top === undefined || top === "") {
    throw new Unobserved("導入先のGitのrepoを読めないため、写しを作れません");
  }
  const commit = tryRead(() => git2(root, env, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]));
  if (commit === undefined || commit.trim() === "") {
    throw new Unobserved("導入先のHEADにcommitがないため、写しを作れません");
  }
  const branch = tryRead(() => git2(root, env, ["symbolic-ref", "--quiet", "HEAD"]))?.trim();
  return {
    top: realpathSync3(top),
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
    if (exists(join11(top, path))) {
      copyEntry(join11(top, path), join11(copyTop, path));
    }
  }
  git2(copyTop, env, ["reset", "--quiet"]);
  for (const manifest of listed(top, env, ["-c"])) {
    if (basename(manifest) !== "package.json") {
      continue;
    }
    const modules = join11(dirname6(manifest), "node_modules");
    if (exists(join11(top, modules)) && !exists(join11(copyTop, modules))) {
      copyEntry(join11(top, modules), join11(copyTop, modules));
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
        "node",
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
function projectCopies(root, environment, report, assertNotCancelled) {
  const env = withoutGitLocation(environment);
  const head = readHead(root, env);
  const relativeRoot = relative4(head.top, realpathSync3(root));
  async function withCopy(body) {
    const temp = realpathSync3(mkdtempSync(join11(tmpdir2(), "rein-mutation-")));
    try {
      const copyTop = join11(temp, "repo");
      try {
        makeCopy(head, copyTop, env);
      } catch (error) {
        assertNotCancelled?.();
        throw new Unobserved(`写しを作れません（${errorMessage(error)}）`);
      }
      assertNotCancelled?.();
      const temporary = join11(temp, "tmp");
      mkdirSync2(temporary);
      return await body({
        root: join11(copyTop, relativeRoot),
        report: join11(temp, report),
        env: withTemporaryDirectory(env, temporary)
      });
    } finally {
      rmSync2(temp, { recursive: true, force: true });
    }
  }
  return { withCopy, commit: head.commit };
}
function bunTestCopies(root) {
  return projectCopies(root, process.env, "report.xml").withCopy;
}
async function judgeInCopy(request) {
  const { root, config, run } = request;
  const env = mutationEnvironment();
  const testTimeoutMs = config.runner === "bun" ? bunDefaultTimeoutMs : vitestTimeoutMs(config.testArgs);
  const runner = config.runner === "bun" ? bunRunner(config, request.tests) : vitestRunner(config, request.tests);
  const failedFiles = (copy) => tryRead(() => runner.failedFiles(readFileSync3(copy.report, "utf8"), copy.root));
  let cancelled;
  const onSignal = (signal) => {
    cancelled ??= signal;
  };
  const assertNotCancelled = () => {
    if (cancelled !== undefined) {
      throw new Error(`検査失敗または取消: ${cancelled}`);
    }
  };
  for (const signal of cancellationSignals) {
    process.on(signal, onSignal);
  }
  try {
    const { withCopy, commit } = projectCopies(root, env, runner.report.file, assertNotCancelled);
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
      rmSync2(copy.report, { force: true });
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
    const baselineFile = join11(recordsDirectory(root), "mutator", "copy-baseline.json");
    const expected = {
      head: commit,
      prepare: config.prepare,
      command: runner.baselineCommand
    };
    const saved = optionalObject(baselineFile);
    let seconds = saved !== undefined && isDeepStrictEqual({ head: saved.head, prepare: saved.prepare, command: saved.command }, expected) && typeof saved.seconds === "number" && saved.seconds >= 0 ? saved.seconds : undefined;
    if (seconds === undefined) {
      seconds = await withCopy(async (copy) => {
        const baseline = await runTests(copy, request.tests);
        if (baseline.code !== 0) {
          throw new Unobserved(`壊していない写しでテストが${baseline.signal ?? baseline.code}で終わりました${listedFiles(failedFiles(copy))}`);
        }
        return baseline.seconds;
      });
      mkdirSync2(dirname6(baselineFile), { recursive: true });
      const temporary = `${baselineFile}.${process.pid}.tmp`;
      writeFileSync3(temporary, `${JSON.stringify({ ...expected, seconds })}
`);
      renameSync2(temporary, baselineFile);
    }
    const limitMs = Math.ceil(seconds * 1000 * limitFactor) + testTimeoutMs;
    const overLimit = `時間の上限（${Math.ceil(limitMs / 1000)}秒）を超えたため止めました`;
    const judgment = await withCopy(async (copy) => {
      const target = join11(copy.root, request.path);
      writeFileSync3(target, request.mutated);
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
      writeFileSync3(target, `${source}${source.endsWith(`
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
    for (const signal of cancellationSignals) {
      process.off(signal, onSignal);
    }
  }
}
function recorderModule(value) {
  assertObject(value);
  assert11(typeof value.recorderEnv === "function" && typeof value.readRecords === "function", "記録器を読み込めません");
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
      return;
    }
    const loaded = results.keys().every((file) => recorded.has(file));
    const complete = partial || results.size === candidates.size;
    if (code === 0) {
      assert11(loaded && recorded.size === results.size, "読み込んだテストとJUnitのファイル集合が一致しません");
      assert11(complete, "指定したテストの結果が欠落しています");
    } else if (!loaded || !complete || !results.values().some((result) => result.failed)) {
      return;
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
    return results;
  }
  return { states, apply };
}
function elapsed(ms) {
  if (ms === undefined) {
    return "時間不明";
  }
  return ms < 1 ? "1 ms未満" : `${Math.round(ms)} ms`;
}
function configuredReason({ path, rules }, file) {
  const inputs = rules.filter((rule) => rule.tests.includes(file)).flatMap((rule) => rule.inputs);
  const matched = [...new Set(inputs.filter((input) => matchesAny(path, [input])))];
  const patterns = matched.length === 1 && matched[0] === path ? "" : `（${matched.map(shownPath).join(", ")}）`;
  return `設定 ${shownPath(path)}${patterns}`;
}
function selectionReasons(stale, failing) {
  const rows = [];
  const reasons = new Map;
  function add(file, reason) {
    const entries = reasons.get(file) ?? new Set;
    entries.add(reason);
    reasons.set(file, entries);
  }
  return {
    inputs(changes, reached, unrecorded) {
      for (const change of changes) {
        const { path, targets } = change;
        for (const file of targets) {
          add(file, file === path ? "テスト自身の変更" : configuredReason(change, file));
        }
        for (const file of reached.get(path) ?? []) {
          if (file === path) {
            continue;
          }
          add(file, `依存記録 ${shownPath(path)}`);
        }
      }
      for (const file of unrecorded) {
        add(file, stale.has(file) ? "依存記録が古い" : "依存記録なし");
      }
    },
    collect(files, results, partial, full) {
      if (partial && !results) {
        console.error("Bun --changed の実行結果を確認できません。選択理由の表示を省略します");
        return;
      }
      for (const file of results?.keys() ?? files) {
        const parts = partial ? ["Bun --changed"] : [];
        if (failing.has(file)) {
          parts.push("前回失敗");
        }
        parts.push(...reasons.get(file) ?? []);
        const label = full ? `全件実行: ${shownPath(file)}` : `選択理由: ${shownPath(file)} ← ${parts.join("; ")}`;
        const result = results?.get(file);
        const ms = durationMs(result?.time);
        const line = result?.slowestLine();
        const detail = line ? ` 最長: ${line.number}行目の${line.count}件で${elapsed(line.ms)}` : "";
        rows.push({ label: `${label}（${elapsed(ms)}）${detail}`, ms });
      }
    },
    show() {
      for (const { label } of rows.sort((a, b) => (b.ms ?? -1) - (a.ms ?? -1))) {
        console.log(label);
      }
    }
  };
}
function selectBunQuality(ctx, previous, { fullRunReason, failing = new Set } = {}, reasons) {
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
      reasons?.inputs(changes, reached, unrecorded);
      return { reached, unrecorded };
    }
  });
}
async function auditOutside(quality, states, runBatch) {
  const outside = quality.filter((file) => !states.has(file) || states.get(file) === "keepPrevious");
  console.log(`通常選択: ${quality.length - outside.length}ファイル、選択外: ${outside.length}ファイル`);
  if (!outside.length) {
    return;
  }
  await runBatch(outside, "audit");
  for (const file of outside) {
    const state = states.get(file);
    if (typeof state === "object" && state.failed) {
      console.error(`選択外で失敗: ${file}`);
    }
  }
}
async function runBunTests(ctx, { retry, audit, explain }) {
  const { root, quality, config, run } = ctx;
  const { mergeBaseCommit } = ctx.changes;
  const records = await openRecords(root, ctx.changes, quality);
  const { previous, stale, fullRunReason } = records;
  const failing = retry ? new Set(retry) : records.failing;
  const reasons = explain ? selectionReasons(stale, failing) : undefined;
  const selected = retry ? await selectQuality(ctx, { failing, reach: async () => {
    return;
  } }) : await selectBunQuality(ctx, previous, { fullRunReason, failing }, reasons);
  const plan = audit && selected.kind === "exempt" ? { ...selected, kind: "some", files: [], ignoredButUsed: [] } : selected;
  return runSelection(plan, async (ready) => {
    if (!retry && ready.kind === "some" && stale.size > 0) {
      console.log(`依存記録が古いため、${stale.size}件のqualityを記録なしとして選びます`);
    }
    const recorderFile = join12(root, recorderPath);
    const recorder = await import(pathToFileURL2(recorderFile).href);
    recorderModule(recorder);
    const dir = await mkdtemp2(join12(await realpath(tmpdir3()), "rein-"));
    const { states, apply } = batchRecorder({ root, config }, previous);
    let settled = false;
    let failed = false;
    const runBatch = async (files, batch) => {
      const partial = batch === "changed";
      for (const file of files) {
        states.set(file, "dropRecord");
      }
      const batchDir = join12(dir, batch);
      const report = join12(batchDir, "results.xml");
      const recordDir = join12(batchDir, "records");
      const temporary = join12(batchDir, "tmp");
      await mkdir(recordDir, { recursive: true });
      await mkdir(temporary);
      const command = [process.versions.bun ? process.execPath : "bun", ...config.bunArgs, "test"];
      const options = [
        ...config.testArgs,
        `--parallel=${config.bunWorkers}`,
        "--reporter=junit",
        "--reporter-outfile",
        report,
        ...partial ? [`--changed=${mergeBaseCommit}`] : []
      ];
      const argv = [...command, ...files.map((file) => `./${file}`), ...options];
      const outcome = await run(argv, {
        displayedArgv: partial ? [...command, `（候補${files.length}件）`, ...options] : argv,
        env: withTemporaryDirectory(recorder.recorderEnv(process.env, recordDir, recorderFile, ctx.changes.gitRootPath), temporary),
        allowFailure: true
      });
      const { code, signal } = outcome;
      if (signal !== null) {
        assert11.fail(`検査失敗または取消: ${signal}`);
      }
      const recorded = new Map;
      for (const [owner, inputs] of await recorder.readRecords(recordDir, temporary)) {
        const file = repoPath(root, owner);
        recorded.set(file, records.inputsOf(file, inputs));
      }
      const results = await apply(report, files, partial, recorded, outcome);
      const usable = results !== undefined;
      if (batch !== "audit") {
        reasons?.collect(files, results, partial, ready.kind === "all");
      }
      if (code !== 0 && (!audit || !usable)) {
        settled = usable;
        assert11.fail(`検査失敗または取消: ${code}`);
      }
      failed ||= code !== 0;
    };
    try {
      const partial = !retry && ready.files.length > 0 && ready.files.length < quality.length;
      if (partial) {
        await runBatch(quality, "changed");
        const remaining = ready.files.filter((file) => states.get(file) === "keepPrevious");
        if (remaining.length > 0) {
          await runBatch(remaining, "selected");
        }
      } else if (ready.files.length > 0) {
        await runBatch(retry ?? quality, "selected");
      }
      const executed = [...states.values()].filter((update) => update !== "keepPrevious");
      if (audit) {
        await auditOutside(quality, states, runBatch);
        assert11(!failed, "--audit でテストが失敗しました");
      } else {
        console.log(`quality選択: ${executed.length}件（Bunの実行結果と補完依存の和集合）`);
      }
      assert11(states.size > 0, "候補0件: 関連テストがありません");
      const allSkipped = (executed.length ? executed : [...states.values()]).every((update) => update === "dropRecord");
      assert11(!allSkipped, "未実行: 選択したテストがすべてskipされています");
      settled = true;
    } finally {
      try {
        if (!audit && (!retry || settled)) {
          await records.save(states, settled);
        }
      } finally {
        await rm2(dir, { recursive: true, force: true });
        reasons?.show();
      }
    }
  });
}
import assert12 from "node:assert/strict";
import { spawn, spawnSync as spawnSync3 } from "node:child_process";
import { constants as constants2 } from "node:os";
import { fileURLToPath as fileURLToPath3 } from "node:url";
function isSignal(value) {
  return typeof value === "string" && Object.hasOwn(constants2.signals, value);
}
function exitStatus(value) {
  assertObject(value);
  const { code, signal } = value;
  const invalid = "監視プロセスから届いたコマンドの終わり方が不正です";
  assert12(code === null || typeof code === "number" && Number.isSafeInteger(code), invalid);
  assert12(signal === null || isSignal(signal), invalid);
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
var cancellationSignals2 = [
  "SIGINT",
  "SIGTERM",
  "SIGHUP"
];
var sigkillAfterCancelMs = 1000;
var pipeCloseWaitMs = 1000;
function commandRunner(retryCommand) {
  const runtime = fileURLToPath3(new URL(import.meta.url.endsWith(".ts") ? "./runtime.ts" : "./runtime.mjs", import.meta.url));
  return async (argv, options = {}) => {
    assert12(argv[0] !== undefined && argv[0] !== "", "実行コマンドがありません");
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
  assert12(process.connected && typeof process.send === "function", "内部の検査監視には親とのIPC接続が必要です");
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
  assert12(typeof allowFailure === "boolean");
  assert12(typeof relayStdout === "boolean");
  assert12(Array.isArray(argv) && argv.length > 0 && argv.every((arg) => typeof arg === "string"));
  const environment = stringRecord(env);
  process.stderr.on("error", keepMonitoringAfterParentPipeCloses);
  const [command, ...args] = argv;
  assert12(command !== undefined && command !== "", "実行コマンドがありません");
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
    assert12.fail(`子プロセスの終了を確認できません: ${String(failure.error)}`);
  }
  if (timedOut && cancelledBy === undefined) {
    return { ...output, code: null, signal: null, timedOut };
  }
  const failed = allowFailure ? cancellationSignals2.some((signal) => signal === result.signal) : result.code !== 0;
  if (cancelledBy !== undefined || failed) {
    if (childReports && result.code === reportedFailureExitCode) {
      throw new FailureAlreadyReported("監視プロセスが診断を表示しました");
    }
    const reason = cancelledBy ?? result.signal ?? result.code;
    assert12.fail(`検査失敗または取消: ${reason}`);
  }
  if (result.signal !== null) {
    console.error(`コマンドが${result.signal}で終わりました`);
  }
  if (!childReports) {
    return { ...output, code: result.code, signal: result.signal, timedOut };
  }
  assert12(reported, "監視プロセスからコマンドの終わり方が届きません");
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
var maxExitChecks = 5;
function deniedGroupFailure(pgid, error, readProcessList) {
  try {
    for (let check = 0;check < maxExitChecks; check++) {
      const states = liveMemberStates(readProcessList(), pgid);
      if (states.length === 0) {
        return;
      }
      if (states.some((stat) => !stat.includes("E", 1))) {
        break;
      }
    }
    return { error };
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
  const result = spawnSync3("ps", ["-A", "-o", "pid=,pgid=,stat="], { encoding: "utf8" });
  if (result.error) {
    throw result.error;
  }
  assert12(result.status === 0, `psが${result.signal ?? result.status}で終わりました: ${result.stderr.trim()}`);
  return result.stdout;
}
function liveMemberStates(processList, pgid) {
  return processList.split(`
`).flatMap((line) => {
    const [, group, stat] = line.trim().split(/\s+/);
    return Number(group) === pgid && stat !== undefined && !stat.startsWith("Z") ? [stat] : [];
  });
}
function relay(output) {
  process.stdout.on("error", () => {
    output.unpipe(process.stdout);
    output.resume();
  });
  output.pipe(process.stdout, { end: false });
}
var relayDrainLimitBytes = 1048576;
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
  assert12(!monitorsParent || process.connected, "検査の開始前に親との接続が切れました");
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
    if (stdoutBytes > 67108864) {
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
  for (const signal of cancellationSignals2) {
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
      assert12(child.stderr);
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
    for (const signal of cancellationSignals2) {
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
import assert18 from "node:assert/strict";
import { execFile as execFile2, spawn as spawn2 } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  existsSync as existsSync9,
  mkdirSync as mkdirSync5,
  readFileSync as readFileSync9,
  realpathSync as realpathSync7,
  rmSync as rmSync6,
  writeFileSync as writeFileSync9
} from "node:fs";
import { dirname as dirname9, join as join18, relative as relative5, resolve as resolve7, sep as sep4 } from "node:path";
import { isDeepStrictEqual as isDeepStrictEqual6, parseArgs, promisify } from "node:util";
import assert13 from "node:assert/strict";
import {
  realpathSync as realpathSync4,
  fchmodSync,
  lstatSync as lstatSync3,
  readFileSync as readFileSync4,
  writeFileSync as writeFileSync4,
  renameSync as renameSync3,
  rmSync as rmSync3,
  openSync,
  closeSync
} from "node:fs";
import { dirname as dirname7, join as join13, posix as posix3 } from "node:path";
function contents(path) {
  const stat = lstatSync3(path, { throwIfNoEntry: false });
  if (!stat) {
    return null;
  }
  assert13(stat.isFile() && stat.nlink === 1, `通常のファイルだけを変更できます: ${path}`);
  const bytes = readFileSync4(path);
  const text = bytes.toString("utf8");
  assert13(Buffer.from(text).equals(bytes), `UTF-8のファイルが必要です: ${path}`);
  return text;
}
function replace(path, before, after, mode) {
  const lock = path + ".rein-lock";
  const originalMode = mode ?? lstatSync3(path, { throwIfNoEntry: false })?.mode;
  const fd = openSync(lock, "wx", 384);
  let moved = false;
  try {
    if (after !== null) {
      writeFileSync4(fd, after);
      if (originalMode !== undefined) {
        fchmodSync(fd, originalMode & 511);
      }
    }
    assert13(contents(path) === before, `実行中にファイルが変わりました: ${path}`);
    if (after === null) {
      rmSync3(path);
    } else {
      renameSync3(lock, path);
      moved = true;
    }
  } finally {
    closeSync(fd);
    if (!moved) {
      rmSync3(lock, { force: true });
    }
  }
}
function acceptMutation(root, key, reason) {
  const path = join13(root, mutantsRecordFile);
  const before = contents(path);
  const records = JSON.parse(before ?? "{}");
  assert13(isRecord(records), `${mutantsRecordFile}の形式が不正です`);
  for (const [name, entry] of Object.entries(records)) {
    assert13(isRecord(entry) && typeof entry.reason === "string", `記録の理由を読めません: ${name}`);
  }
  if (Object.hasOwn(records, key)) {
    const previous = records[key];
    assert13(isRecord(previous) && previous.reason === reason, `別の理由で記録されています: ${key}`);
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
  assert13(realpathSync4(dirname7(path)) === dirname7(path), `リンク先には書き込めません: ${path}`);
}
function plannedEdits(root, kind, file) {
  const edits = readJson(file);
  assert13(Array.isArray(edits) && edits.length > 0, "空でない差分の配列が必要です");
  const globs = kind === "tests" ? readConfig(root).testGlobs : undefined;
  const paths = new Set;
  return edits.map((edit) => {
    assertObject(edit);
    const { path, before, after } = edit;
    assert13(nonblank(path) && posix3.normalize(path) === path && !paths.has(path), "差分のパスが不正か重複しています");
    paths.add(path);
    assertRepoRelativePath(path);
    assert13(!/(^|\/)(\.git|\.github|node_modules)(\/|$)/i.test(path), `変更できないパスです: ${path}`);
    assert13(globs ? matchesAny(path, globs) && after !== null : lintFile.test(path), `対象外の変更です: ${path}`);
    assert13((before === null || typeof before === "string") && (after === null || typeof after === "string") && before !== after, "beforeとafterには変更前後の全文か不在を表すnullが必要です");
    const target = join13(root, path);
    checkLocation(target);
    assert13(contents(target) === before, `変更前の内容が一致しません: ${path}`);
    return {
      path,
      target,
      before,
      after,
      mode: lstatSync3(target, { throwIfNoEntry: false })?.mode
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
  assert13(conflicts.length === 0, `復元できない変更があります: ${conflicts.join("、")}`);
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
      assert13(contents(target) === after, `検査中にファイルが変わりました: ${target}`);
    }
    keep = process.exitCode === undefined || process.exitCode === 0;
    return result;
  } finally {
    if (!keep) {
      restore(applied);
    }
  }
}
import assert14 from "node:assert/strict";
import { existsSync as existsSync7, mkdirSync as mkdirSync3, mkdtempSync as mkdtempSync2, readFileSync as readFileSync5, rmSync as rmSync4, writeFileSync as writeFileSync5 } from "node:fs";
import { dirname as dirname8, join as join14, posix as posix4 } from "node:path";
import { spawnSync as spawnSync4 } from "node:child_process";
import { isDeepStrictEqual as isDeepStrictEqual2 } from "node:util";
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
function initAstGrep(root, manager) {
  if (existsSync7(join14(root, astGrepConfig))) {
    return { created: false };
  }
  const feedback = packageScripts(root)["check:feedback"];
  assert14(typeof feedback === "string", "package.jsonのscriptsにcheck:feedbackがありません");
  const installed = spawnSync4(manager, lintCommands[manager].install, {
    cwd: root,
    stdio: ["ignore", 2, 2]
  });
  assert14(installed.status === 0, `${astGrepPackage}を入れられません。何も足していません`);
  const packagePath = join14(root, "package.json");
  const pkg = readObject(packagePath);
  const scripts = {
    ...isRecord(pkg.scripts) ? pkg.scripts : {},
    "check:feedback": astGrepScanBeforeFeedback + feedback
  };
  writeFileSync5(packagePath, `${JSON.stringify({ ...pkg, scripts }, null, 2)}
`);
  const { ruleDirectory, testDirectory } = astGrepDirectories;
  mkdirSync3(join14(root, ruleDirectory), { recursive: true });
  mkdirSync3(join14(root, testDirectory), { recursive: true });
  writeFileSync5(join14(root, astGrepConfig), `ruleDirs:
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
    assert14(isDeepStrictEqual2(withoutAstGrepSetup(atHead, feedbackAtHead), withoutAstGrepSetup(now, feedbackAtHead)), `package.jsonに、${astGrepPackage}の追加とcheck:feedbackの先頭の「${astGrepScanBeforeFeedback.trim()}」のほかの変更があります`);
    const has = (pkg) => isRecord(pkg.devDependencies) && (astGrepPackage in pkg.devDependencies);
    installedAstGrep = has(now) && !has(atHead);
  }
  const installFiles = new Set([...lockfileNames, "pnpm-workspace.yaml"]);
  const declared = new Set(paths);
  return changed.filter((path) => !declared.has(path) && path !== "package.json" && path !== astGrepConfig && !path.startsWith("ast-grep/") && !(installedAstGrep && installFiles.has(posix4.basename(path))));
}
async function checkTestChanges(root) {
  const config = readConfig(root);
  const changes = await changesWithStatus(root, comparisonBase(root, config));
  const outside = changes.flatMap(({ status, path }) => {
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
  assert14(outside.length === 0, `改善の処理が変えてよいファイルの外の変更があります: ${outside.join(", ")}`);
}
var codeFile = /\.(?:[cm]?[jt]s|[jt]sx)$/;
var configFile = /(?:^|\/)(?:\.[^/]+|[^/]+\.config\.[^/]+)$/;
async function checkPullRequest(root, kind, manager, paths) {
  const feedback = spawnSync4(manager, ["run", "check:feedback"], {
    cwd: root,
    stdio: ["ignore", 2, 2]
  });
  assert14(feedback.status === 0, "check:feedbackが通りません。PRを作りません");
  if (kind === "tests") {
    await checkTestChanges(root);
  }
  const changed = (await changesWithStatus(root, "HEAD")).map(({ path }) => path);
  assert14(changed.length > 0, "作業ツリーに変更がありません。PRを作りません");
  if (kind === "lint") {
    const normalized = paths.map((path) => posix4.normalize(path));
    const code = normalized.filter((path) => codeFile.test(path) && !configFile.test(path));
    assert14(code.length === 0, `--pathに、linterの設定でないコードのファイルがあります: ${code.join(", ")}`);
    const undeclared = lintChangesOutsideDeclared(root, changed, normalized);
    assert14(undeclared.length === 0, `--pathに無い変更があります: ${undeclared.join(", ")}`);
  }
}
function pendingPath(root) {
  return join14(gitDirectory(root), "rein/pending-pr.json");
}
function requireSettled(root) {
  const path = pendingPath(root);
  assert14(!existsSync7(path), `PR作成が未完了です。同じimprove prを再実行してください: ${path}`);
}
function worktreeTree(root, dir) {
  const tmp = mkdtempSync2(join14(dir, "pr-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join14(tmp, "index") };
    assert14(gitOutput(root, ["read-tree", "HEAD"], env) !== undefined, "HEADを読めません");
    assert14(gitOutput(root, ["add", "--all", "--", ":/"], env) !== undefined, "変更を読めません");
    const tree = gitOutput(root, ["write-tree"], env);
    assert14(nonblank(tree), "変更の内容を記録できません");
    return tree;
  } finally {
    rmSync4(tmp, { recursive: true, force: true });
  }
}
function resume(text, request, prefix) {
  const saved = JSON.parse(text);
  assertObject(saved);
  const { branch, original, parent, tree, index, commit } = saved;
  assert14(saved.request === request, "未完了のPRと引数・本文・取り込み先・originが一致しません");
  assert14(nonblank(branch) && branch.startsWith(prefix) && /^\d{14}$/.test(branch.slice(prefix.length)) && typeof original === "string" && nonblank(parent) && nonblank(tree) && nonblank(index) && (commit === undefined || nonblank(commit)), "PRの再開記録を読めません");
  return { branch, original, parent, tree, index, request, commit };
}
function commitChanges(root, saved, title) {
  const { branch, parent, tree } = saved;
  const current = gitText(root, ["branch", "--show-current"]).trim();
  const head = gitText(root, ["rev-parse", "HEAD"]).trim();
  if (current !== branch) {
    assert14(saved.commit === undefined && current === saved.original && head === parent, "再開するbranchと一致しません");
    gitText(root, ["switch", "--create", branch]);
  }
  if (head === parent && saved.commit === undefined) {
    gitText(root, ["add", "--all", "--", ":/"]);
    assert14(gitText(root, ["write-tree"]).trim() === tree, "commit前に差分が変わりました");
    gitText(root, ["commit", "--message", title]);
  }
  const commit = gitText(root, ["rev-parse", "HEAD"]).trim();
  assert14(saved.commit === undefined || saved.commit === commit, "再開するcommitと一致しません");
  assert14(gitText(root, ["log", "-1", "--format=%P%n%T%n%B"]).trim() === `${parent}
${tree}
${title.trim()}`, "commitの親・内容・題が変わっています");
  assert14(!gitText(root, ["status", "--porcelain"]), "commit後に新しい変更があります");
  return commit;
}
function preparePullRequest(root, prefix, title, requestData) {
  const path = pendingPath(root);
  mkdirSync3(dirname8(path), { recursive: true });
  const request = sha256(JSON.stringify([
    root,
    prefix,
    title,
    gitText(root, ["remote", "get-url", "origin"]),
    gitText(root, ["remote", "get-url", "--push", "origin"]),
    ...requestData
  ]));
  const previous = existsSync7(path) ? readFileSync5(path, "utf8") : null;
  const tree = worktreeTree(root, dirname8(path));
  const saved = previous === null ? {
    branch: prefix + new Date().toISOString().replaceAll(/\D/g, "").slice(0, 14),
    index: gitText(root, ["write-tree"]).trim(),
    original: gitText(root, ["branch", "--show-current"]).trim(),
    parent: gitText(root, ["rev-parse", "HEAD"]).trim(),
    tree,
    request
  } : resume(previous, request, prefix);
  assert14(saved.tree === tree, "未完了のPRと作業ツリーの内容が一致しません");
  const index = gitText(root, ["write-tree"]).trim();
  assert14(index === saved.index || index === tree, "ステージ済みの内容が変わったため再開しません");
  if (previous === null) {
    replace(path, null, JSON.stringify(saved));
  }
  const commit = commitChanges(root, saved, title);
  if (saved.commit === undefined) {
    replace(path, previous ?? JSON.stringify(saved), JSON.stringify({ ...saved, commit }));
  }
  const branch = saved.branch;
  const remote = gitText(root, ["ls-remote", "--heads", "origin", `refs/heads/${branch}`]).trim();
  assert14(remote === "" || remote === `${commit}	refs/heads/${branch}`, "originのbranchが別のcommitを指しています");
  return { path, branch, commit, resuming: previous !== null, needsPush: remote === "" };
}
import assert15 from "node:assert/strict";
import { readFileSync as readFileSync6, realpathSync as realpathSync5, writeFileSync as writeFileSync6 } from "node:fs";
import { join as join15, resolve as resolve4 } from "node:path";
import { isDeepStrictEqual as isDeepStrictEqual3 } from "node:util";
function readPlan(root, path) {
  const { test, module, faults, ...unknown } = readObject(resolve4(root, path));
  assert15(!Object.keys(unknown).length, "故障定義の未知のキー: " + Object.keys(unknown).join(", "));
  assert15(nonblank(test) && nonblank(module) && test !== module, "testとmoduleを指定してください");
  for (const file of [test, module]) {
    assertRepoRelativePath(file);
    assert15(!file.split("/").some((part) => part === ".git" || part === "node_modules") && repoPath(root, file) === file, "実ファイルを指定してください: " + file);
  }
  const source = readFileSync6(join15(root, module), "utf8");
  assert15(Array.isArray(faults) && faults.length, "faultsに故障を指定してください");
  const changes = faults.map((entry, index) => {
    assertObject(entry);
    const { from, to, filter, ...extra } = entry;
    assert15(!Object.keys(extra).length, "故障の未知のキー: " + Object.keys(extra).join(", "));
    assert15(nonblank(from) && typeof to === "string" && from !== to && (filter === undefined || nonblank(filter)), "故障定義が不正です: " + (index + 1));
    assert15(source.includes(from) && source.indexOf(from) === source.lastIndexOf(from), "置換箇所は1か所にしてください: " + (index + 1));
    return { from, to, filter: filter ?? "" };
  });
  return { source, request: { test, module, hash: sha256(source), faults: changes } };
}
async function checkFaults(root, path, compare) {
  const config = readConfig(root);
  assert15(config.runner === "bun" && process.versions.bun, "faultsはBun専用です");
  const { source, request: plan } = readPlan(root, path);
  const request = {
    ...plan,
    prepare: config.prepare,
    bunArgs: config.bunArgs,
    testArgs: config.testArgs
  };
  const { test, module } = request;
  assert15(matchesAny(test, config.testGlobs), "対象テストを指定してください");
  const before = compare === undefined ? undefined : readObject(resolve4(root, compare));
  if (before) {
    assert15(isDeepStrictEqual3(before.request, request), "比較元と検査条件または実装が異なります");
  }
  const run = commandRunner("improve faults");
  const withCopy = bunTestCopies(root);
  function execute(filter, body) {
    return withCopy(async (copy) => {
      const options = { cwd: copy.root, env: copy.env, stdout: "capture" };
      if (config.prepare.length) {
        await run(config.prepare, options);
      }
      const target = join15(copy.root, module);
      assert15(realpathSync5(target) === target && readFileSync6(target, "utf8") === source, "写しの実装が異なります");
      if (body !== source) {
        writeFileSync6(target, body);
      }
      const argv = probeCommand(config, test, copy.report);
      if (filter) {
        argv.push("-t", filter);
      }
      const { code, signal } = await run(argv, { ...options, allowFailure: true });
      const result = probeCases(readFileSync6(copy.report, "utf8"), copy.root, test);
      assert15(!signal && code === (result.failed.length ? 1 : 0), "終了コードとJUnitが一致しません");
      return result;
    });
  }
  const results = await Array.fromAsync(request.faults, async ({ from, to, filter }, index) => {
    const normal = await execute(filter, source);
    assert15(!normal.failed.length, "通常実行で失敗しました: " + normal.failed.join(", "));
    const result = await execute(filter, source.replace(from, () => to));
    assert15(isDeepStrictEqual3(result.tests, normal.tests), "故障を入れるとテスト名が変わりました");
    assert15(result.failed.length, "故障を入れてもテストが通りました: " + (index + 1));
    return result;
  });
  if (before) {
    assert15(isDeepStrictEqual3(before.results, results), "故障の検出結果が変わりました");
  }
  return { request, results };
}
import assert16 from "node:assert/strict";
import { readFileSync as readFileSync7, realpathSync as realpathSync6, writeFileSync as writeFileSync7 } from "node:fs";
import { join as join16, resolve as resolve5 } from "node:path";
import { isDeepStrictEqual as isDeepStrictEqual4 } from "node:util";
async function measure(root, file, before) {
  const config = readConfig(root);
  assert16(config.runner === "bun" && process.versions.bun, "measureはBun専用です");
  assertRepoRelativePath(file);
  assert16(!file.split("/").some((part) => part === ".git" || part === "node_modules") && repoPath(root, file) === file && matchesAny(file, config.testGlobs), "対象テストの実ファイルを指定してください");
  const source = {
    before: readFileSync7(resolve5(root, before)),
    after: readFileSync7(join16(root, file))
  };
  const run = commandRunner("improve measure");
  const withCopy = bunTestCopies(root);
  let tests;
  const order = ["before", "after", "after", "before", "before", "after"];
  const runs = await Array.fromAsync(order, async (version) => {
    const result = await withCopy(async (copy) => {
      const path = join16(copy.root, file);
      assert16(realpathSync6(path) === path && readFileSync7(path).equals(source.after), "計測中に対象テストが変わりました");
      writeFileSync7(path, source[version]);
      const options = { cwd: copy.root, env: copy.env, stdout: "capture" };
      if (config.prepare.length) {
        await run(config.prepare, options);
        assert16(readFileSync7(path).equals(source[version]), "prepareで対象テストが変わりました");
      }
      const argv = probeCommand(config, file, copy.report);
      const start = performance.now();
      await run(argv, options);
      const ms = performance.now() - start;
      const xml = readFileSync7(copy.report, "utf8");
      return { ms, tests: probeCases(xml, copy.root, file, "measure").tests };
    });
    tests ??= result.tests;
    assert16(isDeepStrictEqual4(tests, result.tests), "実行したテスト名が一致しません");
    return { version, ms: result.ms };
  });
  const median = (version) => runs.filter((r) => r.version === version).map((r) => r.ms).toSorted((a, b) => a - b)[1];
  return { file, tests, runs, beforeMs: median("before"), afterMs: median("after") };
}
import assert17 from "node:assert/strict";
import { mkdtempSync as mkdtempSync3, readFileSync as readFileSync8, rmSync as rmSync5, writeFileSync as writeFileSync8, existsSync as existsSync8, mkdirSync as mkdirSync4 } from "node:fs";
import { tmpdir as tmpdir4 } from "node:os";
import { join as join17, resolve as resolve6 } from "node:path";
import { pathToFileURL as pathToFileURL3 } from "node:url";
import { isDeepStrictEqual as isDeepStrictEqual5 } from "node:util";
async function probe(root, file, command, fault, compare, filter, line) {
  const config = readConfig(root);
  assert17(config.runner === "bun" && process.versions.bun, "probeはBun専用です");
  const [child, ...args] = validatedCommand(root, file, command, config.testGlobs);
  const request = { file, filter: filter ?? "", command: [child, ...args], fault: fault ?? "all" };
  const before = compare === undefined ? undefined : readObject(resolve6(root, compare));
  if (before) {
    assert17(isDeepStrictEqual5(before.request, request), "比較元と検査条件が異なります");
  }
  const run = commandRunner("improve probe");
  if (config.prepare.length) {
    await run(config.prepare, { stdout: "capture" });
  }
  const dir = mkdtempSync3(join17(tmpdir4(), "rein-probe-"));
  function writePreload(target, log, preload) {
    const recorder = pathToFileURL3(join17(root, recorderPath)).href;
    if (target.fault === "value") {
      writeFileSync8(log + ".ts", `import {probeJson} from ${JSON.stringify(recorder)}; probeJson(${JSON.stringify(log)});`);
    }
    if (target.fault === "output") {
      writeFileSync8(log + ".ts", `import {appendFileSync} from 'node:fs'; process.stdout.write('!rein-invalid!'); appendFileSync(${JSON.stringify(log)},'1');`);
    }
    writeFileSync8(preload, `import { probeChild } from ${JSON.stringify(recorder)}; await probeChild(${JSON.stringify([join17(root, child), ...args])},${JSON.stringify(target)},${JSON.stringify(log)},${JSON.stringify(join17(root, file))});`);
  }
  async function execute(target, name) {
    const batch = mkdtempSync3(join17(dir, "run-"));
    const report = join17(batch, "result.xml");
    const preload = join17(batch, "inject.ts");
    const log = join17(batch, "hits");
    if (target) {
      writePreload(target, log, preload);
    }
    const argv = probeCommand(config, file, report, target ? preload : undefined);
    if (name !== undefined) {
      argv.push("-t", "^" + RegExp.escape(name) + "$");
    } else if (filter !== undefined) {
      argv.push("-t", filter);
    }
    const env = probeEnvironment(batch, target?.fault);
    const { code, signal } = await run(argv, {
      stdout: "capture",
      allowFailure: true,
      env
    });
    assert17(!signal && (code === 0 || code === 1) && existsSync8(report), "テスト結果を取得できません");
    const { tests, failed } = probeCases(readFileSync8(report, "utf8"), root, file);
    assert17(code === (failed.length ? 1 : 0), "終了コードとJUnitが一致しません");
    if (name !== undefined) {
      assert17(isDeepStrictEqual5(tests, [name]), "単独実行できません: " + name);
    }
    if (!target || target.fault === "observe") {
      assert17(!failed.length, "通常実行で失敗しました: " + failed.join(", "));
    }
    const trace = existsSync8(log) ? readFileSync8(log, "utf8") : "";
    return { tests, failed, trace };
  }
  async function check(normal, target) {
    const { tests, failed, trace } = await execute(target);
    assert17(isDeepStrictEqual5(normal, tests), "故障を入れるとテスト名が変わりました");
    const label = `${target.fault} ${target.site}`;
    assert17(trace.length, "故障を再現できません。対象に故障を入れられませんでした: " + label);
    assert17(failed.length, "故障を再現できません。故障を入れてもテストが通りました: " + label);
    const isolated = [];
    if (target.fault === "copy") {
      await Array.fromAsync(failed, async (name) => {
        await execute(undefined, name);
        const single = await execute(target, name);
        assert17(single.trace.length && single.failed.length, "単独実行で故障を再現できません: " + name);
        isolated.push(name);
      });
    }
    return { failed, isolated, hits: trace.length };
  }
  try {
    if (line !== undefined && fault !== undefined) {
      const { tests } = await execute();
      const result = await check(tests, { fault, site: line });
      if (before) {
        assert17(isDeepStrictEqual5(before.tests, tests) && isDeepStrictEqual5(before.failed, result.failed) && isDeepStrictEqual5(before.isolated, result.isolated), "故障の検出結果が変わりました: " + JSON.stringify(result));
      }
      return { request, tests, ...result };
    }
    const { tests, trace } = await execute({ fault: "observe" });
    const targets = probeTargets(trace, fault);
    const previous = before && previousChecks(before, targets);
    const checks = await Array.fromAsync(targets, async (target) => ({
      ...target,
      ...await check(tests, target)
    }));
    if (previous) {
      assert17(isDeepStrictEqual5(previous.tests, tests) && isDeepStrictEqual5(previous.results, outcomes(checks)), "故障の検出結果が変わりました: " + JSON.stringify(checks));
    }
    return { request, tests, checks };
  } finally {
    rmSync5(dir, { recursive: true, force: true });
  }
}
function probeTargets(trace, fault) {
  const sites = new Map;
  for (const row of trace.trim().split(`
`).filter(Boolean)) {
    const event = JSON.parse(row);
    assertObject(event);
    assert17(nonblank(event.site), "起動した行を特定できません");
    const data = sites.get(event.site) ?? { calls: 0, copy: false };
    data.calls++;
    data.copy ||= event.copied === true;
    sites.set(event.site, data);
  }
  const targets = [];
  for (const [site, { calls, copy }] of sites) {
    if (calls > 1) {
      targets.push({ site, fault: "repeat" });
    }
    if (copy) {
      targets.push({ site, fault: "copy" });
    }
    targets.push({ site, fault: "output" }, { site, fault: "value" });
  }
  const selected = fault ? targets.filter((item) => item.fault === fault) : targets;
  assert17(selected.length, "故障を再現できません。対象の起動条件を確認してください");
  return selected;
}
var outcomes = (items) => items.map((item) => {
  assertObject(item);
  return [item.fault, item.failed, item.isolated];
});
function previousChecks(before, targets) {
  assert17(Array.isArray(before.checks), "比較元に自動検査の記録がありません");
  const results = outcomes(before.checks);
  const expected = results.map(([fault]) => fault);
  const actual = targets.map((item) => item.fault);
  assert17(isDeepStrictEqual5(expected, actual), `故障の検出結果が変わりました。検査対象: ${expected.join(", ")} → ${actual.join(", ")}`);
  return { tests: before.tests, results };
}
function validatedCommand(root, file, command, globs) {
  const [script, ...args] = command;
  assert17(script !== undefined && script !== "" && existsSync8(resolve6(root, script)), "子プロセスのスクリプトがありません");
  const child = repoPath(root, script);
  assertRepoRelativePath(child);
  assertRepoRelativePath(file);
  assert17(matchesAny(file, globs) && repoPath(root, file) === file && existsSync8(join17(root, file)), "対象テストを指定してください");
  return [child, ...args];
}
function trackShellCopies(batch, env) {
  const bin = join17(batch, "bin");
  mkdirSync4(bin);
  writeFileSync8(join17(batch, "hits.copies"), "");
  const record = [
    "for dest do :; done",
    'case "$dest" in /*) ;; *) dest="$PWD/$dest";; esac',
    'printf "%s\\000" "$dest" >> "$bin/../hits.copies"',
    ""
  ];
  const install = (name, command) => writeFileSync8(join17(bin, name), ["#!/bin/sh", "bin=${0%/*}", ...command, ...record].join(`
`), {
    mode: 448
  });
  install("cp", [
    'case "$PATH" in *"$bin:"*) ;; *) exit 127;; esac',
    'PATH=${PATH%%"$bin:"*}${PATH#*"$bin:"}',
    'command cp "$@" || exit "$?"'
  ]);
  install("absolute-cp", ['"$@" || exit "$?"']);
  env.PATH = bin + ":" + (env.PATH ?? "/usr/bin:/bin");
}
function probeEnvironment(batch, fault) {
  const temporary = join17(batch, "tmp");
  mkdirSync4(temporary);
  const env = withTemporaryDirectory(process.env, temporary);
  if (process.platform !== "win32" && (fault === "observe" || fault === "copy")) {
    trackShellCopies(batch, env);
  }
  return env;
}
var forms = {
  start: "start <tests|lint>",
  measure: "measure <テスト> --before <退避したテスト>",
  faults: "faults <定義.json> [--compare <比較元>]",
  probe: "probe <テスト> [--fault <repeat|copy|output|value> [--at <行番号>]] [--filter <正規表現>] [--compare <比較元>] -- <子スクリプト> [引数...]",
  startSpeed: "start speed",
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
  prTests: "pr tests --title <題> --body-file <本文のファイル>",
  prLint: "pr lint --title <題> --body-file <本文のファイル> [--path <自分で変えた設定>]...",
  runTests: "run tests --module <pathspec> [--module <pathspec>]... -- <エージェントのコマンド>",
  runLint: "run lint -- <エージェントのコマンド>",
  finish: "finish tests --exit <0|1>",
  finishLint: "finish lint --exit <0|1> --body-file <報告のファイル>"
};
function usage(action, kind) {
  const all = Object.values(forms);
  const matches = all.filter((form) => form.split(" ")[0] === action);
  const exact = matches.find((form) => form.split(" ")[1] === kind);
  const choices = matches.length ? matches : all;
  return `improveは${(exact === undefined ? choices : [exact]).map((form) => `「improve ${form}」`).join("か")}の形で呼びます`;
}
var branchPrefixes = { tests: "rein/improve-tests-", lint: "rein/improve-lint-" };
var requiredScripts = { tests: "mutation", lint: "check:feedback" };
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
  assert18(problems.some(({ found }) => found.length === 0), `PRの本文が「improve body」の雛形の節を持っていません
${problems.map(({ candidate, found }) => `improve body ${candidate}: ${found.join("、")}`).join(`
`)}`);
}
var outputLimit = 67108864;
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
  assert18(Array.isArray(value), message);
  return value.map((entry) => {
    assertObject(entry);
    return entry;
  });
}
var text = (value) => typeof value === "string" ? value : "";
var login = (value) => isRecord(value) ? text(value.login) : "";
async function defaultBranch(root) {
  const args = ["repo", "view", "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"];
  return (await gh(root, args)).trim();
}
function speedPlan(root) {
  const { runner, mutation } = readConfig(root);
  assert18(runner === "bun", "テストの高速化にはBunの--explainと--auditが必要です");
  const scripts = packageScripts(root);
  assert18(mutation && typeof scripts.mutation === "string", "検出力を比較するにはmutationを接続してください");
  assert18(typeof scripts["check:affected"] === "string", "check:affectedを接続してください");
  return {
    proceed: true,
    steps: [
      "ローカルでテストの重複した準備を減らすか、独立したケースを並列に実行する。既存の差分を保ち、commit・PRは作らない。編集前に失敗したら変更せず原因を報告する。",
      "差分があれば bun run check:affected --explain --audit。差分がなければ REIN_FULL=1 bun run check:affected --explain。指定範囲で時間のかかる1ファイルを読み、重複する準備、独立したケース、検査対象の実装を特定する。複数のテストで同じCLI起動が遅い場合は、起動時の処理を単独で測る。本体に原因があれば本体を編集せず、根拠と改善案を報告して止める。根拠がなければ変更しない。",
      "対象テストを単独で実行して成功を確認し、編集前の作業ファイルをcheckout外に退避する。テスト対象の本体ごとに bun run mutation <モジュール> が成功した直後に .rein-records/mutator/report/mutation.json を別々に退避する。子プロセス内の本体で全件が未到達なら、導入先の故障定義がある場合だけ bun scripts/rein/runtime.mjs improve faults <定義.json> の標準出力をcheckout外に保存して代用する。検出済みの故障が0件なら編集しない。",
      "Bun の子プロセスをまとめる前に bun scripts/rein/runtime.mjs improve probe <テスト> -- <子スクリプト> [引数の先頭...] の標準出力をcheckout外に保存する。呼び出し元ごとに2回目以降、コピー先（単独実行も照合）、出力破損、JSONの値の変更を自動で試す。編集後は -- の前に --compare <保存先> を追加して失敗するテスト名を照合する。追えない条件は一時コピーで比べる。",
      "実装・選択設定・検査内容を変えず、共有するのは不変の準備結果だけにする。並列数を増やす前に負荷と上限を示して利用者に確認する。許可を得たら、まず独立した2組を別々の一時領域で実行し、片方が失敗しても両方の後片付けを待って失敗を伝える。",
      "編集後は bun scripts/rein/runtime.mjs improve measure <テスト> --before <退避したテスト> で新旧を各3回交互に測り、bun run check:affected --explain --audit、本体ごとの bun run mutation <モジュール> --compare <退避したファイル> を行う。代用した本体は improve faults <定義.json> --compare <保存先> で照合し、標準検査の未到達件数と分けて報告する。",
      "編集後の通常検査の失敗、テスト名や結果の不一致、見逃し、判定不能、必要な検査の未実施があれば自分の変更だけを戻す。中央値に加えて各組の差を見る。短縮が不明確なら同条件でもう一度だけ交互に測り、全計測を含めて判断する。それでもばらつきに埋もれる場合は戻す。前後の中央値、実行件数、再検出・見逃し・判定不能の件数と未確認範囲を報告する。"
    ]
  };
}
async function start(root, kind, manager) {
  requireSettled(root);
  const script = requiredScripts[kind];
  assert18(typeof packageScripts(root)[script] === "string", `package.jsonのscriptsに${script}がありません`);
  const changed = gitText(root, ["status", "--porcelain"]);
  assert18(changed === "", `作業ツリーに変更があります
${changed}`);
  await gh(root, ["auth", "status"]);
  const args = ["pr", "list", "--state", "open", "--limit", "1000", "--json", "headRefName"];
  const open = await ghJson(root, args);
  const openPullRequests = records(open).map((pullRequest) => text(pullRequest.headRefName)).filter((branch) => Object.values(branchPrefixes).some((prefix) => branch.startsWith(prefix)));
  if (openPullRequests.length > 0) {
    return { proceed: false, openPullRequests };
  }
  const { checkFeedback, astGrep } = lintCommands[manager];
  readConfig(root);
  const steps = improvementSteps(kind);
  const path = evidencePath(root, kind);
  mkdirSync5(dirname9(path), { recursive: true });
  writeFileSync9(path, "");
  return kind === "lint" ? { proceed: true, steps, commands: { checkFeedback, astGrep } } : { proceed: true, steps };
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
    assert18(nonblank(headRefName) && nonblank(mergedAt) && Number.isFinite(Date.parse(mergedAt)), "mergeしたPRの情報が不足しています");
    return { number: prNumber(number), headRefName, time: Date.parse(mergedAt) };
  });
  const origins = new Map;
  for (const { rule, pr } of records(items, "起点候補の配列が必要です")) {
    assert18(nonblank(rule), "規則名が必要です");
    const candidate = merged.find((entry) => entry.number === pr);
    assert18(candidate !== undefined && candidate.headRefName.startsWith(branchPrefixes.lint), `改善のPRを確認できません: ${String(pr)}`);
    const previous = origins.get(rule);
    if (!previous || previous.time < candidate.time) {
      origins.set(rule, candidate);
    }
  }
  return Array.from(origins, ([rule, origin]) => ({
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
  assert18(nonblank(path) && !path.startsWith("-"), "モジュールのパスが不正です");
  assertRepoRelativePath(repoPath(root, path));
}
function runMutation(root, manager, args, timeoutMs) {
  const run = commandRunner("mutationを同じ引数で再実行");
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
  assert18(typeof value === "number" && Number.isSafeInteger(value) && value > 0, "PR番号は正の整数で指定してください");
  return value;
}
function countFindings(source, items) {
  const known = new Set(records(source.pullRequests).map((pr) => prNumber(pr.number)));
  for (const revert of records(source.reverts)) {
    assert18(Array.isArray(revert.pullRequests), "revertのPR番号の配列が必要です");
    for (const number of revert.pullRequests) {
      known.add(prNumber(number));
    }
  }
  const groups = new Map;
  for (const item of records(items, "指摘の配列が必要です")) {
    const { issue, pr } = item;
    assert18(nonblank(issue), "指摘の名前が必要です");
    const number = prNumber(pr);
    assert18(known.has(number), `収集結果にないPRです: ${number}`);
    const prs = groups.get(issue) ?? new Set;
    prs.add(number);
    groups.set(issue, prs);
  }
  const counted = Array.from(groups, ([issue, prs]) => ({
    issue,
    prs: [...prs].sort((a, b) => a - b)
  }));
  return {
    rules: counted.filter(({ prs }) => prs.length >= 2),
    candidates: counted.filter(({ prs }) => prs.length === 1)
  };
}
function fileOutsideCheckout(root, bodyFile, option = "--body-file") {
  const top = realpathSync7(gitText(root, ["rev-parse", "--show-toplevel"]).replace(/\n$/, ""));
  const body = realpathSync7(resolve7(root, bodyFile));
  assert18(relative5(top, body).startsWith(".." + sep4), `${option}はcheckoutの外に置いてください: ${bodyFile}`);
  return body;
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
  assert18(matches.length === 1 && pr && pr.headRefName === branch && pr.headRefOid === commit && pr.baseRefName === base && pr.isDraft === true && pr.isCrossRepository === false && pr.state === "OPEN" && nonblank(pr.url), "既存PRが再開するdraft PRと一致しません");
  return pr.url;
}
async function openPullRequest(root, kind, manager, { title, bodyFile, paths }) {
  const body = fileOutsideCheckout(root, bodyFile);
  const bodyText = readFileSync9(body, "utf8");
  assertBodyFilled(bodyText, kind);
  if (!existsSync9(pendingPath(root))) {
    await checkPullRequest(root, kind, manager, paths);
  }
  const base = await defaultBranch(root);
  const { path, branch, commit, resuming, needsPush } = preparePullRequest(root, branchPrefixes[kind], title, [base, bodyText, ...paths]);
  const existing = resuming ? await existingDraft(root, branch, base, commit) : undefined;
  if (needsPush) {
    assert18(existing === undefined, "既存PRのbranchがoriginにありません");
    gitText(root, ["push", "--set-upstream", "origin", branch]);
  }
  assert18(readFileSync9(body, "utf8") === bodyText, "PRの本文が変わりました");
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
  assert18(nonblank(url), "PRのURLを取得できません");
  rmSync6(path);
  return { branch, url: url.trim() };
}
function improvementSteps(kind) {
  const steps = kind === "tests" ? [
    forms.scan,
    "非ゼロでもresultsを調べ、incomplete・errorsは報告。survived・uncoveredのchildProcessは先に差分なしで再検査。検出済み・観測不能は理由を残す。",
    forms.verify,
    "製品を変えず独立した期待値で境界を検査。未検出の再試行は1回。同等・無価値な変異だけ理由付きで受容。",
    forms.accept,
    "検出・記録を追加した場合のみ: body tests → " + forms.prTests,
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
    "提案時のみ: body lintまたはbody review → " + forms.prLint,
    "提案なしでもbody reportを埋める。未集計なら理由を記す。",
    forms.finishLint
  ];
  return [
    "bun scripts/rein/runtime.mjs improve",
    "作業ファイルはcheckout外。差分は[{path,before,after}]の全文JSON（不在はnull）。本文・報告は雛形を補完。競合は上書きせず、merge禁止。未完了・失敗はexit 1、成功は0。",
    ...steps
  ];
}
function evidencePath(root, kind) {
  return join18(dirname9(resultPath(root)), `improve-${kind}.jsonl`);
}
function recordEvidence(root, kind, entry) {
  const path = tryRead(() => evidencePath(root, kind));
  if (path !== undefined && existsSync9(path)) {
    appendFileSync(path, JSON.stringify(entry) + `
`);
  }
}
function reportSections(root, kind) {
  if (kind === "review") {
    return {};
  }
  const path = tryRead(() => evidencePath(root, kind === "tests" ? "tests" : "lint"));
  if (path === undefined || !existsSync9(path)) {
    return {};
  }
  const entries = readFileSync9(path, "utf8").split(`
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
  if (edits.length === 0 || item.status === "existing") {
    item.status = "existing";
    return "killed（既存テストで検出済み）";
  }
  const from = entry.edited === true ? edits.length - 1 : item.missedAt;
  if (from !== undefined && from < edits.length && item.status !== "added") {
    item.status = "added";
    const files = [...new Set(edits.slice(from).flat())];
    item.details = [text(entry.details), ...files].filter(Boolean).join("、");
  }
  return item.status === "added" ? "killed" : "killed（変更前の検出状況は未確認）";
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
      status: "unknown",
      details: text(details)
    };
    if (entry.detected !== true && item.status === "added") {
      item.status = "unknown";
    }
    item.history.push(verificationResult(entry, item, edits));
    attempts.set(id, item);
  }
  const filled = {};
  for (const { id, history, status, details } of attempts.values()) {
    const heading = status === "added" ? "埋めた壊し方" : "埋めていない壊し方";
    filled[heading] = [
      filled[heading],
      [`- ${id}: ${history.join(" → ")}`, details].filter(Boolean).join("、")
    ].filter(Boolean).join(`
`);
  }
  return filled;
}
function resultPath(root) {
  return join18(gitDirectory(root), "rein/improve-result.json");
}
function finish(root, kind, exit, bodyFile) {
  let report;
  if (bodyFile !== undefined) {
    report = readFileSync9(fileOutsideCheckout(root, bodyFile), "utf8");
    const problems = bodyProblems(report, "report");
    assert18(problems.length === 0, `報告が「improve body report」の雛形の節を持っていません: ${problems.join("、")}`);
  }
  const path = resultPath(root);
  mkdirSync5(dirname9(path), { recursive: true });
  writeFileSync9(path, `${JSON.stringify({ kind, exit, report })}
`);
  rmSync6(evidencePath(root, kind), { force: true });
  return report;
}
function readResult(path, kind) {
  let result;
  try {
    result = JSON.parse(readFileSync9(path, "utf8"));
  } catch (error) {
    assert18(!hasErrorCode(error, "ENOENT"), `エージェントが「improve finish ${kind}」を呼ばずに終わりました`);
    throw new Error(`improve finishの結果を読めません: ${path}`, { cause: error });
  }
  assert18(isRecord(result) && (result.exit === 0 || result.exit === 1), `improve finishの結果を読めません: ${path}`);
  assert18(result.kind === kind, `エージェントが「improve finish ${String(result.kind)}」を呼びました。「improve finish ${kind}」ではありません`);
  assert18(kind === "tests" || typeof result.report === "string", `improve finishの結果に報告がありません: ${path}`);
  return { exit: result.exit, report: kind === "lint" ? String(result.report) : undefined };
}
async function runAgent(root, manager, kind, modulePathspecs, command) {
  requireSettled(root);
  const result = resultPath(root);
  rmSync6(result, { force: true });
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
    rmSync6(evidencePath(root, kind), { force: true });
    rmSync6(result, { force: true });
  }
}
function applyLint(root, manager, items, command) {
  return withEdits(root, "lint", fileOutsideCheckout(root, items, "--items"), async () => {
    const run = commandRunner("差分と検査を確認してimprove apply lintを再実行");
    async function check(argv, message) {
      const { code, stdout } = await run(argv, {
        cwd: root,
        stdout: "capture",
        allowFailure: true
      });
      process.stderr.write(stdout);
      assert18(code === 0, message);
    }
    await check(command, "規則の検査に失敗しました");
    const feedback = [manager, "run", "check:feedback"];
    if (!isDeepStrictEqual6(command, feedback)) {
      await check(feedback, "check:feedbackが通りません");
    }
    return { applied: true };
  });
}
async function verifyMutation(root, manager, module, key, items) {
  checkModule(root, module);
  const verified = await withEdits(root, "tests", items === undefined ? undefined : fileOutsideCheckout(root, items, "--items"), async (paths) => {
    const { stdout, code } = await runMutation(root, manager, [module, "--key", key]);
    const report = JSON.parse(stdout);
    assertObject(report);
    assert18(report.key === key && nonblank(report.verdict), "指定した鍵の判定を読めません");
    const detected = code === 0 && report.verdict === "killed" && report.unobserved === undefined;
    if (!detected) {
      process.exitCode = 1;
    }
    return { report, detected, paths };
  });
  const { report, detected, paths } = verified;
  recordEvidence(root, "tests", {
    module,
    key,
    verdict: report.verdict,
    detected,
    unobserved: report.unobserved !== undefined,
    edited: paths.length > 0,
    paths: detected ? paths : [],
    details: verificationDetails(report)
  });
  return report;
}
var isKind = (kind) => kind === "tests" || kind === "lint";
function improve(root, args, manager) {
  const separator = args.indexOf("--");
  const command = separator === -1 ? [] : args.slice(separator + 1);
  const { values: options, positionals } = parseArgs({
    args: separator === -1 ? args : args.slice(0, separator),
    allowPositionals: true,
    options: {
      at: { type: "string" },
      filter: { type: "string" },
      fault: { type: "string" },
      before: { type: "string" },
      compare: { type: "string" },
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
  const help = usage(action, kind);
  const takesCommand = action === "run" || action === "apply" || action === "probe";
  assert18(rest.length === 0 && (takesCommand ? command.length > 0 : separator === -1), help);
  const only = (...allowed) => Object.keys(options).every((option) => allowed.some((key) => key === option));
  function findingInputs() {
    const { items } = options;
    assert18(nonblank(kind) && nonblank(items) && only("items"), help);
    return { source: readObject(kind), items: readJson(items) };
  }
  const actions = {
    measure() {
      assert18(nonblank(kind) && nonblank(options.before) && only("before"), help);
      return measure(root, kind, options.before);
    },
    faults() {
      assert18(nonblank(kind) && only("compare"), help);
      return checkFaults(root, kind, options.compare);
    },
    probe() {
      const { fault, compare } = options;
      assert18(nonblank(kind) && (fault === undefined || fault === "repeat" || fault === "copy" || fault === "output" || fault === "value") && (options.at === undefined || fault !== undefined && /^[1-9]\d*$/.test(options.at)) && only("fault", "compare", "filter", "at"), help);
      return probe(root, kind, command, fault, compare, options.filter, options.at);
    },
    accept() {
      const { key, reason } = options;
      assert18(kind === undefined && nonblank(key) && nonblank(reason) && only("key", "reason"), help);
      return acceptMutation(root, key, reason);
    },
    apply() {
      const { items } = options;
      assert18(kind === "lint" && nonblank(items) && only("items"), help);
      return applyLint(root, manager, items, command);
    },
    verify() {
      const { key, items } = options;
      assert18(nonblank(kind) && nonblank(key) && only("key", "items"), help);
      return verifyMutation(root, manager, kind, key, items);
    },
    scan() {
      const { module: modules = [], "timeout-ms": limit } = options;
      assert18(kind === undefined && modules.length > 0 && only("module", "timeout-ms"), help);
      const timeoutMs = limit === undefined ? undefined : Number(limit);
      assert18(timeoutMs === undefined || Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2147483647, help);
      return scanModules(root, manager, modules, timeoutMs);
    },
    diagnose() {
      assert18(nonblank(kind) && only(), help);
      const { invalid, valid, existing } = readObject(kind);
      for (const count of [invalid, valid, existing]) {
        assert18(typeof count === "number" && Number.isSafeInteger(count) && count >= 0, "診断の件数には0以上の整数が必要です");
      }
      assert18(invalid !== 0 && valid === 0, "違反の例だけを報告する規則にしてください");
      return { severity: existing === 0 ? "error" : "warning" };
    },
    review() {
      const { source, items } = findingInputs();
      return reviewOrigins(source, items);
    },
    count() {
      const { source, items } = findingInputs();
      const counted = countFindings(source, items);
      const candidates = counted.candidates.map(({ issue, prs }) => `- 閾値未満: ${issue} (#${prs.join(", #")}、重複を除き${prs.length} PR)`).join(`
`) || "なし";
      recordEvidence(root, "lint", { candidates });
      return counted;
    },
    findings() {
      assert18(kind === undefined && only(), help);
      return findings(root);
    },
    "ast-grep-init"() {
      assert18(kind === undefined && only(), help);
      return initAstGrep(root, manager);
    },
    body() {
      assert18((kind === "review" || kind === "report" || isKind(kind)) && only(), help);
      return bodyTemplate(kind, reportSections(root, kind));
    },
    start() {
      if (kind === "speed" && only()) {
        return speedPlan(root);
      }
      assert18(isKind(kind) && only(), help);
      return start(root, kind, manager);
    },
    pr() {
      const { title, "body-file": bodyFile, path: paths = [] } = options;
      assert18(isKind(kind) && title !== undefined && title !== "" && bodyFile !== undefined && bodyFile !== "" && only("title", "body-file", "path") && (kind === "lint" || paths.length === 0), help);
      return openPullRequest(root, kind, manager, { title, bodyFile, paths });
    },
    run() {
      const { module: modules = [] } = options;
      assert18(isKind(kind) && only("module") && (kind === "tests" ? modules.length > 0 : modules.length === 0), help);
      return runAgent(root, manager, kind, modules, command);
    },
    finish() {
      const { exit, "body-file": bodyFile } = options;
      assert18(isKind(kind) && (exit === "0" || exit === "1") && only("exit", "body-file") && (kind === "tests" ? bodyFile === undefined : bodyFile !== undefined && bodyFile !== ""), help);
      return finish(root, kind, exit === "0" ? 0 : 1, bodyFile);
    }
  };
  const handler = Object.hasOwn(actions, action) ? actions[action] : undefined;
  assert18(handler, help);
  return handler();
}
import assert20 from "node:assert/strict";
import {
  existsSync as existsSync11,
  mkdtempSync as mkdtempSync4,
  readFileSync as readFileSync10,
  realpathSync as realpathSync8,
  rmSync as rmSync7,
  writeFileSync as writeFileSync11
} from "node:fs";
import { createRequire as createRequire2 } from "node:module";
import { tmpdir as tmpdir5 } from "node:os";
import { dirname as dirname10, join as join21, resolve as resolve9, sep as sep5 } from "node:path";
import { pathToFileURL as pathToFileURL4 } from "node:url";
import { join as join19 } from "node:path";
function bunfigHasSettingsOutsideInstall(root) {
  let lastHeaderIsInstall;
  for (const raw of existingText(join19(root, "bunfig.toml"))?.split(/\r?\n/) ?? []) {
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
import assert19 from "node:assert/strict";
import { existsSync as existsSync10, writeFileSync as writeFileSync10 } from "node:fs";
import { join as join20, resolve as resolve8 } from "node:path";
var configNames = ["vitest.config", "vite.config"];
var configExtensions = ["ts", "mts", "cts", "js", "mjs", "cjs"];
function vitestRunnerArgs(root, config) {
  let given;
  for (const { name, value } of optionValues(config.testArgs, "--config", "-c")) {
    assert19(value !== undefined && value !== "" && !value.startsWith("-"), `testArgs の ${name} に、Vitest の設定ファイルのパスがありません`);
    given = value;
  }
  return (tests, directory) => {
    const repoConfig = given === undefined ? configNames.flatMap((name) => configExtensions.map((ext) => join20(root, name + "." + ext))).find((path) => existsSync10(path)) : resolve8(root, given);
    const file = join20(directory, "vitest.config.mjs");
    const include = tests.map((path) => excludePattern(root, path));
    const load = repoConfig === undefined ? `const loaded = {};
` : `import loaded from ${JSON.stringify(repoConfig)};
`;
    writeFileSync10(file, `${load}export default async (env) => {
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
var timeoutFactor = 3;
var baselineFailureExitCode = 4;
var preloadOriginalVariable = "REIN_MUTATION_BUN_OPTIONS";
var instrumentationPreloadVariable = "REIN_MUTATOR_BUN_PRELOAD";
var userPreloadsVariable = "REIN_MUTATION_USER_PRELOADS";
var userPreloadPrefix = "--preload=";
var wrappingGuide = "setup-reinスキルの「ファイルの配置と接続」のとおり、環境変数はcheck:affectedとmutationのscriptを包んで渡してください";
function escapeGlob(path) {
  return path.replace(/[*?[\]{}()]/g, "[$&]");
}
function resolveMutator(root) {
  const manifest = nearestFile(root, "node_modules/@mizchi/mutator/package.json") ?? assert20.fail(`@mizchi/mutatorを読み込めません。導入先のdevDependenciesに固定版で入れてください: ${root}から親のディレクトリのnode_modulesにありません`);
  return join21(dirname10(realpathSync8(manifest)), "dist", "index.js");
}
function resolveInstrumentationPreload(mutatorEntry) {
  let bunEntry;
  try {
    bunEntry = realpathSync8(createRequire2(mutatorEntry).resolve("@mizchi/mutator-bun"));
  } catch {
    assert20.fail(`@mizchi/mutator-bunを読み込めません。壊し方を実行せずに止めます。@mizchi/mutatorの版を確かめてください: ${mutatorEntry}から解決できません`);
  }
  const preload = join21(dirname10(dirname10(bunEntry)), "src", "preload.js");
  assert20(isFile(preload), `@mizchi/mutator-bunの計測のpreloadがありません。壊し方を実行せずに止めます。@mizchi/mutatorの版を確かめてください: ${preload}`);
  return preload;
}
function mutatorFiles(root) {
  const directory = join21(recordsDirectory(root), "mutator");
  const config = join21(directory, "mutator.config.json");
  writePlaced(config, `{}
`);
  const report = join21(directory, "report");
  rmSync7(report, { recursive: true, force: true });
  writePlaced(join21(root, ".mutator", ".gitignore"), `*
`);
  return { directory, config, report };
}
function bunRunnerArgs(root, config, tests, directory) {
  const testSet = new Set(tests);
  const ignored = mutationTestFiles(root).filter((file) => !testSet.has(file));
  const bunfig = join21(directory, "bunfig.toml");
  writeFileSync11(bunfig, `[test]
preload = [${JSON.stringify(join21(root, mutationPreloadPath))}]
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
function bunTestEnvironment(root, config) {
  const user = process.env.BUN_OPTIONS;
  const timeout = bunDefaultTimeoutMs * timeoutFactor;
  const offending = config.bunArgs.find((arg) => !arg.startsWith("-") || /\s/.test(arg));
  assert20(offending === undefined, `bunArgsの「${offending}」は、mutationでは渡せません。壊し方を実行せずに止めます。bunArgsの各要素は-で始め、空白を含めず、値を取る引数は--env-file=.env.testのように=でつないでください。スクリプトなら、${wrappingGuide}`);
  const options = [
    `"--preload=${join21(root, mutationPreloadPath)}"`,
    ...user === undefined || user.trim() === "" ? [] : [user],
    `--timeout=${timeout}`,
    ...config.bunArgs.filter((arg) => !arg.startsWith(userPreloadPrefix))
  ];
  const preloads = config.bunArgs.filter((arg) => arg.startsWith(userPreloadPrefix)).map((arg) => arg.slice(userPreloadPrefix.length));
  const env = {
    ...mutationEnvironment(),
    BUN_OPTIONS: options.join(" "),
    [preloadOriginalVariable]: JSON.stringify(user ?? null),
    [userPreloadsVariable]: JSON.stringify([root, ...preloads])
  };
  assert20(!bunfigHasSettingsOutsideInstall(root), "bunfig.tomlが[install]のほかの設定を持つため、壊し方を実行せずに止めます。mutationは導入先のbunfig.tomlを引き継がず、[install]だけのbunfig.tomlで動きます");
  return env;
}
function offset(lineStarts, { line, column }) {
  const start = lineStarts[line - 1];
  assert20(start !== undefined, `mutatorの報告の行がソースにありません: ${line}`);
  return start + column - 1;
}
function readJudged(file, path) {
  assert20(existsSync11(file), "mutatorが報告を書かずに終わりました。標準エラーのmutatorの診断を確かめてください（壊す前のテストの失敗など）");
  const report = readObject(file);
  assertObject(report.files);
  const entry = report.files[path];
  if (entry === undefined) {
    return [];
  }
  assertObject(entry);
  assert20(typeof entry.source === "string" && Array.isArray(entry.mutants));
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
      status: mutant.status,
      outcome: verdicts.get(mutant.status) ?? {
        reason: `mutatorが判定を返しませんでした（${mutant.status}${typeof mutant.statusReason === "string" ? `: ${mutant.statusReason}` : ""}）`
      }
    };
  });
}
function previousDetections(root, path, file) {
  if (file === undefined) {
    return;
  }
  const input = resolve9(root, file);
  assert20(isFile(input), `比較元のmutation.jsonを読めません: ${file}`);
  const saved = realpathSync8(input);
  const output = join21(root, recordsDirectoryName, "mutator", "report");
  assert20(!existsSync11(output) || !saved.startsWith(realpathSync8(output) + sep5), "比較元をmutatorの出力先から別の場所にコピーしてください");
  const entries = readJudged(saved, path);
  assert20(new Set(entries.map(({ item }) => item.key)).size === entries.length, "比較元の壊し方の鍵が重複しています");
  const before = entries.filter(({ status }) => status === "Killed");
  assert20(before.length > 0, `比較元に${path}で検出した壊し方がありません`);
  assert20(before[0]?.source === readFileSync10(join21(root, path), "utf8"), `比較元と実装が異なります: ${path}`);
  return before;
}
function compareDetections(before, after) {
  assert20(before[0]?.source === after[0]?.source, `比較元と実装が異なります: ${before[0]?.item.path}`);
  const current = new Map(after.map((entry) => [entry.item.key, entry]));
  assert20(current.size === after.length, "比較先の壊し方の鍵が重複しています");
  const lost = [];
  const uncertain = [];
  let retained = 0;
  for (const { item, range } of before) {
    const next = current.get(item.key);
    assert20(next && next.range.start === range.start && next.range.end === range.end && next.item.replacement === item.replacement && next.item.rule === item.rule, `比較先に同じ壊し方がありません: ${item.key}`);
    if (next.status === "Killed") {
      retained++;
    } else if (!next.item.childProcess && (next.outcome === "survived" || next.outcome === "uncovered")) {
      lost.push(next.item);
    } else {
      uncertain.push({ ...next.item, status: next.status });
    }
  }
  return { retained, lost, uncertain };
}
function assertMteMutants(mutants) {
  for (const value of mutants) {
    assertObject(value);
    assert20(typeof value.id === "string" && typeof value.mutatorName === "string" && typeof value.replacement === "string" && typeof value.status === "string" && isRecord(value.location), "mutatorの報告の壊し方の形が想定と違います");
    const { start, end } = value.location;
    assert20(isRecord(start) && isRecord(end));
    assert20(typeof start.line === "number" && typeof start.column === "number" && typeof end.line === "number" && typeof end.column === "number");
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
  assert20(isCallable(value), `createBunCheckerの戻り値に${name}がありません`);
  return (...args) => value.apply(target, args);
}
async function typeErrors(root, mutatorEntry, candidates) {
  const tsconfig = join21(root, "tsconfig.json");
  if (candidates.length === 0 || !existsSync11(tsconfig)) {
    return new Map;
  }
  console.error(`型検査: ${candidates.length}件`);
  const typecheckEntry = realpathSync8(createRequire2(mutatorEntry).resolve("@mizchi/mutator-typecheck"));
  const module = await import(pathToFileURL4(join21(dirname10(typecheckEntry), "bun.js")).href);
  assert20(isRecord(module) && isCallable(module.createBunChecker), "@mizchi/mutator-typecheckのcreateBunCheckerを読み込めません。mutatorの版を確かめてください");
  const createBunChecker = module.createBunChecker;
  const checker = createBunChecker({ root, tsconfig }, "bun check");
  assertObject(checker);
  const close = method(checker, "close");
  try {
    const check = method(checker, "check");
    const changes = candidates.map(({ item, range }) => ({
      key: item.key,
      file: join21(root, item.path),
      range,
      replacement: item.replacement
    }));
    const value = check(changes);
    assert20(value instanceof Map && value.entries().every(([key, error]) => typeof key === "string" && typeof error === "string"), "createBunCheckerの検査の結果の形が想定と違います");
    return new Map(value);
  } finally {
    close();
  }
}
async function mutation(root, run, request) {
  const config = readConfig(root);
  const path = repoPath(root, request.module);
  assertRepoRelativePath(path);
  assert20(isFile(join21(root, path)), `対象のモジュールがrepoの中のファイルではありません: ${request.module}`);
  const before = previousDetections(root, path, request.compare);
  const bun = config.runner === "bun";
  const env = bun ? bunTestEnvironment(root, config) : undefined;
  const entry = resolveMutator(root);
  if (bun) {
    assert20(isFile(join21(root, mutationPreloadPath)), `${mutationPreloadPath}がありません。setup-reinのapply --updateで置いてください`);
  }
  const environment = env === undefined ? mutationEnvironment() : { ...env, [instrumentationPreloadVariable]: resolveInstrumentationPreload(entry) };
  const vitestArgs = bun ? undefined : vitestRunnerArgs(root, config);
  const classes = await classification(root, config, run);
  assert20(classes.quality.length > 0, "候補0件: qualityがありません");
  const tests = request.withAssurance ? [...classes.quality, ...classes.assurance] : classes.quality;
  const temporary = mkdtempSync4(join21(tmpdir5(), "rein-tmp-"));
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
    const runtime = bun ? "bun" : "node";
    const args = vitestArgs ? vitestArgs(tests, files.directory) : bunRunnerArgs(root, config, tests, files.directory);
    const argv = [
      runtime,
      ...bun ? ["--preload", join21(root, mutationPreloadPath)] : [],
      join21(dirname10(entry), "cli.js"),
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
    rmSync7(temporary, { recursive: true, force: true });
  }
  assert20(!bun || exit.code !== baselineFailureExitCode, "壊す前の実行で、テストが落ちました。落ちたテストは、標準エラーのmutatorの表示（tests fail without mutants）にあります。mutationを使わずに同じテストを実行すると、通常の実行でも落ちるかを確認できます。通常は通っても、計測で処理が遅くなり、時間切れになることがあります。mutationは、テストのファイルに書いたタイムアウトを伸ばしません。");
  const judged = readJudged(join21(files.report, "mutation.json"), path);
  const found = judged.find(({ item }) => item.key === request.key);
  assert20(request.key === undefined || found, `鍵に当たる壊し方が今の${path}から作られません: ${request.key}`);
  const report = await mutationReport(path, found, judged, before, bun ? (candidates) => typeErrors(root, entry, candidates) : undefined);
  return copyVerdict(report, found, path, { root, config, run, tests });
}
async function copyVerdict(report, found, path, target) {
  if (!("verdict" in report) || found === undefined || !report.childProcess || report.verdict !== "survived" && report.verdict !== "uncovered") {
    return report;
  }
  const { source, range } = found;
  const judgment = await judgeInCopy({
    ...target,
    path,
    source,
    mutated: source.slice(0, range.start) + found.item.replacement + source.slice(range.end)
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
  const file = join21(root, mutantsRecordFile);
  if (!existsSync11(file)) {
    return;
  }
  let records;
  try {
    records = readJson(file);
  } catch {
    assert20.fail(unreadableRecords("JSONとして読めません"));
  }
  assert20(isRecord(records), unreadableRecords("全体が鍵を名前に持つオブジェクトではありません"));
  let reason;
  for (const [name, entry] of Object.entries(records)) {
    assert20(isRecord(entry) && typeof entry.reason === "string", unreadableRecords(name));
    if (name === key) {
      reason = entry.reason;
    }
  }
  assert20(reason === undefined, `この鍵は${mutantsRecordFile}に記録されています${reason !== undefined && reason !== "" ? `（${reason}）` : ""}。記録にある鍵は、壊し方を実行せずに止めます。記録から外すと、結果を標準出力に書きます: ${key}`);
}
async function mutationReport(path, found, judged, before, checkTypes) {
  if (judged.length === 0) {
    assert20(!before, `比較先に壊し方がありません: ${path}`);
    console.error(`mutatorは${path}から壊し方を作りませんでした。mutatorが対象にしないファイルか、壊せるコードが無いファイルです`);
  }
  const candidates = (found ? [found] : judged).filter(({ outcome }) => outcome === "survived" || outcome === "uncovered");
  const errors = candidates.length ? await checkTypes?.(candidates) : undefined;
  if (found) {
    return singleVerdict(found, errors?.get(found.item.key));
  }
  const report = { survived: [], uncovered: [], timedOut: [], errors: [] };
  if (before) {
    report.comparison = compareDetections(before, judged);
  }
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
  assert20(outcome !== "ignored", `この鍵の壊し方は、mutatorが実行の対象から外しました: ${item.key}`);
  if (typeof outcome !== "string") {
    return { ...item, verdict: "error", ...outcome };
  }
  if (outcome === "uncompilable" || typeError !== undefined) {
    return { ...item, verdict: "error", reason: typeError ?? "型検査に通りません" };
  }
  return { ...item, verdict: outcome };
}
var verificationDir = process.env.REIN_VERIFY_DIR;
delete process.env.REIN_VERIFY_DIR;
function confirmVerification(root, operation) {
  if (verificationDir !== undefined && verificationDir !== "") {
    mkdirSync6(verificationPath(verificationDir, root, operation), { recursive: true });
  }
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
    assert21(!npmConsumedBaseAndPassedOnlyTheRef, `npmが--baseを自分の設定として読み、参照だけを渡しました（${args.join(" ")}）。check:affectedを呼ぶscriptを「npm run <script> -- --base <参照>」の形で直接呼んでください`);
    return;
  }
  const base = lastGiven.value;
  assert21(base !== undefined && base !== "", `--baseには参照を指定してください: ${args.join(" ")}`);
  return base;
}
function jsonRequested(args) {
  assert21(args.every((arg) => arg === "--" || arg === "--json"), `classificationの指定は--jsonだけです: ${args.join(" ")}`);
  return args.includes("--json");
}
function changedRequest(args) {
  const separator = args.indexOf("--");
  assert21(separator !== -1 && separator < args.length - 1, "changedは「changed [--ext <拡張子>] [--base <参照>] [--git-root] -- <コマンド>」の形で呼びます");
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
    assert21(!valueless, `--baseには参照を指定してください: ${options.join(" ")}`);
    assert21.fail(`changedの指定は--ext <拡張子>と--base <参照>と--git-rootだけです: ${options.join(" ")}`);
  }
  assert21(values.base !== "", `--baseには参照を指定してください: ${options.join(" ")}`);
  const extensions = values.ext?.flatMap((value) => value.split(",")).map((extension) => extension.startsWith(".") ? extension : `.${extension}`);
  assert21(extensions === undefined || extensions.every((extension) => /^\.[\w.-]+$/.test(extension)), `--extには拡張子をカンマ区切りで指定してください: ${values.ext?.join(" ")}`);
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
function comparisonRun(root, operation, option, full = false, { audit = false, explain = false } = {}) {
  const specified = runtimeBase(option);
  const options = operation === "affected" && option !== undefined ? ["--base", option] : [];
  if (audit) {
    options.push("--audit");
  }
  if (explain) {
    options.push("--explain");
  }
  const run = runnerFor(root, operation, options, specified, full);
  const config = readConfig(root);
  assert21(!explain || config.runner === "bun", "--explainはBun専用です");
  assert21(!audit || config.runner === "bun", "--auditはBun専用です");
  assert21(!audit || !full, "--auditとREIN_FULLは併用できません");
  return { run, config, base: comparisonBase(root, config, specified) };
}
async function runOnChanged(root, args) {
  const { extensions, command, base, gitRoot } = changedRequest(args);
  const { run, base: comparison } = comparisonRun(root, "changed", base);
  const { changedInRoot, prefix, gitRootPath } = await changesSince(root, comparison, true);
  const files = changedInRoot.filter((path) => (extensions === undefined || extensions.some((extension) => path.endsWith(extension))) && isFile(join22(root, path))).sort().map((path) => gitRoot ? `${prefix}${path}` : path).map(notReadAsOption);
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
var affectedOptions = new Set(["--", "--base", "--audit", "--explain"]);
async function runAffected(root, args) {
  const option = baseOverride(args);
  const full = runtimeFull();
  const flags = { audit: args.includes("--audit"), explain: args.includes("--explain") };
  const { run, config, base } = comparisonRun(root, "affected", option, full, flags);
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
    assert21(retry.length > 0, "変更なし: テストを実行しません");
  }
  assert21(quality.length > 0, "候補0件: qualityがありません");
  if (config.prepare.length > 0) {
    await run(config.prepare);
  }
  const assurance = changed.filter((path) => isAssurance(path, config));
  if (assurance.length > 0) {
    console.log(`assuranceのテストファイルは、このコマンドの実行対象に選びません。全体checkとCIで実行します: ${assurance.join(", ")}`);
  }
  const verified = openVerified(root, config.runner, changes);
  const ctx = {
    root,
    config,
    quality,
    changes,
    run,
    verified: verified.unchanged,
    fullRunRequested: full
  };
  const outcome = config.runner === "bun" ? await runBunTests(ctx, { retry, ...flags }) : await runVitestTests(ctx);
  assert21(outcome.kind !== "none", "変更なし: テストを実行しません");
  if (flags.audit) {
    return;
  }
  if (outcome.kind === "ran") {
    if (outcome.full) {
      verified.save();
      if (full) {
        confirmVerification(root, "affected");
      }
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
  const usage = `mutationは「mutation <モジュール> [--with-assurance]」か「mutation <モジュール> --key <鍵> [--with-assurance]」か「mutation <モジュール> --compare <変更前のmutation.json> [--with-assurance]」の形で呼びます: ${args.join(" ")}`;
  const given = args.filter((arg) => arg !== "--");
  const [module, ...options] = given;
  const rest = options.filter((option) => option !== "--with-assurance");
  const withAssurance = rest.length < options.length;
  assert21(module !== undefined && !module.startsWith("-") && options.length - rest.length <= 1, usage);
  const [flag, key, ...extra] = rest;
  if (flag === undefined) {
    return { module, key: undefined, withAssurance };
  }
  assert21((flag === "--key" || flag === "--compare") && key !== undefined && key !== "" && extra.length === 0, usage);
  if (flag === "--compare") {
    return { module, compare: key, withAssurance };
  }
  return { module, key, withAssurance };
}
function reportMutation(report) {
  console.log(JSON.stringify(report, null, 2));
  if ("verdict" in report) {
    assert21(report.unobserved === undefined, `既存のテストがこの壊し方を拾っているかを判定できませんでした（${report.unobserved}）: ${report.key}`);
    assert21(report.verdict !== "survived" && report.verdict !== "uncovered", `テストは、この壊し方を拾いません（${report.verdict}）: ${report.key}`);
    if (report.verdict === "error") {
      assert21.fail(`壊し方を判定できませんでした: ${report.reason}`);
    }
    return;
  }
  if (report.comparison) {
    const { lost, uncertain } = report.comparison;
    assert21(lost.length === 0, `以前検出した壊し方を${lost.length}件見逃しました。comparison.lostを確認してください`);
    assert21(uncertain.length === 0, `以前検出した壊し方のうち${uncertain.length}件は判定できません。comparison.uncertainを確認してください`);
  }
  assert21(report.errors.length === 0, `mutatorが判定を返さなかった壊し方が${report.errors.length}件あります。errorsのreasonを確かめてください`);
  if (report.survived.length + report.uncovered.length === 0) {
    console.error(`テストをすり抜けた壊し方は0件です（時間切れ${report.timedOut.length}件）`);
  }
}
function runnerFor(root, operation, options, specified, full = false) {
  const envAssignmentsForRetry = (full ? `${fullVariable}=1 ` : "") + (specified?.from === "environment" ? `${baseVariable}=${shellQuote(specified.ref)} ` : "");
  return commandRunner(envAssignmentsForRetry + retryCommand(root, operation, options));
}
var operations = {
  async classification(root, args) {
    const json = jsonRequested(args);
    const run = runnerFor(root, "classification", json ? ["--json"] : []);
    const classes = await classification(root, readConfig(root), run);
    confirmVerification(root, "classification");
    console.log(json ? JSON.stringify(classes, null, 2) : `分類: all ${classes.all.length}件、quality ${classes.quality.length}件、assurance ${classes.assurance.length}件（パスの一覧: ${retryCommand(root, "classification", ["--json"])}）`);
  },
  async affected(root, args) {
    if (args.includes("-h") || args.includes("--help")) {
      console.log(`使い方: ${"__REIN_TARGET_PACKAGE_MANAGER__"} run check:affected${argumentSeparator["__REIN_TARGET_PACKAGE_MANAGER__"]} [オプション]

  -h, --help       この一覧を表示します
  --base <参照>    比較元を指定します（--base=<参照>も可）
  --audit          選択外のテストも実行し、選択漏れを調べます（Bun専用）
  --explain        テストを選んだ理由と所要時間を表示します（Bun専用）`);
      return;
    }
    for (const [index, arg] of args.entries()) {
      if (arg.startsWith("-") && arg.length > 1 && !affectedOptions.has(arg) && !arg.startsWith("--base=")) {
        assert21.fail(args[index - 1] === "--base" ? `--baseに指定した参照をGitのcommitとして読めません: ${arg}` : `check:affectedの未対応のオプション: ${arg}`);
      }
    }
    await runAffected(root, args);
  },
  changed: runOnChanged,
  async mutation(root, args) {
    const request = mutationRequest(args);
    const run = runnerFor(root, "mutation", []);
    reportMutation(await mutation(root, run, request));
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
  } else if (operation === "vitest-graph") {
    assert21(args[0] !== undefined && args[0] !== "");
    await queryVitestGraph(args[0]);
  } else {
    for (const output of [process.stdout, process.stderr]) {
      output.on("error", () => {});
    }
    assert21(isOperation(operation), "操作はclassification・affected・changed・mutation・improveのいずれかです");
    await operations[operation](process.cwd(), args);
  }
} catch (error) {
  if (!(error instanceof FailureAlreadyReported)) {
    console.error(`rein未完了: ${errorMessage(error)}`);
  }
  process.exitCode = process.argv[2] === "execute-child" ? reportedFailureExitCode : 1;
}
