export const reinVersion = '0.9.0';
import assert12 from "assert/strict";
import { spawnSync as spawnSync5 } from "child_process";
import { existsSync as existsSync6, mkdtempSync, rmSync as rmSync2, readFileSync as readFileSync3, realpathSync as realpathSync5 } from "fs";
import { tmpdir as tmpdir3 } from "os";
import { isAbsolute as isAbsolute5, join as join13 } from "path";
import { join as join2 } from "path";
import assert from "assert/strict";
import { createHash } from "crypto";
import { existsSync, readFileSync } from "fs";
import { dirname, isAbsolute, join } from "path";
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function assertObject(value) {
  assert(isRecord(value), "\u30AA\u30D6\u30B8\u30A7\u30AF\u30C8\u304C\u5FC5\u8981\u3067\u3059");
}
function nonblank(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function isStringArray(value) {
  return Array.isArray(value) && value.every(nonblank);
}
function assertStringArray(value, source) {
  assert(isStringArray(value), `${source}\u306F\u7A7A\u3067\u306A\u3044\u6587\u5B57\u5217\u306E\u914D\u5217\u3067\u6307\u5B9A\u3057\u3066\u304F\u3060\u3055\u3044`);
}
function assertRepoRelativePath(path) {
  assert(!isAbsolute(path) && !path.split("/").includes("..") && !path.startsWith("./") && !path.includes("\\"), `repo\u76F8\u5BFE\u30D1\u30B9\u304C\u5FC5\u8981\u3067\u3059: ${path}`);
}
function nearestFile(root, name, top) {
  for (let directory = root;; directory = dirname(directory)) {
    const path = join(directory, name);
    if (existsSync(path))
      return path;
    if (directory === top || directory === dirname(directory))
      return;
  }
}
function existingText(path) {
  return existsSync(path) ? readFileSync(path, "utf8") : void 0;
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
    assert(typeof item === "string", `${key}\u306F\u6587\u5B57\u5217\u3067\u6307\u5B9A\u3057\u3066\u304F\u3060\u3055\u3044`);
    return [key, item];
  }));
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
  if (!actual || !required)
    return !1;
  for (const [index, part] of required.entries()) {
    const found = actual[index] ?? 0;
    if (found !== part)
      return found > part;
  }
  return !0;
}
function bunfigHasSettingsOutsideInstall(root) {
  let lastHeaderIsInstall;
  for (const raw of existingText(join2(root, "bunfig.toml"))?.split(/\r?\n/) ?? []) {
    const line = raw.trim(), header = /^\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/.exec(line);
    if (header)
      lastHeaderIsInstall = /^install(?:\.|$)/.test(header[1] ?? "");
    else if (line !== "" && !line.startsWith("#")) {
      const isDottedInstallKey = line.startsWith("install.");
      if (!(lastHeaderIsInstall ?? isDottedInstallKey))
        return !0;
    }
  }
  return !1;
}
import { spawnSync } from "child_process";
var bufferLimit = 67108864, gitError = (args, stderr) => Error(`git ${args.join(" ")} failed: ${stderr}`);
function gitSync(cwd, args, env) {
  return spawnSync("git", args, { cwd, encoding: "utf8", env, maxBuffer: bufferLimit });
}
function gitText(cwd, args) {
  const result = gitSync(cwd, args);
  if (result.error !== void 0)
    throw gitError(args, result.error.message);
  if (result.status !== 0)
    throw gitError(args, result.stderr);
  return result.stdout;
}
function gitOutput(root, args, env) {
  const result = gitSync(root, args, env);
  return result.status === 0 && result.error === void 0 ? result.stdout.replace(/\n$/, "") : void 0;
}
function defaultBase(root) {
  const remoteHead = gitOutput(root, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  if (remoteHead !== void 0 && remoteHead !== "") {
    const base = remoteHead.replace(/^refs\/remotes\//, ""), commit = gitOutput(root, ["rev-parse", "--verify", "--quiet", remoteHead]);
    return commit !== void 0 && commit !== "" ? { base, commit } : { base: null, reason: `origin/HEAD\u306E\u6307\u3059\u5148\u306E${base}\u304C\u3042\u308A\u307E\u305B\u3093` };
  }
  const names = ["main", "master"], groups = [
    ["refs/remotes/origin/", "origin/"],
    ["refs/heads/", ""]
  ], refs = gitText(root, [
    "for-each-ref",
    "--format=%(refname) %(objectname)",
    ...groups.flatMap(([prefix]) => names.map((name) => prefix + name))
  ]).split(`
`);
  for (const [prefix, label] of groups) {
    const found = names.flatMap((name) => {
      const ref = prefix + name + " ", commit = refs.find((line) => line.startsWith(ref))?.slice(ref.length);
      return commit === void 0 ? [] : [{ base: label + name, commit }];
    });
    if (found.length === 1 && found[0])
      return found[0];
    if (found.length > 1)
      return { base: null, reason: `${label}main\u3068${label}master\u306E\u4E21\u65B9\u304C\u3042\u308A\u307E\u3059` };
  }
  return { base: null, reason: "origin/HEAD\u304C\u306A\u304F\u3001main\u3082master\u3082\u3042\u308A\u307E\u305B\u3093" };
}
import { existsSync as existsSync2 } from "fs";
import { dirname as dirname3, join as join4, relative, sep } from "path";
import { mkdirSync, writeFileSync } from "fs";
import { dirname as dirname2, join as join3 } from "path";
var packageManagers = ["bun", "npm", "pnpm"], installedDirectory = "scripts/rein", runtimePath = `${installedDirectory}/runtime.mjs`;
function verificationPath(directory, root, operation) {
  return join3(directory, sha256(root), operation);
}
var recorderPath = `${installedDirectory}/record-modules.ts`, mutationPreloadPath = `${installedDirectory}/mutation-preload.ts`, packageManagerToken = "__REIN_TARGET_PACKAGE_MANAGER__";
function generatedVersion(body) {
  const [first = "", second = ""] = body.split(`
`, 2);
  return /^export const reinVersion = '(\d+\.\d+\.\d+)';\s*$/.exec(first)?.[1] ?? /^\/\/ \u30D0\u30FC\u30B8\u30E7\u30F3: (\d+\.\d+\.\d+)\s*$/.exec(second)?.[1];
}
function installedFiles(readSkillFile, packageManager, runner, mutation) {
  const bun = runner === "bun", runtime = readSkillFile("scripts/runtime.mjs").replaceAll(packageManagerToken, packageManager), files = new Map([[runtimePath, runtime]]);
  for (const [target, source, enabled] of [
    [recorderPath, "scripts/record-modules.ts", bun],
    [mutationPreloadPath, "scripts/mutation-preload.ts", bun && mutation]
  ])
    if (enabled)
      files.set(target, readSkillFile(source));
  return files;
}
function* changedPlacements(root, files) {
  for (const [path, body] of files) {
    const target = join3(root, path), previous = existingText(target);
    if (previous !== body)
      yield { path, target, body, previous };
  }
}
function writePlaced(target, body) {
  mkdirSync(dirname2(target), { recursive: !0 });
  writeFileSync(target, body);
}
var names = {
  bun: "bun.lock",
  npm: "package-lock.json",
  yarn: "yarn.lock",
  pnpm: "pnpm-lock.yaml"
}, lockfileNames = packageManagers.map((manager) => names[manager]);
function nearestLockfiles(root, top, ancestor) {
  for (let directory = root;; directory = dirname3(directory)) {
    const files = Object.entries(names).flatMap(([manager, name]) => {
      const absolute = join4(directory, name), path = relative(root, absolute).replaceAll(sep, "/");
      return (directory !== root && ancestor ? ancestor(manager, path) : existsSync2(absolute)) ? [{ manager, path }] : [];
    });
    if (files.length || directory === top || !directory.startsWith(top + sep))
      return { directory, files };
  }
}
var baseVariable = "REIN_BASE", fullVariable = "REIN_FULL", runtimeSources = {
  option: { diagnosticSubject: "--base\u306B\u6307\u5B9A\u3057\u305F\u53C2\u7167", runtimeDisplayLabel: "\u5B9F\u884C\u6642\u306E\u6307\u5B9A" },
  environment: {
    diagnosticSubject: `${baseVariable}\u306B\u6307\u5B9A\u3057\u305F\u53C2\u7167`,
    runtimeDisplayLabel: `${baseVariable}\u306E\u6307\u5B9A`
  }
};
import assert2 from "assert/strict";
import { normalize } from "path";
import { createInterface } from "readline";
import { Readable } from "stream";
var hooks_default = {
  hooks: {
    PreToolUse: [
      {
        matcher: "Bash",
        hooks: [
          {
            type: "command",
            command: 'if command -v bun >/dev/null 2>&1; then bun --no-env-file "${CLAUDE_PLUGIN_ROOT}/hooks/commit-hook.mjs"; else echo "rein: Bun 1.4.5 \u4EE5\u4E0A\u304C PATH \u306B\u306A\u3044\u305F\u3081 commit hook \u3092\u5B9F\u884C\u3067\u304D\u307E\u305B\u3093" >&2; fi',
            timeout: 600,
            onFailure: "block"
          }
        ]
      }
    ],
    PostToolUse: [
      {
        matcher: "Bash",
        hooks: [
          {
            type: "command",
            command: 'if command -v bun >/dev/null 2>&1; then bun --no-env-file "${CLAUDE_PLUGIN_ROOT}/hooks/commit-hook.mjs"; else echo "rein: Bun 1.4.5 \u4EE5\u4E0A\u304C PATH \u306B\u306A\u3044\u305F\u3081 commit hook \u3092\u5B9F\u884C\u3067\u304D\u307E\u305B\u3093" >&2; fi',
            timeout: 600,
            onFailure: "block"
          }
        ]
      }
    ],
    PostToolUseFailure: [
      {
        matcher: "Bash",
        hooks: [
          {
            type: "command",
            command: 'if command -v bun >/dev/null 2>&1; then bun --no-env-file "${CLAUDE_PLUGIN_ROOT}/hooks/commit-hook.mjs"; else echo "rein: Bun 1.4.5 \u4EE5\u4E0A\u304C PATH \u306B\u306A\u3044\u305F\u3081 commit hook \u3092\u5B9F\u884C\u3067\u304D\u307E\u305B\u3093" >&2; fi',
            timeout: 600,
            onFailure: "block"
          }
        ]
      }
    ]
  }
}, pluginId = "rein@rein", unavailable = "\u53D6\u5F97\u4E0D\u80FD\u3002Codex CLI\u306E\u30D0\u30FC\u30B8\u30E7\u30F3\u3001app-server\u306E\u5FDC\u7B54\u3001rein\u306E\u30DE\u30FC\u30B1\u30C3\u30C8\u30D7\u30EC\u30A4\u30B9\u767B\u9332\u3092\u78BA\u8A8D\u3057\u3066\u518D\u5B9F\u884C\u3057\u3066\u304F\u3060\u3055\u3044";
function records(value) {
  assert2(Array.isArray(value) && value.every(isRecord));
  return value;
}
function definitionPath(value) {
  return nonblank(value) && value.startsWith("/") ? normalize(value) : void 0;
}
function cacheOwner(path) {
  const cache = /\/plugins\/cache\/([^/]+)\/([^/]+)\/[^/]+\/hooks\/hooks\.json$/.exec(path);
  return cache ? cache[2] + "@" + cache[1] : void 0;
}
function projectHooks(entry) {
  const hooks = records(entry.hooks), paths = new Set;
  for (const hook of hooks) {
    const path = definitionPath(hook.sourcePath);
    if (hook.pluginId === pluginId && path !== void 0)
      paths.add(path);
  }
  const belongs = (path) => paths.has(path) || cacheOwner(path) === pluginId, candidates = hooks.filter((hook) => {
    if (nonblank(hook.pluginId))
      return hook.pluginId === pluginId;
    const path = definitionPath(hook.sourcePath);
    return path === void 0 ? hook.source === "plugin" : belongs(path);
  }), errors = new Set(records(entry.errors).map((error) => definitionPath(error.path))), reinError = errors.values().some((path) => path !== void 0 && belongs(path)), failed = reinError || errors.values().some((path) => path === void 0 || cacheOwner(path) === void 0 && paths.size === 0);
  return { candidates, errors, failed, reinError };
}
function matchesCommand(command, path, event) {
  const root = path.slice(0, -17), script = root + "/hooks/commit-hook.mjs", template = hooks_default.hooks[event][0]?.hooks[0]?.command;
  return command === template?.replaceAll("${CLAUDE_PLUGIN_ROOT}", () => root) || ["bun", "bun --no-env-file"].some((runtime) => command === runtime + ' "' + script + '"' || /^[\p{L}\p{M}\p{N}._@%+,=:/-]+$/u.test(script) && command === runtime + " " + script);
}
function identify(hook, event, errors) {
  const fields = [
    [hook.eventName, event === "PreToolUse" ? "preToolUse" : "postToolUse"],
    [hook.matcher, hooks_default.hooks[event][0]?.matcher],
    [hook.handlerType, "command"]
  ];
  if (fields.some(([actual, expected]) => nonblank(actual) && actual !== expected))
    return;
  const path = definitionPath(hook.sourcePath);
  if (path === void 0 || !path.endsWith("/hooks/hooks.json") || /["$`\\\r\n]/.test(path) || !nonblank(hook.command))
    return "unknown";
  const owner = cacheOwner(path);
  if (hook.source !== "plugin" || hook.pluginId !== pluginId || owner !== void 0 && owner !== pluginId || errors.has(void 0) || errors.has(path))
    return "unknown";
  if (!matchesCommand(hook.command, path, event))
    return;
  return fields.some(([actual]) => !nonblank(actual)) ? "unknown" : hook;
}
function missingReason(result, project) {
  const plugins = records(result.marketplaces).flatMap((market) => records(market.plugins)).filter((plugin) => plugin.id === pluginId), [plugin] = plugins;
  if (plugins.length !== 1 || !plugin)
    return unavailable;
  if (project.candidates.length > 0 && (plugin.installed !== !0 || plugin.enabled !== !0))
    return unavailable;
  if (plugin.installed === !1 && plugin.enabled === !1) {
    if (project.reinError)
      return unavailable;
    return "rein@rein\u306F\u672A\u5C0E\u5165\u3067\u3059\u3002codex plugin add rein@rein\u3067\u5C0E\u5165\u3057\u3066\u304F\u3060\u3055\u3044";
  }
  if (plugin.installed !== !0)
    return unavailable;
  if (plugin.enabled === !1)
    return "rein@rein\u304C\u7121\u52B9\u3067\u3059\u3002Codex\u3067\u30D7\u30E9\u30B0\u30A4\u30F3\u3092\u6709\u52B9\u306B\u3057\u3066\u304F\u3060\u3055\u3044";
  if (project.failed)
    return unavailable;
  return plugin.enabled === !0 ? "hook\u672A\u691C\u51FA\u3002Codex\u306Efeatures.hooks\u8A2D\u5B9A\u3068\u8B66\u544A\u3001rein@rein\u306E\u30D0\u30FC\u30B8\u30E7\u30F3\u3068hooks/hooks.json\u3092\u78BA\u8A8D\u3057\u3066\u304F\u3060\u3055\u3044" : unavailable;
}
function hookStatus(matches, when, missing) {
  const [hook] = matches;
  if (hook === void 0 || hook === "unknown" || matches.length !== 1)
    return {
      enabled: null,
      trustStatus: null,
      ready: !1,
      message: matches.length === 0 ? missing : unavailable
    };
  const enabled = typeof hook.enabled === "boolean" ? hook.enabled : null, trustStatus = typeof hook.trustStatus === "string" ? hook.trustStatus : null, ready = enabled === !0 && trustStatus === "trusted";
  return {
    enabled,
    trustStatus,
    ready,
    message: ready ? "\u6709\u52B9\u30FB\u627F\u8A8D\u6E08\u307F" : guidance(enabled, trustStatus, when)
  };
}
function guidance(enabled, trustStatus, when) {
  const actions = [];
  if (enabled === !1)
    actions.push("\u7121\u52B9\u3067\u3059\u3002hook\u3092\u6709\u52B9\u306B\u3057\u3066\u304F\u3060\u3055\u3044");
  const needsApproval = trustStatus === "modified" || trustStatus === "untrusted";
  if (needsApproval) {
    const reason = trustStatus === "modified" ? "\u5909\u66F4\u5F8C\u306E\u518D\u627F\u8A8D\u5F85\u3061" : "\u672A\u627F\u8A8D";
    actions.push(`${reason}\u3067\u3059\u3002CLI\u306E /hooks \u307E\u305F\u306F\u30C7\u30B9\u30AF\u30C8\u30C3\u30D7\u306E\u300CReview hooks\u300D\u3067\u5185\u5BB9\u3092\u78BA\u8A8D\u3057\u627F\u8A8D\u3057\u3066\u304F\u3060\u3055\u3044`);
  }
  if (enabled === null || !needsApproval && trustStatus !== "trusted")
    actions.push(unavailable);
  return (enabled === !1 || needsApproval ? `commit${when}\u306E\u691C\u67FB\u306F\u52D5\u304D\u307E\u305B\u3093\u3002` : "") + actions.join("\u3002");
}
async function query(repo) {
  const server = Bun.spawn(["codex", "app-server"], {
    cwd: repo,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 1e4,
    killSignal: "SIGKILL"
  }), lines = createInterface({ input: Readable.from(server.stdout) }), responses = lines[Symbol.asyncIterator]();
  async function request(id, method, params) {
    await server.stdin.write(JSON.stringify({ id, method, params }) + `
`);
    await server.stdin.flush();
    for (;; ) {
      const line = await responses.next();
      assert2(line.done !== !0);
      const response = JSON.parse(line.value);
      assertObject(response);
      if (response.id === id) {
        assertObject(response.result);
        return response.result;
      }
    }
  }
  try {
    await request(1, "initialize", {
      clientInfo: { name: "rein", version: "1" },
      capabilities: { experimentalApi: !0 }
    });
    await server.stdin.write(`{"method":"initialized"}
`);
    const cwds = [repo], result = await request(2, "hooks/list", { cwds });
    return await assessHooks(repo, result.data, () => request(3, "plugin/list", { cwds, marketplaceKinds: ["local"] }));
  } finally {
    lines.close();
    await server.stdin.end();
    await server.exited;
  }
}
function report(pre, post, missing) {
  const PreToolUse = hookStatus(pre, "\u524D", missing), PostToolUse = hookStatus(post, "\u5F8C", missing);
  return { ready: PreToolUse.ready && PostToolUse.ready, PreToolUse, PostToolUse };
}
async function assessHooks(repo, data, plugins) {
  const entries = records(data).filter((item) => item.cwd === repo), [entry] = entries;
  if (entries.length !== 1 || !entry)
    return report([], [], unavailable);
  const project = projectHooks(entry), { candidates, errors } = project, matches = (event) => candidates.map((hook) => identify(hook, event, errors)).filter((hook) => hook !== void 0), pre = matches("PreToolUse"), post = matches("PostToolUse");
  let missing = unavailable;
  if (pre.length === 0 || post.length === 0)
    try {
      missing = missingReason(await plugins(), project);
    } catch {
      missing = unavailable;
    }
  return report(pre, post, missing);
}
function codexHooks(repo) {
  return query(repo).catch(() => report([], [], unavailable));
}
import assert5 from "assert/strict";
import { lstatSync, readdirSync, statSync as statSync2 } from "fs";
import { join as join7 } from "path";
import assert3 from "assert/strict";
import { existsSync as existsSync3, realpathSync } from "fs";
import { isAbsolute as isAbsolute2, join as join5, relative as relative2, resolve, sep as sep2 } from "path";
function legacyConfigDiagnostic(root) {
  if (existsSync3(join5(root, ".rein.json")) || !existsSync3(join5(root, ".feedback-loop.json")))
    return;
  return ".feedback-loop.json\u306F\u65E7\u540Dfeedback-loop\u306E\u8A2D\u5B9A\u3067\u3001rein\u306F\u8AAD\u307F\u307E\u305B\u3093\u3002https://github.com/thkt/rein/blob/main/CHANGELOG.md#060 \u306E\u300C\u66F4\u65B0\u306E\u3068\u304D\u306B\u78BA\u8A8D\u3059\u308B\u70B9\u300D\u306B\u5F93\u3063\u3066\u79FB\u3057\u3066\u304F\u3060\u3055\u3044";
}
var configExample = `Bun\u3067 **/*.test.ts \u3092\u5B9F\u884C\u3057\u3001mutation\u3092\u4F7F\u308F\u306A\u3044\u5834\u5408\u306E\u8A2D\u5B9A\u4F8B\u3067\u3059\u3002runner\uFF08bun \u307E\u305F\u306F vitest\uFF09\u3068testGlobs\u306F\u901A\u5E38\u306E\u30C6\u30B9\u30C8\u306B\u5408\u308F\u305B\u3066\u304F\u3060\u3055\u3044\u3002
{"runner":"bun","testGlobs":["**/*.test.ts"],"mutation":false}`;
function readConfig(root) {
  const legacy = legacyConfigDiagnostic(root);
  if (legacy !== void 0)
    assert3.fail(legacy);
  const path = join5(root, ".rein.json");
  assert3(existsSync3(path), `${path}\u304C\u3042\u308A\u307E\u305B\u3093\u3002\u6B21\u306E\u4F8B\u3092\u53C2\u8003\u306B\u4F5C\u6210\u3057\u3066\u304F\u3060\u3055\u3044\u3002
${configExample}`);
  const value = readObject(path), {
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
    allowSkipped = !0,
    mutation = !0,
    commitHook = !0,
    assurance = [],
    dependencies: dependenciesValue = [],
    ...unknown
  } = value, unknownKeys = Object.keys(unknown);
  assert3(unknownKeys.length === 0, `.rein.json\u306E\u672A\u77E5\u306E\u30AD\u30FC\u3067\u3059: ${unknownKeys.join(", ")}`);
  assert3(runner === "bun" || runner === "vitest", "runner\u306Fbun\u307E\u305F\u306Fvitest\u3067\u3059");
  assert3(base === void 0 || nonblank(base), "\u6BD4\u8F03\u5143base\u304C\u5FC5\u8981\u3067\u3059");
  if (collect !== void 0) {
    assertStringArray(collect, "collect");
    assert3(collect.length > 0, "\u53CE\u96C6\u30B3\u30DE\u30F3\u30C9\u306F\u7A7A\u306B\u3067\u304D\u307E\u305B\u3093");
  }
  assertStringArray(testGlobs, "testGlobs");
  assertStringArray(prepare, "prepare");
  assertStringArray(testArgs, "testArgs");
  assertStringArray(globalChanges, "globalChanges");
  assertStringArray(ignoredChanges, "ignoredChanges");
  assert3(testGlobs.length > 0, "\u30C6\u30B9\u30C8glob\u306F\u5FC5\u9808\u3067\u3059");
  assert3(typeof allowSkipped === "boolean", "allowSkipped\u306Fboolean\u3067\u3059");
  assert3(typeof mutation === "boolean", "mutation\u306Fboolean\u3067\u3059");
  assert3(typeof commitHook === "boolean", "commitHook\u306Fboolean\u3067\u3059");
  assertStringArray(bunArgs, "bunArgs");
  assert3(runner === "bun" || bunArgs.length === 0, "Vitest\u306B\u306FbunArgs\u3092\u6307\u5B9A\u3067\u304D\u307E\u305B\u3093");
  assert3(typeof bunWorkers === "number" && Number.isSafeInteger(bunWorkers) && bunWorkers > 0, "bunWorkers\u306F\u6B63\u306E\u5B89\u5168\u306A\u6574\u6570\u3067\u6307\u5B9A\u3057\u3066\u304F\u3060\u3055\u3044");
  assert3(runner === "bun" || value.bunWorkers === void 0, "Vitest\u306B\u306FbunWorkers\u3092\u6307\u5B9A\u3067\u304D\u307E\u305B\u3093");
  const isolationFlag = /^--(?:no-)?(?:isolate|parallel)(?:=|$)/;
  assert3(runner !== "bun" || ![...bunArgs, ...testArgs].some((arg) => isolationFlag.test(arg)), "\u30C6\u30B9\u30C8\u30D5\u30A1\u30A4\u30EB\u3054\u3068\u306E\u5206\u96E2\u306F\u56FA\u5B9A\u3067\u3059\u3002\u4E26\u5217\u6570\u306FbunWorkers\u3067\u6307\u5B9A\u3057\u3066\u304F\u3060\u3055\u3044");
  const timeoutFlag = /^--timeout(?:=|$)/;
  assert3(runner !== "bun" || ![...bunArgs, ...testArgs].some((arg) => timeoutFlag.test(arg)), "Bun\u306E\u30C6\u30B9\u30C8\u306E\u30BF\u30A4\u30E0\u30A2\u30A6\u30C8\u306F\u3001bunArgs\u3068testArgs\u306B\u306F\u7F6E\u3051\u307E\u305B\u3093\u3002\u76F4\u63A5\u306Ebun test\u306B\u5C4A\u304B\u306A\u3044\u305F\u3081\u3067\u3059\u3002\u30C6\u30B9\u30C8\u306E\u30D5\u30A1\u30A4\u30EB\u306E\u672C\u4F53\u3067setDefaultTimeout\u3092\u547C\u3076\u304B\u3001\u30C6\u30B9\u30C8\u3054\u3068\u306B\u30BF\u30A4\u30E0\u30A2\u30A6\u30C8\u3092\u6307\u5B9A\u3057\u3066\u304F\u3060\u3055\u3044");
  assertStringArray(assurance, "assurance");
  assurance.forEach(assertRepoRelativePath);
  assert3(Array.isArray(dependenciesValue), "dependencies\u914D\u5217\u304C\u5FC5\u8981\u3067\u3059");
  const dependencies = dependenciesValue.map((entry) => {
    assertObject(entry);
    const { inputs, tests } = entry;
    assertStringArray(inputs, "dependencies\u306Einputs");
    assertStringArray(tests, "dependencies\u306Etests");
    assert3(inputs.length > 0 && tests.length > 0, "\u4F9D\u5B58\u5BFE\u5FDC\u306F\u7A7A\u306B\u3067\u304D\u307E\u305B\u3093");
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
function relativeInside(root, absolute) {
  const local = relative2(root, absolute);
  return local === ".." || local.startsWith(`..${sep2}`) || isAbsolute2(local) ? void 0 : local.replaceAll(sep2, "/");
}
function repoPath(root, path) {
  const absolute = resolve(root, path), canonical = existsSync3(absolute) ? realpathSync(absolute) : absolute;
  return relativeInside(root, canonical) ?? absolute;
}
import assert4 from "assert/strict";
import { dirname as dirname4, join as join6 } from "path";
import { mkdtemp, readFile, rm } from "fs/promises";
import { tmpdir } from "os";
import { createRequire } from "module";
var fullRunGlobs = [
  "package.json",
  ...lockfileNames,
  "tsconfig.json",
  ".rein.json",
  `${installedDirectory}/**`
];
function vitestPackage(root) {
  const require2 = createRequire(join6(root, "package.json")), packagePath = require2.resolve("vitest/package.json"), installed = readObject(packagePath);
  assertObject(installed.bin);
  assert4(typeof installed.bin.vitest === "string", "Vitest\u306E\u516C\u958BCLI\u304C\u3042\u308A\u307E\u305B\u3093");
  const cli = join6(dirname4(packagePath), installed.bin.vitest);
  assert4(typeof installed.version === "string", "Vitest\u306E\u30D0\u30FC\u30B8\u30E7\u30F3\u304C\u3042\u308A\u307E\u305B\u3093");
  return { require: require2, cli, version: installed.version };
}
async function listVitestTests(root, config, run) {
  const { cli } = vitestPackage(root), dir = await mkdtemp(join6(tmpdir(), "rein-vitest-list-"));
  try {
    const listed = join6(dir, "tests.json");
    await run(["node", cli, "list", "--filesOnly", `--json=${listed}`, ...config.testArgs], {
      cwd: root,
      stdout: "capture"
    });
    const files = JSON.parse(await readFile(listed, "utf8"));
    assert4(Array.isArray(files), "vitest list\u306E\u7D50\u679C\u304C\u30C6\u30B9\u30C8\u30D5\u30A1\u30A4\u30EB\u306E\u914D\u5217\u3067\u306F\u3042\u308A\u307E\u305B\u3093");
    return [
      ...new Set(files.map((item) => {
        assertObject(item);
        assert4(typeof item.file === "string", "vitest list\u306E\u7D50\u679C\u306B\u30D5\u30A1\u30A4\u30EB\u306E\u30D1\u30B9\u304C\u3042\u308A\u307E\u305B\u3093");
        return repoPath(root, item.file);
      }))
    ];
  } finally {
    await rm(dir, { recursive: !0, force: !0 });
  }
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
      if (!accept(entry, path))
        continue;
      if (mode !== "leaves" || !entry.isDirectory())
        paths.push(path);
      if (mode !== "list" && entry.isDirectory())
        visit(path + "/");
    }
  }
  visit(prefix);
  return paths;
}
function filesUnder(root, prefix, mode) {
  return scanPaths(prefix, (dir) => readdirSync(join7(root, dir), { withFileTypes: !0 }), (entry) => !excluded(entry.name, mode !== "collect" && entry.isDirectory()) && (entry.isDirectory() || (mode === "mutation" ? bunTestPattern.test(entry.name) : entry.isFile())));
}
function mismatchDiagnostic(root, config, collected, scannedMatchingTestGlobs) {
  const inCollected = new Set(collected), inScanned = new Set(scannedMatchingTestGlobs), missing = [], unmatched = [], unlisted = [];
  for (const path of collected.filter((candidate) => !inScanned.has(candidate)))
    if (!tryRead(() => lstatSync(join7(root, path), { throwIfNoEntry: !1 })))
      missing.push(path);
    else if (matchesAny(path, config.testGlobs))
      unlisted.push(path);
    else
      unmatched.push(path);
  const lines = ["\u901A\u5E38\u53CE\u96C6\u3068testGlobs\u306E\u96C6\u5408\u304C\u4E00\u81F4\u3057\u307E\u305B\u3093"];
  function describe(label, paths) {
    if (paths.length > 0)
      lines.push(`${label}: ${JSON.stringify(paths.sort())}`);
  }
  describe("\u53CE\u96C6\u306B\u3042\u3063\u3066\u5B9F\u5728\u3057\u306A\u3044", missing);
  describe("\u53CE\u96C6\u306B\u3042\u3063\u3066testGlobs\u306B\u5F53\u305F\u3089\u306A\u3044", unmatched);
  if (unmatched.length > 0) {
    let exclusion = "\u30C6\u30B9\u30C8\u3067\u306A\u3051\u308C\u3070\u3001\u53CE\u96C6\u7528\u30B3\u30DE\u30F3\u30C9\u306E\u51FA\u529B\u304B\u3089\u5916\u3057\u3066\u304F\u3060\u3055\u3044";
    if (config.collect === void 0)
      exclusion = config.runner === "vitest" ? "\u30C6\u30B9\u30C8\u3067\u306A\u3051\u308C\u3070\u3001Vitest\u306E\u8A2D\u5B9A\u306Eexclude\u3078\u8DB3\u3057\u3066\u304F\u3060\u3055\u3044" : "\u30C6\u30B9\u30C8\u3067\u306A\u3051\u308C\u3070\u3001\u62E1\u5F35\u5B50\u306E\u524D\u304C.test\u30FB_test\u30FB.spec\u30FB_spec\u306B\u306A\u3089\u306A\u3044\u540D\u524D\u3078\u5909\u3048\u3066\u304F\u3060\u3055\u3044";
    lines.push(`\u76F4\u3057\u65B9: \u4E0A\u306E\u30D1\u30B9\u304C\u30C6\u30B9\u30C8\u306A\u3089\u3001.rein.json\u306EtestGlobs\u3078\u3001\u305D\u306E\u30D1\u30B9\u306B\u5F53\u305F\u308Bglob\u3092\u8DB3\u3057\u3066\u304F\u3060\u3055\u3044\u3002glob\u306B\u5F53\u305F\u308B\u30C6\u30B9\u30C8\u306F\u3001\u540C\u3058\u30D5\u30A1\u30A4\u30EB\u306Eassurance\u3078\u767B\u9332\u3057\u306A\u3051\u308C\u3070quality\u306B\u306A\u308A\u307E\u3059\u3002${exclusion}`);
  }
  describe("\u53CE\u96C6\u306B\u3042\u3063\u3066testGlobs\u306B\u5F53\u305F\u308B\u304C\u3001\u63A2\u7D22\u3067\u898B\u3064\u304B\u3089\u306A\u3044\uFF08\u30B7\u30F3\u30DC\u30EA\u30C3\u30AF\u30EA\u30F3\u30AF\u3001\u30C7\u30A3\u30EC\u30AF\u30C8\u30EA\u3001node_modules\u30FB.git\u306E\u4E0B\u3001\u8868\u8A18\u306E\u9055\u3044\u306A\u3069\uFF09", unlisted);
  describe("testGlobs\u306B\u5F53\u305F\u3063\u3066\u53CE\u96C6\u306B\u306A\u3044", scannedMatchingTestGlobs.filter((path) => !inCollected.has(path)));
  return lines.join(`
`);
}
var shownOutputChars = 200;
function outputEnds(stdout) {
  const head = `\u6A19\u6E96\u51FA\u529B\u306E\u5148\u982D: ${JSON.stringify(stdout.slice(0, shownOutputChars))}`;
  return stdout.length > shownOutputChars ? `${head}\u3002\u6A19\u6E96\u51FA\u529B\u306E\u672B\u5C3E: ${JSON.stringify(stdout.slice(-shownOutputChars))}` : head;
}
async function collectedTests(root, command, run) {
  const { stdout } = await run(command, { cwd: root, stdout: "capture" });
  let collected;
  try {
    collected = JSON.parse(stdout);
  } catch (error) {
    const oneLineReason = errorMessage(error).replaceAll(/\p{Cc}+/gu, " ").slice(0, shownOutputChars);
    assert5.fail(`\u53CE\u96C6\u7528\u30B3\u30DE\u30F3\u30C9\u306E\u6A19\u6E96\u51FA\u529B\u3092JSON\u3068\u3057\u3066\u8AAD\u3081\u307E\u305B\u3093\u3002\u6A19\u6E96\u51FA\u529B\u306B\u306FJSON\u306E\u6587\u5B57\u5217\u914D\u5217\u3060\u3051\u3092\u51FA\u3057\u3001\u8A3A\u65AD\u306F\u6A19\u6E96\u30A8\u30E9\u30FC\u3078\u51FA\u3057\u3066\u304F\u3060\u3055\u3044\u3002\u7406\u7531: ${oneLineReason}\u3002${outputEnds(stdout)}`);
  }
  if (!isStringArray(collected))
    assert5.fail(`\u53CE\u96C6\u7528\u30B3\u30DE\u30F3\u30C9\u306E\u6A19\u6E96\u51FA\u529B\u306FJSON\u3067\u3059\u304C\u3001\u7A7A\u3067\u306A\u3044\u6587\u5B57\u5217\u3060\u3051\u306E\u914D\u5217\u3067\u306F\u3042\u308A\u307E\u305B\u3093\u3002${outputEnds(stdout)}`);
  collected.forEach(assertRepoRelativePath);
  assert5(new Set(collected).size === collected.length, "\u53CE\u96C6\u7D50\u679C\u304C\u91CD\u8907\u3057\u3066\u3044\u307E\u3059");
  return collected;
}
async function classification(root, config, run) {
  const { collect } = config, builtin = collect === void 0 && config.runner === "bun", prefixes = config.testGlobs.map((glob) => {
    const fixed = glob.split(/[*?]/, 1)[0] ?? "";
    return fixed.slice(0, fixed.lastIndexOf("/") + 1);
  }), files = [...new Set(prefixes)].filter((prefix, _, all) => !all.some((parent) => parent !== prefix && prefix.startsWith(parent))).filter((prefix) => !prefix.split("/").some((part) => excluded(part, builtin))).filter((prefix) => {
    const found = statSync2(join7(root, prefix), { throwIfNoEntry: !1 })?.isDirectory() ?? !1;
    assert5(found || !builtin, `testGlobs\u306E\u63A2\u7D22\u5834\u6240\u304C\u3042\u308A\u307E\u305B\u3093: ${prefix}`);
    return found;
  }).flatMap((prefix) => filesUnder(root, prefix, builtin ? "builtin" : "collect")), expected = files.filter((path) => matchesAny(path, config.testGlobs)).sort(), inExpected = new Set(expected), actual = builtin ? files.filter((file) => bunTestPattern.test(file)) : await (async () => {
    if (collect !== void 0)
      return collectedTests(root, collect, run);
    const listed = await listVitestTests(root, config, run);
    listed.forEach(assertRepoRelativePath);
    return listed;
  })();
  if (!(actual.length === expected.length && actual.every((path) => inExpected.has(path))))
    assert5.fail(mismatchDiagnostic(root, config, actual, expected));
  const assurance = new Set(config.assurance);
  assert5(assurance.size === config.assurance.length, "assurance\u6307\u5B9A\u304C\u91CD\u8907\u3057\u3066\u3044\u307E\u3059");
  assert5(assurance.isSubsetOf(inExpected), "assurance\u306B\u5B58\u5728\u3057\u306A\u3044\u30C6\u30B9\u30C8\u304B\u96C6\u5408\u5916\u306E\u6307\u5B9A\u304C\u3042\u308A\u307E\u3059");
  assert5(config.dependencies.every((item) => item.tests.every((path) => inExpected.has(path))), "\u4F9D\u5B58\u5BFE\u5FDC\u306B\u96C6\u5408\u5916\u306E\u30C6\u30B9\u30C8\u304C\u3042\u308A\u307E\u3059");
  return {
    all: expected,
    quality: [...inExpected.difference(assurance)],
    assurance: [...assurance]
  };
}
import { join as join9, relative as relative4 } from "path";
import assert6 from "assert/strict";
import { existsSync as existsSync4, readdirSync as readdirSync2, realpathSync as realpathSync2 } from "fs";
import { join as join8, relative as relative3, sep as sep3 } from "path";
function gitRoot(root) {
  const top = gitOutput(root, ["rev-parse", "--show-toplevel"]);
  assert6(top !== void 0, "--repo\u306FGit checkout\u306E\u4E2D\u306E\u30C7\u30A3\u30EC\u30AF\u30C8\u30EA\u3092\u6307\u5B9A\u3057\u3066\u304F\u3060\u3055\u3044");
  return realpathSync2(top);
}
var rejectedManager = (reason) => ({ packageManager: null, reason });
function detectPackageManager(root, top, localDeclaration) {
  let declared = localDeclaration;
  const { directory, files } = nearestLockfiles(root, typeof declared === "string" ? root : top);
  let source = "package.json", where = "", inherited;
  if (directory !== root && files.length) {
    const local = relative3(root, directory).replaceAll(sep3, "/");
    source = local + "/package.json";
    const manifest = join8(directory, "package.json");
    declared = void 0;
    if (existsSync4(manifest))
      try {
        declared = readObject(manifest).packageManager;
      } catch (error) {
        assert6.fail(`${source}\u3092\u8AAD\u3081\u307E\u305B\u3093: ${errorMessage(error)}`);
      }
    where = `\uFF08${local}\u3067\u5224\u5B9A\uFF09`;
    inherited = { lockfiles: files.map((file) => file.path), declared };
  }
  const names = files.map((file) => file.manager);
  if (typeof declared === "string") {
    const name = declared.split("@")[0];
    if (name === void 0 || name === "")
      return rejectedManager(`${source}\u306EpackageManager\u306E\u5024\u300C${declared}\u300D\u304B\u3089package manager\u3092\u8AAD\u307F\u53D6\u308C\u307E\u305B\u3093`);
    names.unshift(name);
  }
  const [hint, ...others] = new Set(names);
  if (hint === void 0)
    return rejectedManager("package manager\u3092\u5224\u5B9A\u3067\u304D\u307E\u305B\u3093\u3002package.json\u306EpackageManager\u304Blockfile\u304C\u5FC5\u8981\u3067\u3059");
  if (others.length > 0)
    return rejectedManager(`package manager\u306E\u6307\u5B9A\u304C\u7AF6\u5408\u3057\u3066\u3044\u307E\u3059: ${[hint, ...others].join(", ")}${where}`);
  const packageManager = packageManagers.find((manager) => manager === hint);
  return packageManager === void 0 ? rejectedManager(`${hint}\u306B\u306F\u5BFE\u5FDC\u3057\u3066\u3044\u307E\u305B\u3093\u3002\u5BFE\u5FDC\u3059\u308B\u306E\u306F${packageManagers.join("\u30FB")}\u3067\u3059${where}`) : { packageManager, inherited };
}
function inspect(root) {
  const pkg = readObject(join8(root, "package.json")), scripts = stringRecord(pkg.scripts ?? {}), devDependencies = stringRecord(pkg.devDependencies ?? {}), dependencies = stringRecord(pkg.dependencies ?? {}), top = gitRoot(root), manager = detectPackageManager(root, top, pkg.packageManager), inherited = manager.packageManager === null ? void 0 : manager.inherited, configFiles = [...new Set([root, top])].flatMap((directory) => readdirSync2(directory, { withFileTypes: !0 }).filter((entry) => entry.isFile() && /(?:config|lock|mise|bunfig|\.rein\.json|eslint|prettier|biome|oxlint|oxfmt|fallow)/.test(entry.name)).map((entry) => relative3(root, join8(directory, entry.name)))), workflow = join8(top, ".github/workflows");
  if (existsSync4(workflow))
    configFiles.push(...readdirSync2(workflow).map((name) => relative3(root, join8(workflow, name))));
  const comparison = defaultBase(root), legacy = legacyConfigDiagnostic(root);
  return {
    packageManager: manager.packageManager,
    packageManagerFrom: inherited?.lockfiles ?? null,
    base: comparison.base,
    scripts,
    devDependencies,
    dependencies,
    configFiles: [...new Set([...configFiles, ...inherited?.lockfiles ?? []])].sort(),
    runtime: pkg.engines ?? pkg.packageManager ?? inherited?.declared ?? null,
    tools: Object.keys({ ...dependencies, ...devDependencies }).filter((name) => /eslint|prettier|biome|oxlint|oxfmt|fallow|typescript|vitest/.test(name)),
    diagnostics: [
      ...manager.packageManager === null ? [manager.reason] : [],
      ...comparison.base === null ? [`\u6BD4\u8F03\u5143\u3092\u6C7A\u3081\u3089\u308C\u307E\u305B\u3093\u3002${comparison.reason}`] : [],
      ...legacy === void 0 ? [] : [legacy]
    ],
    pkg,
    manager
  };
}
function inspectManaged(root) {
  const inspected = inspect(root), { manager } = inspected;
  if (manager.packageManager === null)
    assert6.fail(`package manager\u3092\u9078\u629E\u3067\u304D\u307E\u305B\u3093: ${manager.reason}`);
  return { ...inspected, packageManager: manager.packageManager };
}
function reportLegacyInstructions(root) {
  const agents = join9(gitRoot(root), "AGENTS.md"), shown = relative4(root, agents);
  (existingText(agents)?.split(`
`) ?? []).forEach((line, index) => {
    if (line.includes("\u4F5C\u696D\u3092\u7D42\u3048\u308B\u524D\u306B") && line.includes("check:feedback"))
      console.log(`rein\u306FAGENTS.md\u3078\u6307\u793A\u3092\u66F8\u304B\u306A\u304F\u306A\u308A\u307E\u3057\u305F\u3002\u4EE5\u524D\u306E\u6307\u793A\u306F\u5909\u66F4\u3057\u307E\u305B\u3093\u3002\u8981\u3089\u306A\u3051\u308C\u3070\u6D88\u3057\u3066\u304F\u3060\u3055\u3044: ${shown}:${index + 1}`);
  });
}
import assert7 from "assert/strict";
function elements(node, name) {
  return node.children.filter((child) => typeof child !== "string" && ("name" in child) && child.name === name);
}
function readBunSuites(text, root) {
  const report = globalThis.Bun.XML.parse(text, { compact: !1 });
  assert7(report.name === "testsuites", "Bun JUnit\u306Eroot\u304C\u3042\u308A\u307E\u305B\u3093");
  const suites = new Map;
  for (const suite of elements(report, "testsuite")) {
    const file = suite.attributes.file;
    assert7(file !== void 0 && file.trim() !== "", "JUnit\u306E\u30C6\u30B9\u30C8\u30D5\u30A1\u30A4\u30EB\u304C\u3042\u308A\u307E\u305B\u3093");
    const owner = repoPath(root, file);
    assert7(!suites.has(owner), `JUnit\u306E\u30D5\u30A1\u30A4\u30EB\u304C\u91CD\u8907\u3057\u3066\u3044\u307E\u3059: ${file}`);
    suites.set(owner, suite);
  }
  return { report, suites };
}
import assert8 from "assert/strict";
import { spawn, spawnSync as spawnSync2 } from "child_process";
import { constants } from "os";
import { fileURLToPath } from "url";
function isSignal(value) {
  return typeof value === "string" && Object.hasOwn(constants.signals, value);
}
function exitStatus(value) {
  assertObject(value);
  const { code, signal } = value, invalid = "\u76E3\u8996\u30D7\u30ED\u30BB\u30B9\u304B\u3089\u5C4A\u3044\u305F\u30B3\u30DE\u30F3\u30C9\u306E\u7D42\u308F\u308A\u65B9\u304C\u4E0D\u6B63\u3067\u3059";
  assert8(code === null || typeof code === "number" && Number.isSafeInteger(code), invalid);
  assert8(signal === null || isSignal(signal), invalid);
  return { code, signal };
}
function sendToParent(message) {
  return new Promise((done, fail) => {
    if (process.send?.(message, void 0, {}, (error) => error ? fail(error) : done()) === void 0)
      fail(Error("\u5185\u90E8\u306E\u691C\u67FB\u76E3\u8996\u306B\u306F\u89AA\u3068\u306EIPC\u63A5\u7D9A\u304C\u5FC5\u8981\u3067\u3059"));
  });
}

class FailureAlreadyReported extends Error {
}
var reportedFailureExitCode = 79, cancellationSignals = [
  "SIGINT",
  "SIGTERM",
  "SIGHUP"
], sigkillAfterCancelMs = 1000, pipeCloseWaitMs = 1000;
function commandRunner(retryCommand) {
  const runtime = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./runtime.ts" : "./runtime.mjs", import.meta.url));
  return async (argv, options = {}) => {
    assert8(argv[0] !== void 0 && argv[0] !== "", "\u5B9F\u884C\u30B3\u30DE\u30F3\u30C9\u304C\u3042\u308A\u307E\u305B\u3093");
    const {
      cwd = process.cwd(),
      env = process.env,
      stdout = "inherit",
      allowFailure = !1,
      displayedArgv = argv,
      timeoutMs
    } = options;
    (stdout === "inherit" ? console.log : console.error)(`${stdout === "capture" ? "\u53CE\u96C6" : "\u5B9F\u884C"}: ${displayedArgv.join(" ")}; \u518D\u5B9F\u884C: ${retryCommand}`);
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
function commandResult(result, failure, cancelledBy, output, allowFailure, childReports, reported, timedOut = !1) {
  if ("error" in result)
    throw result.error;
  if (failure !== void 0)
    assert8.fail(`\u5B50\u30D7\u30ED\u30BB\u30B9\u306E\u7D42\u4E86\u3092\u78BA\u8A8D\u3067\u304D\u307E\u305B\u3093: ${String(failure.error)}`);
  if (timedOut && cancelledBy === void 0)
    return { ...output, code: null, signal: null, timedOut };
  const failed = allowFailure ? cancellationSignals.some((signal) => signal === result.signal) : result.code !== 0;
  if (cancelledBy !== void 0 || failed) {
    if (childReports && result.code === reportedFailureExitCode)
      throw new FailureAlreadyReported("\u76E3\u8996\u30D7\u30ED\u30BB\u30B9\u304C\u8A3A\u65AD\u3092\u8868\u793A\u3057\u307E\u3057\u305F");
    const reason = cancelledBy ?? result.signal ?? result.code;
    assert8.fail(`\u691C\u67FB\u5931\u6557\u307E\u305F\u306F\u53D6\u6D88: ${reason}`);
  }
  if (result.signal !== null)
    console.error(`\u30B3\u30DE\u30F3\u30C9\u304C${result.signal}\u3067\u7D42\u308F\u308A\u307E\u3057\u305F`);
  if (!childReports)
    return { ...output, code: result.code, signal: result.signal, timedOut };
  assert8(reported, "\u76E3\u8996\u30D7\u30ED\u30BB\u30B9\u304B\u3089\u30B3\u30DE\u30F3\u30C9\u306E\u7D42\u308F\u308A\u65B9\u304C\u5C4A\u304D\u307E\u305B\u3093");
  return { ...output, ...reported, timedOut };
}
function signalProcessGroup(pgid, signal, kill = (pid, sent) => process.kill(pid, sent), readProcessList = listProcesses) {
  try {
    kill(-pgid, signal);
  } catch (error) {
    if (hasErrorCode(error, "ESRCH"))
      return;
    if (!hasErrorCode(error, "EPERM"))
      return { error };
    return deniedGroupFailure(pgid, error, readProcessList);
  }
  return;
}
var maxExitChecks = 5;
function deniedGroupFailure(pgid, error, readProcessList) {
  try {
    for (let check = 0;check < maxExitChecks; check++) {
      const states = liveMemberStates(readProcessList(), pgid);
      if (states.length === 0)
        return;
      if (states.some((stat) => !stat.includes("E", 1)))
        break;
    }
    return { error };
  } catch (listError) {
    if (hasErrorCode(listError, "EPERM")) {
      console.error(`\u30D7\u30ED\u30BB\u30B9\u30B0\u30EB\u30FC\u30D7${pgid}\u306E\u7D42\u4E86\u3092\u78BA\u304B\u3081\u3089\u308C\u307E\u305B\u3093\u3002ps\u306E\u8D77\u52D5\u304C\u62D2\u5426\u3055\u308C\u307E\u3057\u305F: ${errorMessage(listError)}`);
      return;
    }
    return {
      error: Error(`${errorMessage(error)}\u3002\u30D7\u30ED\u30BB\u30B9\u306E\u4E00\u89A7\u3092\u8AAD\u3081\u307E\u305B\u3093: ${errorMessage(listError)}`, { cause: error })
    };
  }
}
function listProcesses() {
  const result = spawnSync2("ps", ["-A", "-o", "pid=,pgid=,stat="], { encoding: "utf8" });
  if (result.error)
    throw result.error;
  assert8(result.status === 0, `ps\u304C${result.signal ?? result.status}\u3067\u7D42\u308F\u308A\u307E\u3057\u305F: ${result.stderr.trim()}`);
  return result.stdout;
}
function liveMemberStates(processList, pgid) {
  return processList.split(`
`).flatMap((line) => {
    const [, group, stat] = line.trim().split(/\s+/);
    return Number(group) === pgid && stat !== void 0 && !stat.startsWith("Z") ? [stat] : [];
  });
}
function relay(output) {
  process.stdout.on("error", () => {
    output.unpipe(process.stdout);
    output.resume();
  });
  output.pipe(process.stdout, { end: !1 });
}
var relayDrainLimitBytes = 1048576, keptStderrChars = 4096;
function drainRelay(output) {
  output.unpipe(process.stdout);
  let drainedBytes = 0;
  output.on("data", (chunk) => {
    drainedBytes += chunk.length;
    if (drainedBytes > relayDrainLimitBytes) {
      console.error(`\u51FA\u529B\u306Epipe: \u7D42\u4E86\u3057\u305F\u30D7\u30ED\u30BB\u30B9\u306E\u6A19\u6E96\u51FA\u529B\u306Epipe\u3078\u3001\u5225\u306E\u30D7\u30ED\u30BB\u30B9\u304C${relayDrainLimitBytes}\u30D0\u30A4\u30C8\u3092\u8D85\u3048\u3066\u66F8\u304D\u7D9A\u3051\u308B\u305F\u3081\u3001\u9589\u3058\u308B\u306E\u3092\u5F85\u305F\u305A\u306B\u7D42\u3048\u307E\u3059`);
      output.destroy();
      return;
    }
    if (!process.stdout.destroyed)
      process.stdout.write(chunk);
  });
  output.resume();
}
async function superviseCommand(executable, args, options, command) {
  const monitorsParent = !("message" in command);
  assert8(!monitorsParent || process.connected, "\u691C\u67FB\u306E\u958B\u59CB\u524D\u306B\u89AA\u3068\u306E\u63A5\u7D9A\u304C\u5207\u308C\u307E\u3057\u305F");
  let firstFailure;
  const stop = (child, signal) => {
    if (child.pid === void 0)
      return;
    const sent = signal === "SIGHUP" && monitorsParent ? "SIGTERM" : signal, signalFailure = signalProcessGroup(child.pid, sent);
    firstFailure ??= signalFailure;
  };
  let active, cancelledBy, killTimer, pipeWait, limitTimer, timedOut = !1, stdout = "", stdoutBytes = 0, stderr = "", reported, reportFailure;
  const cancel = (signal) => {
    const child = active;
    if (child === void 0)
      return;
    const first = cancelledBy === void 0;
    cancelledBy ??= signal;
    stop(child, signal);
    if (first && monitorsParent) {
      killTimer = setTimeout(() => stop(child, "SIGKILL"), sigkillAfterCancelMs);
      killTimer.unref();
    }
  }, terminate = () => cancel("SIGTERM"), collect = (chunk) => {
    stdoutBytes += Buffer.byteLength(chunk);
    if (stdoutBytes > 67108864) {
      firstFailure ??= { error: Error("\u30C6\u30B9\u30C8\u53CE\u96C6\u306E\u51FA\u529B\u304C64MiB\u3092\u8D85\u3048\u307E\u3057\u305F") };
      cancel("SIGTERM");
    } else
      stdout += chunk;
  }, sent = (error) => {
    if (error) {
      firstFailure ??= { error };
      cancel("SIGKILL");
    }
  };
  for (const signal of cancellationSignals)
    process.on(signal, cancel);
  if (monitorsParent)
    process.on("disconnect", terminate);
  try {
    const result = await new Promise((done) => {
      const child = spawn(executable, args, { ...options, detached: !0, serialization: "json" }), relayed = monitorsParent && command.relayStdout ? child.stdout : null;
      child.once("error", (error) => done({ error }));
      child.once("close", (code, signal) => {
        active = void 0;
        clearTimeout(killTimer);
        clearTimeout(limitTimer);
        done({ code, signal });
      });
      child.once("exit", () => {
        stop(child, "SIGKILL");
        if (relayed !== null)
          drainRelay(relayed);
        pipeWait = setTimeout(() => {
          for (const [name, pipe] of [
            ["\u6A19\u6E96\u51FA\u529B", child.stdout],
            ["\u6A19\u6E96\u30A8\u30E9\u30FC", child.stderr]
          ]) {
            if (pipe !== null && !pipe.readableEnded && !pipe.destroyed)
              console.error(`\u51FA\u529B\u306Epipe: \u7D42\u4E86\u3057\u305F\u30D7\u30ED\u30BB\u30B9\u306E${name}\u306Epipe\u3092\u3001\u5225\u306E\u30D7\u30ED\u30BB\u30B9\u304C${pipeCloseWaitMs}\u30DF\u30EA\u79D2\u305F\u3063\u3066\u3082\u958B\u3044\u305F\u307E\u307E\u306E\u305F\u3081\u3001\u9589\u3058\u308B\u306E\u3092\u5F85\u305F\u305A\u306B\u7D42\u3048\u307E\u3059`);
            pipe?.destroy();
          }
        }, pipeCloseWaitMs);
      });
      assert8(child.stderr);
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        if (!process.stderr.destroyed)
          process.stderr.write(chunk);
        stderr += chunk.slice(0, Math.max(0, keptStderrChars - stderr.length));
      });
      if (relayed === null) {
        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", collect);
      } else
        relay(relayed);
      if (!monitorsParent)
        child.on("message", (message) => {
          try {
            reported = exitStatus(message);
          } catch (error) {
            reportFailure ??= { error };
          }
        });
      active = child;
      if (!monitorsParent) {
        child.send(command.message, sent);
        if (command.timeoutMs !== void 0)
          limitTimer = setTimeout(() => {
            timedOut = !0;
            console.error(`\u6642\u9593\u306E\u4E0A\u9650\uFF08${command.timeoutMs}\u30DF\u30EA\u79D2\uFF09\u3092\u8D85\u3048\u305F\u305F\u3081\u3001\u30B3\u30DE\u30F3\u30C9\u3092\u6B62\u3081\u307E\u3059`);
            stop(child, "SIGTERM");
          }, command.timeoutMs);
      }
    }), output = commandResult(result, firstFailure ?? reportFailure, cancelledBy, { stdout, stderr }, monitorsParent && command.allowFailure, !monitorsParent, reported, timedOut);
    if (monitorsParent && process.connected)
      await sendToParent({ code: output.code, signal: output.signal });
    return output;
  } finally {
    for (const signal of cancellationSignals)
      process.off(signal, cancel);
    process.off("disconnect", terminate);
    clearTimeout(pipeWait);
    clearTimeout(killTimer);
    clearTimeout(limitTimer);
    if (monitorsParent && process.connected)
      process.disconnect?.();
  }
}
import assert9 from "assert/strict";
import { spawnSync as spawnSync3 } from "child_process";
import { existsSync as existsSync5, realpathSync as realpathSync3, statSync as statSync3 } from "fs";
import { dirname as dirname5, isAbsolute as isAbsolute3, join as join10, relative as relative5, resolve as resolve2, sep as sep4 } from "path";
var outputLimit = 1073741824;
function execute(command, args, cwd, ignore) {
  const result = spawnSync3(command, args, { cwd, encoding: "utf8", maxBuffer: outputLimit });
  assert9(!result.error, `${command}\u3092\u8D77\u52D5\u3067\u304D\u307E\u305B\u3093: ${errorMessage(result.error)}`);
  const ignored = ignore !== void 0 && result[ignore.stream].includes(ignore.message);
  if (!ignored)
    assert9(result.status === 0 || ignore !== void 0 && result.status === 1, `${[command, ...args].join(" ")}\u304C\u7D42\u4E86${result.status ?? "\u30B7\u30B0\u30CA\u30EB"}\u3067\u7D42\u308F\u308A\u307E\u3057\u305F
${result.stdout}${result.stderr}`);
  return { stdout: result.stdout, ignored };
}
function commandJson(bin, name, args, repo) {
  const { stdout: text } = execute(bin, args, repo);
  try {
    return JSON.parse(text);
  } catch (error) {
    const source = [name, ...args].join(" ");
    throw Error(`${source}\u306E\u51FA\u529B\u3092JSON\u3068\u3057\u3066\u8AAD\u3081\u307E\u305B\u3093: ${errorMessage(error)}
${text}`, {
      cause: error
    });
  }
}
var canonical = (path) => existsSync5(path) ? realpathSync3(path) : path;
function listedFiles(stdout) {
  return stdout.split(`
`).map((line) => line.trim()).filter((line) => isAbsolute3(line)).map(canonical);
}
function projectFile(base, path) {
  const target = resolve2(base, path);
  return statSync3(target, { throwIfNoEntry: !1 })?.isDirectory() === !0 ? join10(target, "tsconfig.json") : target;
}
function referencedProjects(tsc, project, repo) {
  const shown = commandJson(tsc, "tsc", ["--showConfig", "-p", project], repo);
  return (isRecord(shown) && Array.isArray(shown.references) ? shown.references : []).flatMap((reference) => {
    if (!isRecord(reference) || typeof reference.path !== "string")
      return [];
    return [projectFile(dirname5(project), reference.path)];
  });
}
function tscProjects(tsc, repo, tsconfigs) {
  const projects = new Set(tsconfigs.map((path) => projectFile(repo, path)));
  for (const project of projects)
    for (const reference of referencedProjects(tsc, project, repo))
      projects.add(reference);
  return [...projects];
}
function typecheck(repo, top, config, tsconfigs, tests) {
  if (tsconfigs.length === 0)
    return { unchecked: "\u578B\u691C\u67FB\u306Etsconfig\u304C\u6307\u5B9A\u3055\u308C\u3066\u3044\u307E\u305B\u3093" };
  const tsc = nearestFile(repo, "node_modules/.bin/tsc", top);
  if (tsc === void 0 && config.runner !== "bun")
    return {
      unchecked: "node_modules/.bin/tsc\u304C\u306A\u304F\u3001runner\u304Cbun\u3067\u306A\u3044\u305F\u3081\u3001\u578B\u691C\u67FB\u306E\u5BFE\u8C61\u306F\u78BA\u304B\u3081\u3089\u308C\u307E\u305B\u3093"
    };
  const projects = tsc === void 0 ? [...new Set(tsconfigs.map((path) => projectFile(repo, path)))] : tscProjects(tsc, repo, tsconfigs), flags = tsc === void 0 ? ["check", "--no-script", "-b"] : [], included = new Set;
  for (const project of projects) {
    const { stdout } = execute(tsc ?? "bun", [...flags, "--listFilesOnly", "-p", project], repo);
    for (const path of listedFiles(stdout))
      included.add(path);
  }
  return {
    checker: tsc === void 0 ? "bun check" : "tsc",
    tsconfigs: projects.map((project) => relative5(repo, project)),
    outside: tests.filter((path) => !included.has(canonical(join10(repo, path))))
  };
}
var ignoreMessages = new Map([
  ["oxlint", "No files found to lint"],
  ["biome", "These paths were provided but ignored"],
  ["eslint", "File ignored because"]
]);
function linted(linter, ignored, bin, path, repo) {
  const args = linter === "biome" ? ["lint", path] : [path], { ignored: excluded } = execute(bin, args, repo, {
    stream: linter === "biome" ? "stderr" : "stdout",
    message: ignored
  });
  if (excluded || linter !== "eslint")
    return !excluded;
  const printed = commandJson(bin, "eslint", ["--print-config", path], repo), rules = isRecord(printed) && isRecord(printed.rules) ? printed.rules : {};
  return Object.values(rules).some((rule) => {
    const severity = Array.isArray(rule) ? rule[0] : rule;
    return severity !== "off" && severity !== 0;
  });
}
function lint(repo, top, options, tests) {
  const { linter, lintPaths } = options;
  if (linter === void 0)
    return { unchecked: "lint\u306E\u30B3\u30DE\u30F3\u30C9\u304C\u6307\u5B9A\u3055\u308C\u3066\u3044\u307E\u305B\u3093" };
  const ignored = ignoreMessages.get(linter);
  if (ignored === void 0)
    return {
      unchecked: `${linter}\u306E\u5BFE\u8C61\u306F\u78BA\u304B\u3081\u3089\u308C\u307E\u305B\u3093\u3002\u78BA\u304B\u3081\u3089\u308C\u308B\u306E\u306Foxlint\u30FBESLint\u30FBBiome\u3067\u3059`
    };
  const bin = nearestFile(repo, `node_modules/.bin/${linter}`, top);
  if (bin === void 0)
    return {
      unchecked: `node_modules/.bin/${linter}\u304C\u898B\u3064\u304B\u3089\u306A\u3044\u305F\u3081\u3001lint\u306E\u5BFE\u8C61\u306F\u78BA\u304B\u3081\u3089\u308C\u307E\u305B\u3093`
    };
  const roots = lintPaths.map((path) => resolve2(repo, path)), covered = (path) => {
    const absolute = join10(repo, path);
    return roots.some((root) => absolute === root || absolute.startsWith(root + sep4));
  };
  return {
    linter,
    outside: tests.filter((path) => !covered(path) || !linted(linter, ignored, bin, path, repo))
  };
}
async function testTargets(repo, options, run) {
  assert9(options.linter === void 0 || options.lintPaths.length > 0, "--linter\u3092\u6307\u5B9A\u3059\u308B\u3068\u304D\u306F\u3001lint\u306E\u30B3\u30DE\u30F3\u30C9\u304C\u691C\u67FB\u3059\u308B\u30D1\u30B9\u3092--lint-path\u30671\u3064\u4EE5\u4E0A\u6307\u5B9A\u3057\u3066\u304F\u3060\u3055\u3044");
  assert9(options.linter !== void 0 || options.lintPaths.length === 0, "--lint-path\u306F--linter\u3068\u4E00\u7DD2\u306B\u6307\u5B9A\u3057\u3066\u304F\u3060\u3055\u3044");
  for (const path of [...options.tsconfigs, ...options.lintPaths])
    assert9(!isAbsolute3(path), `--repo\u304B\u3089\u306E\u76F8\u5BFE\u30D1\u30B9\u3067\u6307\u5B9A\u3057\u3066\u304F\u3060\u3055\u3044: ${path}`);
  const config = readConfig(repo), { all } = await classification(repo, config, run), top = gitRoot(repo);
  console.log(JSON.stringify({
    typecheck: typecheck(repo, top, config, options.tsconfigs, all),
    lint: lint(repo, top, options, all)
  }));
}
import assert11 from "assert/strict";
import { spawnSync as spawnSync4 } from "child_process";
import { mkdtemp as mkdtemp2, rm as rm2 } from "fs/promises";
import { tmpdir as tmpdir2 } from "os";
import { join as join12 } from "path";
import assert10 from "assert/strict";
import {
  readFileSync as readFileSync2
} from "fs";
import { join as join11 } from "path";
var recordsDirectoryName = ".rein-records", recordsVersion = 4, unlistedNames = new Set([".git", recordsDirectoryName]), unrecordedSegments = new Set(["node_modules", ...unlistedNames]);
function readDependencyRecords(root, relocate) {
  const path = join11(root, recordsDirectoryName, "records.json");
  let text;
  try {
    text = readFileSync2(path, "utf8");
  } catch (error) {
    if (hasErrorCode(error, "ENOENT"))
      return { kind: "missing" };
    return {
      kind: "rejected",
      error,
      reason: `${path} \u3092\u8AAD\u3081\u306A\u3044\u305F\u3081\u3001\u8A18\u9332\u306A\u3057\u3068\u3057\u3066\u6271\u3044\u307E\u3059: ${errorMessage(error)}`
    };
  }
  try {
    const parsed = JSON.parse(text);
    assertObject(parsed);
    assert10(parsed.version === recordsVersion);
    assertObject(parsed.tests);
    const entries = new Map;
    for (const [file, value] of Object.entries(parsed.tests)) {
      assertObject(value);
      assert10(typeof value.basis === "string");
      assert10(value.failed === void 0 || value.failed === !0);
      let inputs = stringRecord(value.inputs);
      if (relocate)
        inputs = Object.fromEntries(Object.entries(inputs).map(([key, digest]) => [relocate(key), digest]));
      entries.set(file, { basis: value.basis, inputs, ...value.failed ? { failed: !0 } : {} });
    }
    return { kind: "valid", entries };
  } catch {
    return { kind: "rejected", reason: `${path} \u306E\u5F62\u304C\u4E0D\u6B63\u306A\u305F\u3081\u3001\u8A18\u9332\u306A\u3057\u3068\u3057\u3066\u6271\u3044\u307E\u3059` };
  }
}
function recordedInputs(root) {
  const loaded = readDependencyRecords(root);
  return loaded.kind === "valid" ? new Set(loaded.entries.values().flatMap(({ inputs }) => Object.keys(inputs))) : void 0;
}
var outputLimit2 = 67108864, testNameNoTestHas = "^rein-never-matches$";
async function unreadInputs(root, run) {
  const config = readConfig(root), { all } = await classification(root, config, run), settled = new Set([
    ...all,
    "package.json",
    "tsconfig.json",
    ".rein.json",
    mutantsRecordFile,
    ...lockfileNames
  ]), configured = [
    ...config.globalChanges,
    ...config.ignoredChanges,
    ...config.dependencies.flatMap(({ inputs }) => inputs)
  ], candidates = gitText(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\x00").filter((path) => path !== "" && !settled.has(path) && !path.startsWith(`${installedDirectory}/`) && !matchesAny(path, configured)).sort();
  if (config.runner === "bun") {
    const read = recordedInputs(root);
    assert11(read, "\u4F9D\u5B58\u8A18\u9332\u304C\u3042\u308A\u307E\u305B\u3093\u3002\u5148\u306Bcheck:affected\u3067\u5168quality\u3092\u6210\u529F\u3055\u305B\u3066\u304F\u3060\u3055\u3044");
    return candidates.filter((path) => !read.has(path));
  }
  const { cli } = vitestPackage(root), dir = await mkdtemp2(join12(tmpdir2(), "rein-unread-"));
  try {
    return candidates.filter((path, index) => {
      const report = join12(dir, `${index}.json`), args = [
        cli,
        "related",
        path,
        "--run",
        "--passWithNoTests",
        "-t",
        testNameNoTestHas,
        ...config.testArgs,
        "--reporter=json",
        `--outputFile=${report}`
      ], result = spawnSync4("node", args, {
        cwd: root,
        encoding: "utf8",
        maxBuffer: outputLimit2
      });
      assert11(!result.error, `node\u3092\u8D77\u52D5\u3067\u304D\u307E\u305B\u3093: ${errorMessage(result.error)}`);
      const output = `${result.stdout}${result.stderr}`;
      assert11(result.status === 0, `vitest related ${path}\u304C\u7D42\u4E86${result.status ?? "\u30B7\u30B0\u30CA\u30EB"}\u3067\u7D42\u308F\u308A\u307E\u3057\u305F
${output}`);
      const written = existingText(report);
      assert11(written !== void 0, `vitest related ${path}\u304C\u7D50\u679C\u3092\u66F8\u304D\u307E\u305B\u3093\u3067\u3057\u305F
${output}`);
      const related = JSON.parse(written);
      assertObject(related);
      assert11(Array.isArray(related.testResults), `vitest related ${path}\u306E\u7D50\u679C\u306B\u30D5\u30A1\u30A4\u30EB\u306E\u4E00\u89A7\u304C\u3042\u308A\u307E\u305B\u3093`);
      return related.testResults.length === 0;
    });
  } finally {
    await rm2(dir, { recursive: !0, force: !0 });
  }
}
function publicationTime(value) {
  assert12(typeof value === "string" && /T.*(Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value)), "\u516C\u958B\u65E5\u6642\u3068\u671F\u9650\u306B\u306F\u30BF\u30A4\u30E0\u30BE\u30FC\u30F3\u4ED8\u304D\u306E\u65E5\u6642\u304C\u5FC5\u8981\u3067\u3059");
  return Date.parse(value);
}
function toolVersions(path, before) {
  const cutoff = publicationTime(before), versions = Object.entries(readObject(path)).filter(([version, time]) => /^\d+\.\d+\.\d+$/.test(version) && publicationTime(time) <= cutoff).map(([version]) => version).sort((a, b) => Bun.semver.order(b, a));
  assert12(versions.length > 0, "\u671F\u9650\u307E\u3067\u306B\u516C\u958B\u3055\u308C\u305F\u5B89\u5B9A\u7248\u304C\u3042\u308A\u307E\u305B\u3093");
  console.log(JSON.stringify({ versions }));
}
function install(root, inspected, packages) {
  assert12(packages.length > 0, "--package NAME@\u56FA\u5B9A\u30D0\u30FC\u30B8\u30E7\u30F3\u3092\u6307\u5B9A\u3057\u3066\u304F\u3060\u3055\u3044");
  const installed = { ...inspected.dependencies, ...inspected.devDependencies }, requested = new Map;
  for (const spec of packages) {
    const match = /^(oxlint|oxfmt|fallow)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(spec);
    assert12(match, `\u81EA\u52D5\u5C0E\u5165\u306Foxlint\u30FBoxfmt\u30FBfallow\u306E\u56FA\u5B9A\u30D0\u30FC\u30B8\u30E7\u30F3\u3060\u3051\u306B\u5BFE\u5FDC\u3057\u307E\u3059: ${spec}`);
    const [, name = "", version] = match;
    assert12(version !== void 0 && version !== "");
    assert12(!requested.has(name) || requested.get(name) === version, `\u8907\u6570\u306E\u30D0\u30FC\u30B8\u30E7\u30F3\u304C\u6307\u5B9A\u3055\u308C\u3066\u3044\u307E\u3059: ${name}`);
    const current = installed[name];
    assert12(current === void 0 || current === version, `\u65E2\u5B58\u306E\u30D0\u30FC\u30B8\u30E7\u30F3\u3092\u7F6E\u63DB\u3057\u307E\u305B\u3093: ${name}=${current}`);
    requested.set(name, version);
  }
  const missing = [...requested].filter(([name]) => installed[name] === void 0);
  if (missing.length === 0) {
    console.log("\u6307\u5B9A\u3057\u305F\u56FA\u5B9A\u30D0\u30FC\u30B8\u30E7\u30F3\u306F\u5C0E\u5165\u6E08\u307F\u3067\u3059\u3002\u5909\u66F4\u3057\u307E\u305B\u3093");
    return;
  }
  addDevDependencies(root, inspected.packageManager, missing);
}
function addDevDependencies(root, packageManager, packages) {
  const specs = packages.map(([name, version]) => `${name}@${version}`), pnpmWorkspaceRoot = packageManager === "pnpm" && existsSync6(join13(root, "pnpm-workspace.yaml")) ? ["--workspace-root"] : [], args = [
    ...{
      bun: ["add", "--dev", "--exact"],
      npm: ["install", "--save-dev", "--save-exact"],
      pnpm: ["add", "--save-dev", "--save-exact"]
    }[packageManager],
    ...pnpmWorkspaceRoot,
    ...specs
  ];
  console.log(`\u5C0E\u5165: ${packageManager} ${args.join(" ")}`);
  const result = spawnSync5(packageManager, args, { cwd: root, stdio: "inherit" });
  assert12(!result.error && result.status === 0, `\u4F9D\u5B58\u5C0E\u5165\u672A\u5B8C\u4E86: ${specs.join(", ")}; ${String(result.error ?? result.signal ?? result.status)}\u3002\u90E8\u5206\u5909\u66F4\u3092\u4FDD\u6301\u3057\u3066\u3044\u307E\u3059\u3002package.json\u3068lockfile\u3092\u78BA\u8A8D\u3057\u3066\u304F\u3060\u3055\u3044`);
  const after = inspect(root);
  assert12(packages.every(([name, version]) => after.devDependencies[name] === version), "\u5C0E\u5165\u5F8C\u306EdevDependencies\u304C\u6307\u5B9A\u3057\u305F\u56FA\u5B9A\u30D0\u30FC\u30B8\u30E7\u30F3\u3068\u4E00\u81F4\u3057\u307E\u305B\u3093");
  return after;
}
var mutator = "@mizchi/mutator";
function needsMutator(config, inspected) {
  if (!config.mutation)
    return !1;
  const declared = [inspected.devDependencies[mutator], inspected.dependencies[mutator]], different = declared.find((version) => version !== void 0 && version !== "0.5.8");
  assert12(different === void 0, `\u65E2\u5B58\u306E\u30D0\u30FC\u30B8\u30E7\u30F3\u3092\u7F6E\u63DB\u3057\u307E\u305B\u3093: ${mutator}=${different}\u3002${"0.5.8"}\u306B\u305D\u308D\u3048\u308B\u304B\u3001.rein.json\u306Emutation\u3092false\u306B\u3057\u3066\u304F\u3060\u3055\u3044`);
  return declared.every((version) => version === void 0);
}
var affectedScriptNameUntil021 = "test:affected", affectedScript = `${runtimePath} affected`;
function reconcileCommands(config, scripts, feedback) {
  const prefix = config.runner === "vitest" || config.bunArgs.includes("--no-env-file") ? "bun --no-env-file" : "bun", commands = {};
  function propose(name, command) {
    commands[name] = command;
    const current = scripts[name];
    if (current === command)
      return;
    if (feedback === void 0)
      console.log(`package.json\u306F\u5909\u66F4\u3057\u307E\u305B\u3093\u3002\u5DEE\u5206: ${name}: ${current ?? "(\u672A\u5B9A\u7FA9)"} \u2192 ${command}`);
    else
      assert12(current === void 0, `\u65E2\u5B58\u30B3\u30DE\u30F3\u30C9\u3068\u885D\u7A81\u3057\u3066\u3044\u307E\u3059: ${name}${name === "mutation" ? "\u3002.rein.json\u306Emutation\u3092false\u306B\u3059\u308B\u3068\u3001mutation\u3092\u63A5\u7D9A\u3057\u307E\u305B\u3093" : ""}`);
  }
  function connect(name, operation, legacy) {
    const command = `${prefix} ${runtimePath} ${operation}`;
    propose(name, [scripts[name], legacy].find((value) => value?.includes(command) === !0) ?? command);
  }
  connect("check:affected", "affected", scripts[affectedScriptNameUntil021]);
  connect("check:classification", "classification");
  if (config.mutation)
    connect("mutation", "mutation");
  if (feedback !== void 0)
    propose("check:feedback", feedback);
  else if (scripts["check:feedback"] === void 0)
    console.log("package.json\u306F\u5909\u66F4\u3057\u307E\u305B\u3093\u3002\u5DEE\u5206: check:feedback: (\u672A\u5B9A\u7FA9)");
  return commands;
}
function writeFiles(root, updates) {
  for (const [path, body] of updates) {
    console.log(`\u914D\u7F6E: ${path}`);
    writePlaced(join13(root, path), body);
  }
}
function planGeneratedFiles(root, config, manager, mode) {
  const generated = installedFiles((path) => readFileSync3(join13(import.meta.dir, "..", path), "utf8"), manager, config.runner, config.mutation), version = mode === "update" ? generatedVersion(generated.get(runtimePath) ?? "") : void 0, newer = [], updates = new Map, conflicts = [];
  for (const { path, previous, body } of changedPlacements(root, generated)) {
    const placed = mode === "update" ? generatedVersion(previous ?? "") : void 0, bundled = generatedVersion(body);
    if (placed !== void 0 && bundled !== void 0 && !versionAtLeast(bundled, placed)) {
      newer.push(`${path}\uFF08${placed}\uFF09`);
      continue;
    }
    if (previous !== void 0 && (mode === "apply" || gitOutput(root, [
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--ignored",
      "--",
      path
    ]) !== ""))
      conflicts.push(path);
    else
      updates.set(path, body);
  }
  assert12(newer.length === 0, `\u914D\u7F6E\u6E08\u307F\u306E\u751F\u6210\u7269\u304C\u3001\u3053\u306E\u30D7\u30E9\u30B0\u30A4\u30F3\u306E\u30D0\u30FC\u30B8\u30E7\u30F3\uFF08${version}\uFF09\u3088\u308A\u65B0\u3057\u3044\u305F\u3081\u3001\u3069\u306E\u30D5\u30A1\u30A4\u30EB\u3082\u66F4\u65B0\u3057\u307E\u305B\u3093\u3002\u30D7\u30E9\u30B0\u30A4\u30F3\u3092\u66F4\u65B0\u3057\u3066\u304B\u3089\u518D\u5B9F\u884C\u3057\u3066\u304F\u3060\u3055\u3044: ${newer.join(", ")}`);
  assert12(conflicts.length === 0, mode === "apply" ? `\u914D\u7F6E\u6E08\u307F\u30D5\u30A1\u30A4\u30EB\u3068\u885D\u7A81\u3057\u3066\u3044\u307E\u3059: ${conflicts.join(", ")}` : `\u672A\u30B3\u30DF\u30C3\u30C8\u306E\u5909\u66F4\u307E\u305F\u306F\u672A\u8FFD\u8DE1\u306E\u30D5\u30A1\u30A4\u30EB\u304C\u3042\u308B\u305F\u3081\u3001\u3069\u306E\u30D5\u30A1\u30A4\u30EB\u3082\u66F4\u65B0\u3057\u307E\u305B\u3093\u3002Git\u304C\u7121\u8996\u3059\u308B\u30D5\u30A1\u30A4\u30EB\u306F\u9000\u907F\u3057\u3001\u307B\u304B\u306E\u5909\u66F4\u306F\u30B3\u30DF\u30C3\u30C8\u307E\u305F\u306F\u9000\u907F\u3057\u3066\u304B\u3089\u518D\u5B9F\u884C\u3057\u3066\u304F\u3060\u3055\u3044: ${conflicts.join(", ")}`);
  return { updates, version };
}
var renameDiff = (name, from, to) => console.log(`\u6539\u540D\u524D\u306Escript\u306F\u5909\u66F4\u3057\u307E\u305B\u3093\u3002\u5DEE\u5206: ${name}: ${from} \u2192 ${to}`);
function reportRenameDiffs(scripts) {
  const legacy = scripts[affectedScriptNameUntil021];
  if (legacy !== void 0) {
    if (!legacy.includes(affectedScript))
      return;
    renameDiff(affectedScriptNameUntil021, legacy, "(\u524A\u9664\u3002check:affected\u3078\u6539\u540D)");
    for (const hook of ["pre", "post"]) {
      const value = scripts[`${hook}${affectedScriptNameUntil021}`];
      if (value !== void 0)
        renameDiff(`${hook}${affectedScriptNameUntil021}`, value, `(${hook}check:affected\u3078\u6539\u540D)`);
    }
  }
  const callOfExactLegacyName = /(?<![\w:-])test:affected(?![\w:-])/g;
  for (const [name, value] of Object.entries(scripts)) {
    const renamed = value.replace(callOfExactLegacyName, "check:affected");
    if (name !== affectedScriptNameUntil021 && name !== "check:affected" && renamed !== value)
      renameDiff(name, value, renamed);
  }
}
function update(root, inspected) {
  const config = readConfig(root), { updates, version } = planGeneratedFiles(root, config, inspected.packageManager, "update");
  reconcileCommands(config, inspected.scripts);
  reportRenameDiffs(inspected.scripts);
  writeFiles(root, updates);
  reportLegacyInstructions(root);
  console.log(updates.size === 0 ? `\u751F\u6210\u7269\u306F\u6700\u65B0\u3067\u3059\uFF08${version}\uFF09\u3002\u5909\u66F4\u3057\u307E\u305B\u3093` : "\u751F\u6210\u7269\u3092\u66F4\u65B0\u3057\u307E\u3057\u305F\u3002check:classification\u3068check:feedback\u3092\u5B9F\u884C\u3057\u3066\u78BA\u8A8D\u3057\u3066\u304F\u3060\u3055\u3044");
}
function feedbackExample(manager) {
  return `\u81EA\u52D5\u4FEE\u6B63\u3057\u306A\u3044\u9759\u7684\u691C\u67FB\u306E\u5F8C\u306Bcheck:affected\u3092\u5B9F\u884C\u3057\u307E\u3059\u3002\u9759\u7684\u691C\u67FB\u304C\u306A\u3044\u5834\u5408\u306E\u4F8B: --feedback-command '${manager} run check:affected'`;
}
async function apply(root, inspected, feedback) {
  assert12(feedback, `--feedback-command\u306B\u8A3A\u65AD\u7528\u30B3\u30DE\u30F3\u30C9\u3092\u6307\u5B9A\u3057\u3066\u304F\u3060\u3055\u3044\u3002
${feedbackExample(inspected.packageManager)}`);
  const config = readConfig(root);
  assert12(!(config.runner === "bun" && config.mutation && bunfigHasSettingsOutsideInstall(root)), "bunfig.toml\u304C[install]\u306E\u307B\u304B\u306E\u8A2D\u5B9A\u3092\u6301\u3064\u305F\u3081\u3001mutation\u3092\u63A5\u7D9A\u3067\u304D\u307E\u305B\u3093\u3002mutation\u306F[install]\u3060\u3051\u306Ebunfig.toml\u3067\u52D5\u304D\u307E\u3059\u3002\u30C6\u30B9\u30C8\u304C\u983C\u308Bpreload\u306F\u3001bunfig.toml\u306E[test]\u304B\u3089.rein.json\u306EbunArgs\u3078\u3001--preload=./<\u6839\u304B\u3089\u306E\u76F8\u5BFE\u30D1\u30B9>\u306E\u5F62\u3067\u79FB\u3057\u3066\u304F\u3060\u3055\u3044\u3002\u79FB\u305B\u306A\u3051\u308C\u3070\u3001.rein.json\u306Emutation\u3092false\u306B\u3057\u3066\u304F\u3060\u3055\u3044");
  const retryCommand = [
    process.execPath,
    ...process.execArgv,
    import.meta.path,
    "apply",
    "--repo",
    root,
    "--feedback-command",
    feedback
  ].map(shellQuote).join(" "), run = commandRunner(retryCommand);
  await classification(root, config, run);
  const commands = reconcileCommands(config, inspected.scripts, feedback), { updates } = planGeneratedFiles(root, config, inspected.packageManager, "apply"), current = needsMutator(config, inspected) ? addDevDependencies(root, inspected.packageManager, [[mutator, "0.5.8"]]) : inspected, nextPackage = { ...current.pkg, scripts: { ...current.scripts, ...commands } };
  if (JSON.stringify(nextPackage) !== JSON.stringify(current.pkg))
    updates.set("package.json", `${JSON.stringify(nextPackage, null, 2)}
`);
  console.log(JSON.stringify({ scripts: commands }));
  reportRenameDiffs(nextPackage.scripts);
  writeFiles(root, updates);
  reportLegacyInstructions(root);
  console.log("\u88DC\u52A9\u30D5\u30A1\u30A4\u30EB\u3092\u914D\u7F6E\u3057\u307E\u3057\u305F");
  console.log("\u5C0E\u5165\u3057\u305F\u30D6\u30E9\u30F3\u30C1\u3067check:affected\u3068check:feedback\u3092\u5B9F\u884C\u3057\u3001check:affected\u304C\u5168quality\u3067\u6210\u529F\u3057\u3066assurance\u3092\u5B9F\u884C\u3057\u306A\u3044\u3053\u3068\u3001check:feedback\u304C\u5168\u6BB5\u901A\u308B\u3053\u3068\u3092\u78BA\u304B\u3081\u3066\u304F\u3060\u3055\u3044");
  if (config.mutation)
    console.log("mutation\u3092\u63A5\u7D9A\u3057\u307E\u3057\u305F\u3002quality\u304C\u8AAD\u3080\u30BD\u30FC\u30B9\u30921\u3064\u9078\u3073\u3001mutation <\u305D\u306E\u30D1\u30B9>\u3092\u5B9F\u884C\u3057\u3066\u3001\u4E00\u89A7\u306EJSON\u3092\u8AAD\u3081\u308B\u3053\u3068\u3092\u78BA\u304B\u3081\u3066\u304F\u3060\u3055\u3044");
  console.log("\u9759\u7684\u691C\u67FB\u30FB\u901A\u5E38check\u30FBCI\u306E\u63A5\u7D9A\u306F\u5C0E\u5165\u62C5\u5F53\u304C\u5B8C\u4E86\u3057\u3066\u304F\u3060\u3055\u3044");
}
function readJunit(report) {
  try {
    return readFileSync3(report, "utf8");
  } catch (error) {
    if (hasErrorCode(error, "ENOENT"))
      assert12.fail("\u6BD4\u8F03\u306E\u30B3\u30DE\u30F3\u30C9\u304CJUnit\u3092\u66F8\u304B\u305A\u306B\u7D42\u308F\u308A\u307E\u3057\u305F");
    throw error;
  }
}
async function compareTests(root, argv) {
  assert12(argv[0] === "bun" && argv.includes("test"), "--\u306E\u5F8C\u306Bbun test\u306Eargv\u304C\u5FC5\u8981\u3067\u3059");
  const config = readConfig(root);
  assert12(config.runner === "bun", "compare-tests\u306FBun\u3060\u3051\u3067\u4F7F\u7528\u3067\u304D\u307E\u3059");
  const run = commandRunner("setup.mjs compare-tests\u3092\u540C\u3058\u5F15\u6570\u3067\u518D\u5B9F\u884C"), { all } = await classification(root, config, run), temp = mkdtempSync(join13(tmpdir3(), "rein-compare-"));
  try {
    const report = join13(temp, "junit.xml");
    await run([...argv, "--reporter=junit", "--reporter-outfile", report], {
      cwd: root,
      stdout: "capture",
      allowFailure: !0
    });
    const { suites } = readBunSuites(readJunit(report), root), listed = new Set(all), missing = [...listed.difference(suites)], extra = [...suites.keys()].filter((path) => !listed.has(path)).sort();
    console.log(JSON.stringify({ missing, extra }));
    process.exitCode = missing.length + extra.length === 0 ? 0 : 1;
  } finally {
    rmSync2(temp, { recursive: !0, force: !0 });
  }
}
async function verifyProject(repo) {
  const { packageManager } = inspectManaged(repo), run = commandRunner("setup.mjs verify\u3092\u540C\u3058\u5F15\u6570\u3067\u518D\u5B9F\u884C");
  async function check(script) {
    const operation = script === "check:classification" ? "classification" : "affected", directory = mkdtempSync(join13(tmpdir3(), "rein-verify-"));
    try {
      const { code, stdout } = await run([packageManager, "run", script], {
        cwd: repo,
        stdout: "capture",
        allowFailure: !0,
        env: {
          ...process.env,
          REIN_VERIFY_DIR: directory,
          ...operation === "affected" ? { [fullVariable]: "1" } : {}
        }
      });
      assert12(code === 0, `${script}\u304C\u5931\u6557\u3057\u307E\u3057\u305F
${stdout}`);
      const expected = operation === "classification" ? "\u5206\u985E" : "check:affected\u306B\u3088\u308B\u5168quality\u306E\u5B9F\u884C";
      assert12(existsSync6(verificationPath(directory, repo, operation)), `${script}\u306F\u7D42\u4E860\u3067\u3057\u305F\u304C\u3001\u3053\u306Epackage\u3067${expected}\u3092\u78BA\u8A8D\u3067\u304D\u307E\u305B\u3093\u3002package.json\u306Escripts\u3068\u74B0\u5883\u5909\u6570\u306E\u5F15\u304D\u7D99\u304E\u3092\u78BA\u8A8D\u3057\u3066\u304F\u3060\u3055\u3044\u3002\u53E4\u3044\u5B9F\u884C\u90E8\u306Fapply --update\u3067\u66F4\u65B0\u3057\u3066\u304F\u3060\u3055\u3044`);
    } finally {
      rmSync2(directory, { recursive: !0, force: !0 });
    }
  }
  await check("check:classification");
  await check("check:affected");
  await check("check:feedback");
  return { unreadInputs: await unreadInputs(repo, run) };
}
async function verify(repo, codex) {
  if (!codex || optionalObject(join13(repo, ".rein.json"))?.commitHook === !1) {
    console.log(JSON.stringify(await verifyProject(repo), null, 2));
    return;
  }
  let project;
  try {
    readConfig(repo);
    project = { projectPassed: !0, ...await verifyProject(repo) };
  } catch (error) {
    project = { projectPassed: !1, projectError: errorMessage(error) };
  }
  const hooks = await codexHooks(repo);
  console.log(JSON.stringify({ ...project, codexHooks: hooks }, null, 2));
  if (!project.projectPassed || !hooks.ready)
    process.exitCode = 1;
}
var usage = `\u4F7F\u3044\u65B9: bun setup.mjs <\u64CD\u4F5C> --repo <package.json\u304C\u3042\u308B\u30C7\u30A3\u30EC\u30AF\u30C8\u30EA\u306E\u7D76\u5BFE\u30D1\u30B9> [\u5F15\u6570]

\u64CD\u4F5C:
  inspect   \u69CB\u6210\u3092\u8ABF\u3079\u3066JSON\u3067\u8868\u793A\u3057\u307E\u3059\u3002\u30D5\u30A1\u30A4\u30EB\u306F\u5909\u66F4\u3057\u307E\u305B\u3093
  install   \u4E0D\u8DB3\u3059\u308B\u56FA\u5B9A\u30D0\u30FC\u30B8\u30E7\u30F3\u306E\u4F9D\u5B58\u3092\u5C0E\u5165\u3057\u307E\u3059
            --package <oxlint|oxfmt|fallow>@<\u30D0\u30FC\u30B8\u30E7\u30F3>\uFF08\u8907\u6570\u6307\u5B9A\u53EF\uFF09
  apply     .rein.json\u3092\u8AAD\u307F\u3001\u88DC\u52A9\u30D5\u30A1\u30A4\u30EB\u3068package scripts\u3092\u914D\u7F6E\u3057\u307E\u3059
            mutation\u3092\u63A5\u7D9A\u3059\u308B\u3068\u304D\u3001@mizchi/mutator\u3092\u56FA\u5B9A\u30D0\u30FC\u30B8\u30E7\u30F3\u3067\u5C0E\u5165\u3057\u307E\u3059
            --feedback-command <check:feedback\u306B\u8A2D\u5B9A\u3059\u308B\u8A3A\u65AD\u7528\u30B3\u30DE\u30F3\u30C9>
            ${feedbackExample("bun")}
            --update  \u5C0E\u5165\u6E08\u307F\u306E\u751F\u6210\u7269\u3092\u66F4\u65B0\u3057\u307E\u3059\u3002--feedback-command\u3068\u306F\u4F75\u7528\u3057\u307E\u305B\u3093

  compare-tests  \u901A\u5E38check\u306EBun\u5B9F\u884C\u3068\u5206\u985E\u306E\u4E00\u89A7\u3092\u7167\u5408\u3057\u307E\u3059
                -- bun test [\u901A\u5E38check\u3068\u540C\u3058\u5F15\u6570]

  test-targets  testGlobs\u306B\u5F53\u305F\u308B\u30D5\u30A1\u30A4\u30EB\u306E\u3046\u3061\u3001\u578B\u691C\u67FB\u3068lint\u306E\u5BFE\u8C61\u306E\u5916\u306E\u3082\u306E\u3092JSON\u3067\u8868\u793A\u3057\u307E\u3059\u3002\u30D5\u30A1\u30A4\u30EB\u306F\u5909\u66F4\u3057\u307E\u305B\u3093
                --tsconfig <\u578B\u691C\u67FB\u304C\u4F7F\u3046tsconfig\u306E--repo\u304B\u3089\u306E\u76F8\u5BFE\u30D1\u30B9>\uFF08\u8907\u6570\u6307\u5B9A\u53EF\uFF09
                --linter <oxlint|biome|eslint>
                --lint-path <lint\u306E\u30B3\u30DE\u30F3\u30C9\u304C\u691C\u67FB\u3059\u308B\u30D1\u30B9\u306E--repo\u304B\u3089\u306E\u76F8\u5BFE\u30D1\u30B9>\uFF08\u8907\u6570\u6307\u5B9A\u53EF\u3001--linter\u3068\u4F75\u7528\uFF09

  tools  registry\u306E\u516C\u958B\u65E5\u6642\u304B\u3089\u63A1\u7528\u3067\u304D\u308B\u5B89\u5B9A\u7248\u306E\u5019\u88DC\u3092\u65B0\u3057\u3044\u7248\u304B\u3089\u8868\u793A\u3057\u307E\u3059
         --published <\u7248\u3092\u30AD\u30FC\u3001\u516C\u958B\u65E5\u6642\u3092\u5024\u3068\u3059\u308BJSON\u30D5\u30A1\u30A4\u30EB> --before <\u5F85\u6A5F\u671F\u9593\u3092\u5F15\u3044\u305F\u65E5\u6642\u3002UTC\u304B\u6642\u5DEE\u4ED8\u304D\u3001\u5F53\u8A72\u65E5\u6642\u3092\u542B\u3080>

  verify  \u5206\u985E\u3092\u5B9F\u884C\u3057\u3001check:affected\u3068check:feedback\u306E\u4E21\u65B9\u3067\u5168quality\u306E\u6210\u529F\u3092\u78BA\u8A8D\u3057\u3066\u3001\u672A\u89B3\u6E2C\u306E\u5165\u529B\u3092JSON\u3067\u8868\u793A\u3057\u307E\u3059\u3002\u30C6\u30B9\u30C8\u306E\u4F9D\u5B58\u8A18\u9332\u3092\u66F4\u65B0\u3057\u307E\u3059
          --codex  commitHook\u304Cfalse\u3067\u306A\u3051\u308C\u3070rein\u306Ecommit\u524D\u5F8C\u306Ehook\u306E\u6709\u52B9\u5316\u3068\u627F\u8A8D\u3082\u78BA\u8A8D\u3057\u307E\u3059

  unread-inputs  Git\u304C\u6301\u3064\u30D5\u30A1\u30A4\u30EB\u3068\u672A\u8FFD\u8DE1\u306E\u30D5\u30A1\u30A4\u30EB\u306E\u3046\u3061\u3001\u3069\u306E\u30C6\u30B9\u30C8\u3082\u8AAD\u307E\u305A\u3001\u8A2D\u5B9A\u306B\u3082\u5F53\u305F\u3089\u306A\u3044\u3082\u306E\u3092JSON\u3067\u8868\u793A\u3057\u307E\u3059\u3002\u30D5\u30A1\u30A4\u30EB\u306F\u5909\u66F4\u3057\u307E\u305B\u3093

\u5C0E\u5165\u524D\u306Bpackage.json\u3068\u540C\u3058\u5834\u6240\u306B.rein.json\u3092\u4F5C\u6210\u3057\u3066\u304F\u3060\u3055\u3044\u3002
${configExample}

\u5171\u901A:
  --repo <\u30D1\u30B9>   Git checkout\u306E\u4E2D\u3067\u3001\u5BFE\u8C61\u306Epackage.json\u304C\u3042\u308B\u30C7\u30A3\u30EC\u30AF\u30C8\u30EA\u306E\u7D76\u5BFE\u30D1\u30B9
  -h, --help      \u3053\u306E\u4E00\u89A7\u3092\u8868\u793A\u3057\u307E\u3059`, repeatable = new Set(["--package", "--tsconfig", "--lint-path"]);
function parseOptions(args) {
  const values = new Map;
  for (let i = 0;i < args.length; i += 1) {
    const key = args[i];
    assert12(key !== void 0 && key !== "", "\u7A7A\u306E\u5F15\u6570\u306F\u6307\u5B9A\u3067\u304D\u307E\u305B\u3093");
    assert12(repeatable.has(key) || !values.has(key), `${key}\u304C\u91CD\u8907\u3057\u3066\u3044\u307E\u3059`);
    const supplied = values.get(key) ?? [];
    values.set(key, supplied);
    if (key === "--update" || key === "--codex")
      supplied.push("true");
    else {
      const nextIsAnotherOption = args[i + 1]?.startsWith("-") === !0;
      supplied.push(nextIsAnotherOption ? "" : args[++i] ?? "");
    }
  }
  return values;
}
function setupOperation(run, ...options) {
  return { run, options };
}
async function setup() {
  const argv = process.argv.slice(2), separator = argv.indexOf("--"), options = separator < 0 ? argv : argv.slice(0, separator);
  if (options.some((arg) => arg === "--help" || arg === "-h")) {
    console.log(usage);
    process.exit(0);
  }
  const [name = "", ...args] = options, values = parseOptions(args), {
    "--repo": [root = ""] = [],
    "--feedback-command": [feedback = ""] = [],
    "--published": [published = ""] = [],
    "--before": [before = ""] = [],
    "--package": packages = [],
    "--tsconfig": tsconfigs = [],
    "--linter": [linter] = [],
    "--lint-path": lintPaths = []
  } = Object.fromEntries(values), operations = {
    inspect: setupOperation((repo) => {
      const { pkg: _pkg, manager: _manager, ...report } = inspect(repo);
      console.log(JSON.stringify(report, null, 2));
    }),
    install: setupOperation((repo) => install(repo, inspectManaged(repo), packages), "--package"),
    apply: setupOperation((repo) => apply(repo, inspectManaged(repo), feedback), "--feedback-command"),
    "apply --update": setupOperation((repo) => update(repo, inspectManaged(repo))),
    "compare-tests": setupOperation((repo) => compareTests(repo, separator < 0 ? [] : argv.slice(separator + 1)), "--"),
    "test-targets": setupOperation((repo) => testTargets(repo, { tsconfigs, linter, lintPaths }, commandRunner("setup.mjs test-targets\u3092\u540C\u3058\u5F15\u6570\u3067\u518D\u5B9F\u884C")), "--tsconfig", "--linter", "--lint-path"),
    tools: setupOperation(() => toolVersions(published, before), "--published", "--before"),
    verify: setupOperation((repo) => verify(repo, values.has("--codex")), "--codex"),
    "unread-inputs": setupOperation(async (repo) => {
      const run = commandRunner("setup.mjs unread-inputs\u3092\u540C\u3058\u5F15\u6570\u3067\u518D\u5B9F\u884C");
      console.log(JSON.stringify(await unreadInputs(repo, run), null, 2));
    })
  }, operation = name === "apply" && values.delete("--update") ? "apply --update" : name, definition = Object.hasOwn(operations, operation) && operations[operation];
  assert12(definition !== !1 && definition !== void 0, "\u64CD\u4F5C\u306Finspect\u30FBinstall\u30FBapply\u30FBcompare-tests\u30FBtest-targets\u30FBunread-inputs\u30FBverify\u30FBtools\u3067\u3059");
  for (const [key, supplied] of values) {
    assert12(key === "--repo" || definition.options.includes(key), `${operation}\u3067\u306F${key}\u3092\u6307\u5B9A\u3067\u304D\u307E\u305B\u3093`);
    assert12(supplied.every((value) => value.trim()), `${key}\u306E\u5024\u304C\u3042\u308A\u307E\u305B\u3093`);
  }
  assert12(isAbsolute5(root), "--repo\u306Bpackage.json\u304C\u3042\u308B\u30C7\u30A3\u30EC\u30AF\u30C8\u30EA\u306E\u7D76\u5BFE\u30D1\u30B9\u304C\u5FC5\u8981\u3067\u3059");
  assert12(separator < 0 || definition.options.includes("--"), `${operation}\u3067\u306F--\u3092\u6307\u5B9A\u3067\u304D\u307E\u305B\u3093`);
  gitRoot(root);
  const repo = realpathSync5(root);
  assert12(existsSync6(join13(repo, "package.json")), "--repo\u306Fpackage.json\u304C\u3042\u308B\u30C7\u30A3\u30EC\u30AF\u30C8\u30EA\u3092\u6307\u5B9A\u3057\u3066\u304F\u3060\u3055\u3044");
  await definition.run(repo);
}
try {
  assert12(versionAtLeast(process.versions.bun, "1.4.5"), `Bun ${"1.4.5"}\u4EE5\u4E0A\u3067\u8D77\u52D5\u3057\u3066\u304F\u3060\u3055\u3044\uFF08\u73FE\u5728: ${process.versions.bun ? `Bun ${process.versions.bun}` : `Node.js ${process.version}`}\uFF09`);
  await setup();
} catch (error) {
  if (!(error instanceof FailureAlreadyReported))
    console.error(`setup-rein\u672A\u5B8C\u4E86: ${errorMessage(error)}`);
  process.exitCode = 1;
}
