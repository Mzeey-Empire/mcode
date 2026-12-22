#!/usr/bin/env bun
/**
 * Runs changed tests and a source's owner tests by name. Unowned sources run at most three direct importing tests.
 * Lists importing tests left to CI in a deferred block.
 * Lints changed files and typechecks affected workspaces, including dependents. CI still owns the full suites.
 *
 * Usage: bun run check:changed [--since <ref>] [--full] [--plan]
 *
 * Without --since it checks staged, unstaged, and untracked files. With --since it adds the branch changes since
 * the merge base with <ref>. With --full it uses Vitest's --changed selection in all affected workspaces.
 * With --plan it prints jobs, test paths, deferred tests, and notes without running checks or building the lint plugin.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

/** Files oxlint checks. */
export const LINTABLE_FILE = /\.(?:[cm]?[jt]sx?)$/;
const TEST_FILE = /\.test\.(?:ts|tsx|mts|cts|js|mjs)$/;
// Match literal specifiers and skip comments and strings outside an import, re-export, or mock.
const IMPORT_PREFIXES = [
  /\bimport\b\s*(?:(?:[\w$*,\s]*\{[^}]*\}|[\w$*,\s]+)\s*from\s*)?/,
  /\bexport\b\s*(?:type\s+)?(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?)\s*from\s*/,
  /\b(?:import|vi\.mock)\s*\(\s*/,
];
const IMPORT_SPECIFIER = new RegExp([
  `(?:${IMPORT_PREFIXES.map((prefix) => prefix.source).join("|")})${/(["'])([^"'\r\n]+)\1/.source}`,
  /\/\/[^\r\n]*|\/\*[\s\S]*?\*\//.source,
  /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`/.source,
].join("|"), "g");
// Edits to these change how every workspace builds or checks, so a scoped run cannot vouch for them.
const SHARED_CONFIG_FILES = new Set([".oxlintrc.json", "bun.lock", "package.json", "tsconfig.base.json", "turbo.json"]);
const AGENT_SCRIPTS_DIR = "scripts/agent/";
const ELECTRON_HARNESS_SCRIPTS_DIR = "scripts/agent/drive";
// Leave room for the executable and flags under the Windows command-line limit.
const MAX_LINT_ARGUMENT_CHARS = 24_000;
// The median source has 2 importing test files; above this limit, importers mostly use the module as setup.
const MAX_UNOWNED_IMPORTERS = 3;
const OXLINT_PLUGIN_DIR = "packages/oxlint-plugin";
const VITEST_FLAGS = ["--passWithNoTests", "--reporter=dot", "--silent=passed-only"];
const EFFECT_COVERAGE_SOURCE = /^(?:apps\/(?:server|web)|apps\/desktop\/src|packages\/(?:providers|shared|agent-model|browser-conformance))\/.*\.(?:tsx?|[cm]?js)$/;
const EFFECT_COVERAGE_POLICY = new Set(["scripts/agent/check-effect-coverage.mjs", "scripts/agent/effect-coverage-allowlist.json"]);

/** Reads `--since <ref>`, `--full`, and `--plan` in any order. */
export function parseCheckArgs(argv) {
  let since = null;
  let full = false;
  let plan = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];
    if (arg === "--since" && since === null && next && !next.startsWith("-")) {
      since = next;
      index += 1;
    } else if (arg === "--full" && !full) {
      full = true;
    } else if (arg === "--plan" && !plan) {
      plan = true;
    } else {
      throw new Error(`Usage: bun run check:changed [--since <ref>] [--full] [--plan] (got: ${argv.join(" ")})`);
    }
  }
  return { since, full, plan };
}

function gitLines(root, args) {
  // Replay fixtures run to megabytes, and the default 1 MiB buffer fails the whole gate with ENOBUFS.
  const output = NodeChildProcess.execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  return output.split("\n").map((line) => line.trim()).filter(Boolean);
}

/** Changed repository-relative paths, including deleted ones, which can still break a dependent's types. */
export function gitChangedFiles(root, since) {
  // Keep both paths when a move crosses a scanner or workspace boundary.
  const committed = since ? gitLines(root, ["diff", "--no-renames", "--name-only", `${since}...HEAD`]) : [];
  const staged = gitLines(root, ["diff", "--cached", "--no-renames", "--name-only"]);
  const unstaged = gitLines(root, ["ls-files", "--other", "--modified", "--exclude-standard"]);
  return [...new Set([...committed, ...staged, ...unstaged])].sort();
}

/** Removed source lines from committed branch changes and staged or unstaged edits. */
export function gitRemovedLines(root, file, since) {
  const revisions = since ? [`${since}...HEAD`, "HEAD"] : ["HEAD"];
  return revisions.flatMap((revision) => {
    const paths = [file];
    // A destination-only pathspec makes Git treat a rename as an added file.
    const changes = NodeChildProcess.execFileSync("git", ["diff", "--name-status", "-z", "-M", revision], {
      cwd: root, encoding: "utf8",
    }).split("\0");
    for (let index = 0; index < changes.length - 1;) {
      const status = changes[index++];
      const oldPath = changes[index++];
      if (status.startsWith("R")) {
        const newPath = changes[index++];
        if (newPath === file) paths.push(oldPath);
      }
    }
    return gitLines(root, [
      "diff", "--no-ext-diff", "--no-textconv", "--unified=0", "-M", revision, "--", ...paths,
    ]);
  }).filter((line) => line.startsWith("-") && !line.startsWith("---")).join("\n");
}

/** The workspace patterns of a root manifest, whether "workspaces" is an array or the object form that carries a catalog. */
export function workspacePatterns(manifest) {
  const workspaces = manifest.workspaces ?? [];
  return Array.isArray(workspaces) ? workspaces : (workspaces.packages ?? []);
}

function workspaceDirectories(root, patterns) {
  return patterns.flatMap((pattern) => {
    if (!pattern.endsWith("/*")) return [pattern];
    const parent = pattern.slice(0, -2);
    return NodeFS.readdirSync(NodePath.join(root, parent), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `${parent}/${entry.name}`);
  });
}

/** Every workspace with its package name, scripts, and the workspace packages it depends on. */
export function readWorkspaces(root) {
  const rootManifest = JSON.parse(NodeFS.readFileSync(NodePath.join(root, "package.json"), "utf8"));
  return workspaceDirectories(root, workspacePatterns(rootManifest))
    .filter((dir) => NodeFS.existsSync(NodePath.join(root, dir, "package.json")))
    .map((dir) => {
      const manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(root, dir, "package.json"), "utf8"));
      const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
      return { dir, name: manifest.name, scripts: manifest.scripts ?? {}, dependsOn: Object.keys(dependencies) };
    });
}

/** The workspace that owns `file`, or null for files outside every workspace. */
export function workspaceOf(file, workspaces) {
  return workspaces.find((workspace) => file.startsWith(`${workspace.dir}/`)) ?? null;
}

/** The touched workspaces plus every workspace that depends on one of them, directly or transitively. */
export function affectedWorkspaces(touchedNames, workspaces) {
  const affected = new Set(touchedNames);
  let grew = true;
  while (grew) {
    grew = false;
    for (const workspace of workspaces) {
      if (affected.has(workspace.name)) continue;
      if (!workspace.dependsOn.some((name) => affected.has(name))) continue;
      affected.add(workspace.name);
      grew = true;
    }
  }
  return workspaces.filter((workspace) => affected.has(workspace.name));
}

/** Matches test scripts that receive file paths appended to the Vitest CLI. */
export const TAKES_FILE_ARGUMENTS = /\bvitest(?:\.mjs)?\s+run\s*$/;

function fullTestJob(dir, since) {
  const changed = since ? `--changed=${since}` : "--changed";
  return {
    label: `test ${dir}`,
    cwd: dir,
    args: ["run", "test", "--", changed, ...VITEST_FLAGS],
  };
}

function listWorkspaceFiles(root, dir) {
  const output = NodeChildProcess.execFileSync(
    "git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", dir],
    { cwd: root, encoding: "utf8" },
  );
  return [...new Set(output.split("\0").filter(Boolean))];
}

function stem(file) {
  return NodePath.basename(file, NodePath.extname(file));
}

function namedTests(tests, sourceStem) {
  return tests.filter((test) => {
    const testStem = NodePath.basename(test).replace(TEST_FILE, "");
    return testStem === sourceStem || testStem.startsWith(`${sourceStem}-`);
  });
}

function withoutExtension(path) {
  return path.replace(/\.(?:[cm]?[jt]sx?)$/, "");
}

/**
 * The repository-relative module path a specifier names, without extension, or null when it points outside the
 * workspace. Resolving the path instead of comparing basenames keeps a change to one `types.ts` from selecting every
 * test that imports some other `types` module. `@/` mirrors the `@/*` -> `./src/*` alias in apps/web/tsconfig.json.
 */
function resolveSpecifier(importer, specifier, dir) {
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    return withoutExtension(NodePath.posix.join(NodePath.posix.dirname(importer), specifier));
  }
  if (specifier.startsWith("@/")) return withoutExtension(`${dir}/src/${specifier.slice(2)}`);
  return null;
}

/** Maps each source to the files that import it; a source named `index` is also reached through its folder. */
function filesByImport(files, sources, dir, readFile) {
  const sourceByModule = new Map();
  for (const source of sources) {
    const module = withoutExtension(source);
    sourceByModule.set(module, source);
    if (NodePath.posix.basename(module) === "index") sourceByModule.set(NodePath.posix.dirname(module), source);
  }
  const matches = new Map();
  for (const file of files) {
    for (const [, , specifier] of readFile(file).matchAll(IMPORT_SPECIFIER)) {
      if (!specifier) continue;
      const source = sourceByModule.get(resolveSpecifier(file, specifier, dir));
      if (!source) continue;
      if (!matches.has(source)) matches.set(source, new Set());
      matches.get(source).add(file);
    }
  }
  return matches;
}

function selectDirectTests({ files, dir, exists, listFiles, readFile, notes, deferred }) {
  const selected = files.filter((file) => TEST_FILE.test(file) && exists(file));
  const sources = files.filter((file) => LINTABLE_FILE.test(file) && !TEST_FILE.test(file));
  if (sources.length === 0) return selected.sort();

  const index = listFiles(dir).filter((file) => LINTABLE_FILE.test(file) && exists(file));
  const tests = index.filter((file) => TEST_FILE.test(file));
  const testImports = filesByImport(tests, sources, dir, readFile);
  for (const source of sources) {
    const owners = namedTests(tests, stem(source));
    const importers = [...(testImports.get(source) ?? [])];
    if (owners.length > 0) {
      selected.push(...owners);
    } else if (importers.length <= MAX_UNOWNED_IMPORTERS) {
      selected.push(...importers);
      if (importers.length === 0) notes.push(`no direct tests for ${source}`);
    }
  }
  const selectedSet = new Set(selected);
  for (const source of sources) {
    const count = [...(testImports.get(source) ?? [])].filter((test) => !selectedSet.has(test)).length;
    if (count > 0) deferred.push({ source, tests: count });
  }
  return [...selectedSet].sort();
}

function directTestJobs(dir, tests) {
  const jobs = [];
  let paths = [];
  let chars = 0;
  function addJob() {
    jobs.push({
      label: `test ${dir} (${paths.length} ${paths.length === 1 ? "file" : "files"})`,
      cwd: dir,
      args: ["run", "test", "--", ...VITEST_FLAGS, ...paths],
    });
  }
  for (const test of tests) {
    const path = test.slice(dir.length + 1);
    if (paths.length > 0 && chars + 1 + path.length > MAX_LINT_ARGUMENT_CHARS) {
      addJob();
      paths = [];
      chars = 0;
    }
    chars += paths.length > 0 ? 1 + path.length : path.length;
    paths.push(path);
  }
  if (paths.length > 0) addJob();
  return jobs;
}

/** Lints the given files in batches that fit the Windows command line. */
export function lintJobs(lintFiles) {
  const batches = [];
  let paths = [];
  let chars = 0;
  for (const file of lintFiles) {
    if (paths.length > 0 && chars + 1 + file.length > MAX_LINT_ARGUMENT_CHARS) {
      batches.push(paths);
      paths = [];
      chars = 0;
    }
    chars += paths.length > 0 ? 1 + file.length : file.length;
    paths.push(file);
  }
  if (paths.length > 0) batches.push(paths);
  return batches.map((batch, index) => ({
    label: `lint ${batch.length} file${batch.length === 1 ? "" : "s"}${batches.length > 1 ? ` (batch ${index + 1}/${batches.length})` : ""}`,
    cwd: ".",
    args: ["x", "oxlint", ...batch],
  }));
}

/** Selects matching agent script tests and the full suite for any Electron harness change. */
export function agentTestFiles(files, exists, listFiles = (dir) => listWorkspaceFiles(process.cwd(), dir)) {
  const tests = new Set();
  const scripts = files.map((file) => file === "scripts/agent/effect-coverage-allowlist.json"
    ? "scripts/agent/check-effect-coverage.mjs"
    : file);
  for (const file of scripts) {
    if (!file.endsWith(".mjs")) continue;
    const testName = `${NodePath.basename(file, ".mjs")}.test.mjs`;
    if (file.startsWith(AGENT_SCRIPTS_DIR)) {
      tests.add(file.endsWith(".test.mjs") ? file : `${AGENT_SCRIPTS_DIR}__tests__/${testName}`);
    }
  }
  if (files.some((file) => NodePath.posix.dirname(file) === ELECTRON_HARNESS_SCRIPTS_DIR)) {
    for (const file of listFiles(ELECTRON_HARNESS_SCRIPTS_DIR)) {
      if (NodePath.posix.dirname(file) === ELECTRON_HARNESS_SCRIPTS_DIR && file.endsWith(".test.mjs")) {
        tests.add(file);
      }
    }
  }
  return [...tests].filter(exists).sort();
}

function isProductFile(file) {
  return !/(?:^|\/)(?:__tests__|e2e|docs|\.agents|scripts)(?:\/|$)|\.(?:test|spec|e2e)\.|\.(?:md|mdx)$/.test(file);
}

function grepHead(root, args) {
  const result = NodeChildProcess.spawnSync("git", ["grep", ...args], {
    cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && result.status !== 1) throw new Error(result.stderr);
  return result.stdout;
}

function resolvePackageExport(workspace, subpath) {
  for (const [key, target] of Object.entries(workspace.exports ?? {})) {
    if (typeof target !== "string") continue;
    const [prefix, suffix = ""] = key.split("*");
    const matchesWildcard = key.includes("*") && subpath.startsWith(prefix) && subpath.endsWith(suffix);
    if (key !== subpath && !matchesWildcard) continue;
    const matched = subpath.slice(prefix.length, subpath.length - suffix.length);
    return withoutExtension(NodePath.posix.join(workspace.dir, target.replace("*", matched)));
  }
  return null;
}

function resolveProductSpecifier(file, specifier, packages) {
  if (specifier.startsWith(".")) {
    return withoutExtension(NodePath.posix.join(NodePath.posix.dirname(file), specifier));
  }
  if (file.startsWith("apps/web/src/") && specifier.startsWith("@/")) {
    return withoutExtension(`apps/web/src/${specifier.slice(2)}`);
  }
  const workspace = packages.find(({ name }) => specifier === name || specifier.startsWith(`${name}/`));
  if (!workspace) return null;
  const subpath = specifier === workspace.name ? "." : `.${specifier.slice(workspace.name.length)}`;
  return resolvePackageExport(workspace, subpath);
}

function readHeadContents(root, paths) {
  const contents = new Map();
  const output = grepHead(root, ["-z", "--no-line-number", "-e", "", "HEAD", "--", ...paths]);
  for (const line of output.split("\n")) {
    const separator = line.indexOf("\0");
    if (separator < 0) continue;
    const file = line.slice("HEAD:".length, separator);
    contents.set(file, (contents.get(file) ?? "") + line.slice(separator + 1) + "\n");
  }
  return contents;
}

function hasDesktopImporter(root, productFiles) {
  if (!root) return false;
  const sources = productFiles.filter((file) => /^(?:apps\/web\/src|packages\/[^/]+)\//.test(file));
  if (sources.length === 0) return false;
  const candidates = grepHead(root, ["-z", "-l", "-E", "desktopBridge|isElectron", "HEAD", "--", "apps", "packages"])
    .split("\0").filter(Boolean).map((file) => file.slice("HEAD:".length))
    .filter((file) => LINTABLE_FILE.test(file) && isProductFile(file));
  if (candidates.length === 0) return false;

  // Read the same committed snapshot as the importer search, including package export targets.
  const contents = readHeadContents(root, [...candidates, ":(glob)packages/*/package.json"]);
  const packages = [...contents].filter(([file]) => file.endsWith("/package.json"))
    .map(([file, content]) => ({ dir: NodePath.posix.dirname(file), ...JSON.parse(content) }));
  const modules = new Set(sources.flatMap((file) => {
    const module = withoutExtension(file);
    return NodePath.posix.basename(module) === "index" ? [module, NodePath.posix.dirname(module)] : [module];
  }));
  for (const file of candidates) {
    for (const [, , specifier] of contents.get(file).matchAll(IMPORT_SPECIFIER)) {
      if (!specifier) continue;
      const module = resolveProductSpecifier(file, specifier, packages);
      if (modules.has(module)) return true;
    }
  }
  return false;
}

/** Selects app verification skills, including direct desktop importers at HEAD when a repository root is supplied. */
export function selectVerificationSkills(changedFiles, readFile, readRemovedLines = () => "", root) {
  const productFiles = changedFiles.filter(isProductFile);
  const api = productFiles.some((file) => (
    /^(?:apps\/server|packages\/(?:contracts|providers|thread-orchestration|agent-model|shared))\//.test(file)
  ));
  const webFiles = productFiles.filter((file) => file.startsWith("apps/web/src/"));
  const desktop = productFiles.some((file) => file.startsWith("apps/desktop/"))
    || webFiles.some((file) => (
      file.startsWith("apps/web/src/features/preview/")
      || /desktopBridge|isElectron/.test(readFile(file) ?? "")
    ))
    || productFiles.some((file) => /desktopBridge|isElectron/.test(readRemovedLines(file)))
    || hasDesktopImporter(root, productFiles);
  const integrated = productFiles.some((file) => /^packages\/(?:contracts|providers)\//.test(file));
  const skills = [];
  if (api) skills.push("verify-mcode-api");
  if (webFiles.length > 0) skills.push("verify-mcode-web");
  if (desktop) skills.push("verify-mcode-desktop");
  if (integrated || skills.length >= 2) skills.push("verify-mcode");
  return skills;
}

function serverBlockingJobs(files) {
  const changed = files.some((file) => (
    file.startsWith("apps/server/")
    || file.startsWith("packages/")
    || file.startsWith("scripts/agent/server-blocking/")
    || file === "scripts/agent/check-server-blocking.mjs"
    || /(?:^|\/)tsconfig(?:\.[^/]+)?\.json$/.test(file)
  ));
  if (!changed) return [];
  return [{ label: "server blocking-call budget", cwd: ".", args: ["run", "check:server-blocking"] }];
}

function effectCoverageJobs(files) {
  // A caller edit or deletion can invalidate ownership in an unchanged helper, so rescan every area.
  return files.some((file) => EFFECT_COVERAGE_SOURCE.test(file) || EFFECT_COVERAGE_POLICY.has(file))
    ? [{ label: "Effect coverage", cwd: ".", args: ["run", "check:effect-coverage"] }]
    : [];
}

/**
 * The checks the changed files call for. `exists` reports whether a repository-relative path is on disk, so deleted
 * files still select their workspace but never reach the linter. `listFiles` and `readFile` use repository-relative paths.
 */
export function planChecks({
  root, files, workspaces, since, full = false, exists,
  listFiles = (dir) => listWorkspaceFiles(root, dir),
  readFile = (file) => NodeFS.readFileSync(NodePath.join(root, file), "utf8"),
}) {
  const touched = new Map();
  for (const file of files) {
    const workspace = workspaceOf(file, workspaces);
    if (!workspace) continue;
    if (!touched.has(workspace.name)) touched.set(workspace.name, []);
    touched.get(workspace.name).push(file);
  }
  const affected = affectedWorkspaces(touched.keys(), workspaces);
  const notes = [];
  const deferred = [];
  const jobs = [
    ...affected
      .filter((workspace) => workspace.scripts.test)
      .flatMap(({ dir, name, scripts }) => {
        if (full) return [fullTestJob(dir, since)];
        if (!touched.has(name) || !TAKES_FILE_ARGUMENTS.test(scripts.test)) return [];
        const tests = selectDirectTests({ files: touched.get(name), dir, exists, listFiles, readFile, notes, deferred });
        return directTestJobs(dir, tests);
      }),
    ...affected
      .filter((workspace) => workspace.scripts.typecheck)
      .map((workspace) => ({ label: `typecheck ${workspace.dir}`, cwd: workspace.dir, args: ["run", "typecheck"] })),
  ];
  const lintFiles = files.filter((file) => LINTABLE_FILE.test(file) && exists(file));
  jobs.push(...lintJobs(lintFiles));
  jobs.push(...effectCoverageJobs(files));
  const agentTests = agentTestFiles(files, exists, listFiles);
  if (agentTests.length > 0) {
    jobs.push({ label: `agent script tests (${agentTests.length})`, cwd: ".", args: ["scripts/agent/test-scripts.mjs", ...agentTests] });
  }
  jobs.push(...serverBlockingJobs(files));
  const sharedConfig = files.filter((file) => SHARED_CONFIG_FILES.has(file) || file.startsWith(`${OXLINT_PLUGIN_DIR}/`));
  if (sharedConfig.length > 0) {
    notes.push(`Shared config changed (${sharedConfig.join(", ")}): scoped checks cannot vouch for it. CI runs the full lint, typecheck, and test suites for it.`);
  }
  return { jobs, notes, deferred: deferred.sort((a, b) => a.source.localeCompare(b.source)) };
}

function newestModifiedTime(dir) {
  let newest = 0;
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    newest = Math.max(newest, NodeFS.statSync(NodePath.join(entry.parentPath, entry.name)).mtimeMs);
  }
  return newest;
}

/** The lint rules load from the plugin's built bundle, so rebuild it only when its source is newer. */
export function ensureLintPluginBuilt(root) {
  const bundle = NodePath.join(root, OXLINT_PLUGIN_DIR, "dist", "index.mjs");
  const source = NodePath.join(root, OXLINT_PLUGIN_DIR, "src");
  if (NodeFS.existsSync(bundle) && NodeFS.statSync(bundle).mtimeMs >= newestModifiedTime(source)) return;
  NodeChildProcess.execFileSync(process.execPath, ["run", "--cwd", OXLINT_PLUGIN_DIR, "build"], { cwd: root, stdio: "inherit" });
}

function runJob(root, job) {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(process.execPath, job.args, { cwd: NodePath.join(root, job.cwd) });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("error", (error) => resolve({ job, code: 1, output: String(error), seconds: 0 }));
    child.on("close", (code) => resolve({ job, code: code ?? 1, output, seconds: (Date.now() - started) / 1000 }));
  });
}

/** One line for a finished check: its outcome, and for tests the summary or that no test imports the change. */
export function summarize({ job, code, output, seconds }) {
  const status = code === 0 ? "PASS" : "FAIL";
  const testSummary = output.match(/^\s*Tests\s+(.+)$/m)?.[1]?.trim();
  const detail = /No test files found/.test(output) ? "no affected tests" : (testSummary ?? "");
  return `${status}  ${job.label}  (${seconds.toFixed(1)}s)${detail ? `  ${detail}` : ""}`;
}

/** Prints the deferred-to-CI block and the notes that close every report. */
function printDeferredAndNotes(deferred, notes) {
  if (deferred.length > 0) {
    console.log("Deferred to CI (it runs the full suite):");
    for (const { source, tests } of deferred) console.log(`  ${source}: ${tests} importing test file${tests === 1 ? "" : "s"}`);
  }
  for (const note of notes) console.log(`\nNOTE  ${note}`);
}

/** Prints each planned job label with the test paths it would run, for --plan. */
function printPlannedJobs(jobs) {
  for (const job of jobs) {
    console.log(job.label);
    let paths = [];
    if (job.label.startsWith("test ")) paths = job.args.slice(3);
    else if (job.args[0] === "scripts/agent/test-scripts.mjs") paths = job.args.slice(1);
    for (const path of paths.filter((arg) => !arg.startsWith("-"))) console.log(`  ${path}`);
  }
}

/** Runs non-test jobs together, then test jobs one at a time, printing each result line. */
async function runPlannedJobs(root, jobs) {
  async function runAndSummarize(job) {
    const result = await runJob(root, job);
    console.log(summarize(result));
    return result;
  }
  const isTest = (job) => job.label.startsWith("test ");
  const results = await Promise.all(jobs.filter((job) => !isTest(job)).map(runAndSummarize));
  for (const job of jobs.filter(isTest)) {
    results.push(await runAndSummarize(job));
  }
  return results;
}

async function main() {
  const root = NodePath.resolve(gitLines(process.cwd(), ["rev-parse", "--show-toplevel"])[0]);
  const { since, full, plan } = parseCheckArgs(process.argv.slice(2));
  const files = gitChangedFiles(root, since);
  if (files.length === 0) {
    console.log("No changed files.");
    return;
  }
  const exists = (file) => NodeFS.existsSync(NodePath.join(root, file));
  const { jobs, notes, deferred } = planChecks({ root, files, workspaces: readWorkspaces(root), since, full, exists });
  const verificationSkills = selectVerificationSkills(files, (file) => (
    exists(file) ? NodeFS.readFileSync(NodePath.join(root, file), "utf8") : null
  ), (file) => gitRemovedLines(root, file, since), root);
  if (verificationSkills.length > 0) {
    notes.push(`Verify with: ${verificationSkills.join(", ")}. Then run the handoff-mcode skill so the user can drive the change.`);
  }
  console.log(`${files.length} changed file${files.length === 1 ? "" : "s"}; ${plan ? "planned" : "running"}: ${jobs.map((job) => job.label).join(", ")}`);
  if (plan) {
    printPlannedJobs(jobs);
    printDeferredAndNotes(deferred, notes);
    return;
  }
  if (jobs.some((job) => job.label.startsWith("lint"))) ensureLintPluginBuilt(root);
  const results = await runPlannedJobs(root, jobs);
  for (const failed of results.filter((result) => result.code !== 0)) {
    console.log(`\n---- ${failed.job.label} ----\n${failed.output.trimEnd()}`);
  }
  printDeferredAndNotes(deferred, notes);
  process.exitCode = results.some((result) => result.code !== 0) ? 1 : 0;
}

const invokedScript = process.argv[1] ? NodePath.resolve(process.argv[1]) : null;
if (invokedScript === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url))) {
  await main();
}
