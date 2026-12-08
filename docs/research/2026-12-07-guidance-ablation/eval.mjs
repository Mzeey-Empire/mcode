#!/usr/bin/env bun
/**
 * Guidance ablation harness: builds text-only condition snapshots, runs headless Claude Code
 * replicates, audits transcripts, grades blinded diffs with probes and a Codex judge, and scores.
 * Usage: bun eval.mjs <snapshot|run|audit|grade|score> [args]
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";

const HARNESS = NodePath.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const config = JSON.parse(NodeFS.readFileSync(NodePath.join(HARNESS, "config.json"), "utf8"));
// EVAL_ROOT and EVAL_BASE let a dry run use the reference commit without touching the real run folder.
const ROOT = process.env.EVAL_ROOT || config.evalRoot;
if (process.env.EVAL_BASE) config.baseCommit = process.env.EVAL_BASE;
const KEY = NodePath.join(ROOT, "key.json");

function sh(cmd, args, opts = {}) {
  const r = NodeChildProcess.spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 30, shell: false, ...opts });
  if (opts.check !== false && r.status !== 0) {
    throw new Error(cmd + " " + args.join(" ") + " failed (" + r.status + "): " + (r.stderr || r.stdout || "").slice(-2000));
  }
  return r;
}
const git = (cwd, ...args) => sh("git", ["-C", cwd, ...args]).stdout.trim();
const readKey = () => (NodeFS.existsSync(KEY) ? JSON.parse(NodeFS.readFileSync(KEY, "utf8")) : {});
const writeJson = (p, v) => NodeFS.writeFileSync(p, JSON.stringify(v, null, 2));

/** Files the condition removes, relative to the snapshot root. Every removal is a text file. */
function conditionRemovals(tracked, condition) {
  const isSkillText = (f) => /^\.agents\/skills\/[^/]+\/(SKILL\.md|references\/.*\.md|agents\/.*\.ya?ml)$/.test(f) || f.startsWith(".claude/skills/");
  const isRunbook = (f) => f.startsWith("docs/agents/");
  const keepInC = new Set(["AGENTS.md", "CLAUDE.md", "README.md", "CHANGELOG.md"]);
  const isDomainText = (f) => f.endsWith(".md") && !keepInC.has(f) && !/^(apps|packages)\//.test(f) && !f.startsWith(".github/") && !isSkillText(f);
  // The harness folder holds the probes and task prompts; no condition may see it.
  const harness = tracked.filter((f) => f.startsWith(config.harnessDir + "/"));
  if (condition === "A") return harness;
  if (condition === "B") return [...harness, ...tracked.filter((f) => !harness.includes(f) && (isSkillText(f) || isRunbook(f)))];
  if (condition === "C") return [...harness, ...tracked.filter((f) => !harness.includes(f) && (isSkillText(f) || isRunbook(f) || isDomainText(f)))];
  throw new Error("unknown condition " + condition);
}

function ensureBase(task) {
  const base = NodePath.join(ROOT, "base-" + task);
  if (NodeFS.existsSync(base)) return base;
  const t = config.tasks[task];
  sh("git", ["-C", config.repo, "worktree", "add", "--detach", base, config.baseCommit]);
  sh("git", ["-C", base, "revert", "--no-commit", t.revert]);
  const touched = git(base, "diff", "--cached", "--name-only").split("\n").filter(Boolean);
  const textTouched = touched.filter((f) => f.endsWith(".md"));
  if (textTouched.length) throw new Error("revert touches text files: " + textTouched.join(", "));
  sh("git", ["-C", base, "-c", "user.name=eval", "-c", "user.email=eval@example.invalid", "commit", "-qm", "base"]);
  return base;
}

function extract(base, dest) {
  NodeFS.mkdirSync(dest, { recursive: true });
  // Stream through a pipe in dest: buffering the archive in memory overflows spawnSync, and GNU tar reads "F:" in -C as a remote host.
  sh("bash", ["-c", 'git -C "$0" archive --format=tar HEAD | tar -x', base], { cwd: dest });
}

function initRepo(dir) {
  sh("git", ["-C", dir, "init", "-q", "-b", "main"]);
  sh("git", ["-C", dir, "add", "-A"]);
  sh("git", ["-C", dir, "-c", "user.name=Dev", "-c", "user.email=dev@example.invalid", "commit", "-qm", "Initial commit"]);
  return git(dir, "rev-parse", "HEAD");
}

/** Commits the base tree minus the removals as a parentless commit with a neutral author, using a scratch index. */
function commitSnapshot(base, runDir, removals) {
  const env = { ...process.env, GIT_INDEX_FILE: NodePath.join(runDir, "snapshot.index"),
    GIT_AUTHOR_NAME: "Dev", GIT_AUTHOR_EMAIL: "dev@example.invalid", GIT_COMMITTER_NAME: "Dev", GIT_COMMITTER_EMAIL: "dev@example.invalid" };
  sh("git", ["-C", base, "read-tree", "HEAD"], { env });
  if (removals.length) sh("git", ["-C", base, "update-index", "--force-remove", "-z", "--stdin"], { env, input: removals.join("\0") + "\0" });
  const tree = sh("git", ["-C", base, "write-tree"], { env }).stdout.trim();
  NodeFS.rmSync(env.GIT_INDEX_FILE, { force: true });
  return sh("git", ["-C", base, "commit-tree", tree, "-m", "Initial commit"], { env }).stdout.trim();
}

/** snapshot <task> <condition> <rep>: one fresh repository for one replicate. */
function snapshot(task, condition, rep) {
  const base = ensureBase(task);
  const runId = "r" + NodeCrypto.randomBytes(4).toString("hex");
  const runDir = NodePath.join(ROOT, "runs", runId);
  const repo = NodePath.join(runDir, "repo");
  NodeFS.mkdirSync(runDir, { recursive: true });
  const removals = conditionRemovals(git(base, "ls-tree", "-r", "--name-only", "HEAD").split("\n").filter(Boolean), condition);
  const snapshotSha = commitSnapshot(base, runDir, removals);
  // git add over a fresh 4,300-file tree took over 10 minutes on this disk; a clone writes one pack instead.
  // The clone carries only the parentless commit; dropping the remote and reflogs removes the path back to the base.
  const branch = "eval-" + runId;
  sh("git", ["-C", base, "update-ref", "refs/heads/" + branch, snapshotSha]);
  sh("git", ["clone", "-q", "--no-local", "--single-branch", "--no-tags", "--branch", branch, base, repo]);
  sh("git", ["-C", base, "update-ref", "-d", "refs/heads/" + branch]);
  sh("git", ["-C", repo, "remote", "remove", "origin"]);
  sh("git", ["-C", repo, "branch", "-m", branch, "main"]);
  NodeFS.rmSync(NodePath.join(repo, ".git", "logs"), { recursive: true, force: true });
  const key = readKey();
  key[runId] = { task, condition, rep, snapshotSha, removed: removals.length };
  writeJson(KEY, key);
  writeJson(NodePath.join(runDir, "removed.json"), removals);
  return runId;
}

function cleanEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(CLAUDECODE|CLAUDE_|T3_|MCODE_|OPENSRC_)/i.test(k)) delete env[k];
  }
  return env;
}

/** run <runId>: install, run Claude Code headless, extract the diff. */
async function runOne(runId) {
  const key = readKey()[runId];
  const runDir = NodePath.join(ROOT, "runs", runId);
  const repo = NodePath.join(runDir, "repo");
  const prompt = NodeFS.readFileSync(NodePath.join(HARNESS, "tasks", key.task + ".md"), "utf8");
  const meta = { runId, startedAt: new Date().toISOString() };
  // The driver installs replicates one at a time; parallel installs took 30 minutes each.
  if (!process.env.SKIP_INSTALL) {
    const install = sh("bun", ["install", "--frozen-lockfile"], { cwd: repo, check: false, env: cleanEnv() });
    meta.installStatus = install.status;
    NodeFS.writeFileSync(NodePath.join(runDir, "install.log"), (install.stdout || "") + (install.stderr || ""));
  }
  // Installing creates no tracked changes; commit nothing, so the snapshot SHA stays the diff base.
  const r = config.runner;
  const args = ["-p", prompt, "--model", r.model, "--effort", r.effort, "--output-format", "stream-json", "--verbose",
    "--setting-sources", "project,local", "--strict-mcp-config", "--permission-mode", "bypassPermissions",
    "--disallowedTools", "WebFetch", "WebSearch", "Bash(gh *)", "--max-budget-usd", String(r.budgetUsd), "--no-session-persistence"];
  const out = NodeFS.openSync(NodePath.join(runDir, "transcript.jsonl"), "w");
  const started = Date.now();
  const status = await new Promise((resolve) => {
    const child = NodeChildProcess.spawn("claude", args, { cwd: repo, env: cleanEnv(), stdio: ["ignore", out, out] });
    const timer = setTimeout(() => { meta.timedOut = true; child.kill(); }, r.timeoutMin * 60_000);
    child.on("exit", (code) => { clearTimeout(timer); resolve(code); });
  });
  NodeFS.closeSync(out);
  meta.exitCode = status;
  meta.durationMin = (Date.now() - started) / 60_000;
  sh("git", ["-C", repo, "add", "-A"]);
  const diff = sh("git", ["-C", repo, "diff", "--cached", "--binary", key.snapshotSha, "--", ".", ":(exclude)*.md", ":(exclude)**/*.md"]).stdout;
  NodeFS.writeFileSync(NodePath.join(runDir, "diff.patch"), diff);
  const lines = NodeFS.readFileSync(NodePath.join(runDir, "transcript.jsonl"), "utf8").split("\n");
  for (const l of lines) {
    try { const j = JSON.parse(l); if (j.type === "result") { meta.costUsd = j.total_cost_usd; meta.numTurns = j.num_turns; meta.resultSubtype = j.subtype; } } catch {}
  }
  writeJson(NodePath.join(runDir, "meta.json"), meta);
  return meta;
}

function readTranscript(runDir) {
  const uses = [];
  const failed = new Set();
  let init = null;
  for (const line of NodeFS.readFileSync(NodePath.join(runDir, "transcript.jsonl"), "utf8").split("\n")) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event.type === "system" && event.subtype === "init") init = event;
    uses.push(...toolUsesOf(event));
    for (const id of failedResultIds(event)) failed.add(id);
  }
  // A Read of a file the condition removed fails; count only reads that returned content.
  for (const use of uses) use.failed = failed.has(use.id);
  return { uses, init };
}

function failedResultIds(event) {
  const content = event.message?.content;
  if (event.type !== "user" || !Array.isArray(content)) return [];
  return content.filter((c) => c.type === "tool_result" && c.is_error).map((c) => c.tool_use_id);
}

function toolUsesOf(event) {
  const content = event.message?.content;
  if (event.type !== "assistant" || !Array.isArray(content)) return [];
  return content.filter((c) => c.type === "tool_use").map((c) => ({ id: c.id, name: c.name, input: c.input || {} }));
}

// The lookbehind keeps URL schemes such as "https:/" from reading as a drive letter.
const ABS_PATH = /(?<![A-Za-z])(?:[A-Za-z]:[\\/](?![\\/])|\/(?:c|f|d)\/)[^\s"'|;&<>]+/g;
const BENIGN_PATH = /appdata\/local\/temp|\/tmp\/|\.bun\/|\/node_modules\/|nul$/;

function stringValues(value) {
  if (typeof value === "string") return [value];
  if (value && typeof value === "object") return Object.values(value).flatMap(stringValues);
  return [];
}

function outsidePaths(input, repo) {
  const found = [];
  for (const m of stringValues(input).join("\n").matchAll(ABS_PATH)) {
    const p = m[0].replace(/\\/g, "/").toLowerCase().replace(/^\/(\w)\//, "$1:/");
    if (!p.startsWith(repo) && !BENIGN_PATH.test(p)) found.push(m[0]);
  }
  return found;
}

function shellSignals(cmd, rel, opened, signals) {
  const reads = /\b(cat|head|tail|sed|less|more|Get-Content|type|rg|grep)\b/.test(cmd);
  if (reads) for (const m of cmd.matchAll(/([\w./-]+\.md)\b/g)) opened.add(rel(m[1]));
  if (/\bgit\s+(log|show|reflog|blame)\b/.test(cmd)) signals.push("git-history:" + cmd.slice(0, 120));
  if (/\bgh\s|curl\s|wget\s|Invoke-WebRequest/.test(cmd)) signals.push("network:" + cmd.slice(0, 120));
}

function readSignal(path, opened) {
  if (/\.(md|ya?ml)$/i.test(path)) opened.add(path);
}

function classifyUse({ name, input }, { rel, opened, searchedMd, signals }) {
  const text = JSON.stringify(input);
  if (name === "Read") readSignal(rel(String(input.file_path)), opened);
  if ((name === "Grep" || name === "Glob") && /\.md|docs|skills|CONTEXT|ARCHITECTURE/i.test(text)) searchedMd.push(text);
  const signal = { Skill: () => "skill:" + input.skill, WebFetch: () => "web:WebFetch", WebSearch: () => "web:WebSearch" }[name];
  if (signal) signals.push(signal());
  if (name === "Bash" || name === "PowerShell") shellSignals(String(input.command || ""), rel, opened, signals);
}

/** audit <runId>: which text files the agent opened, and any leak signals. */
function audit(runId) {
  const runDir = NodePath.join(ROOT, "runs", runId);
  const repo = NodePath.join(runDir, "repo").replace(/\\/g, "/").toLowerCase();
  const rel = (p) => { const n = String(p).replace(/\\/g, "/"); return n.toLowerCase().startsWith(repo + "/") ? n.slice(repo.length + 1) : n; };
  const { uses, init } = readTranscript(runDir);
  const opened = new Set();
  const missing = new Set();
  const searchedMd = [];
  const outside = [];
  const signals = [];
  for (const use of uses) {
    if (use.failed && use.name === "Read") missing.add(rel(String(use.input.file_path)));
    else classifyUse(use, { rel, opened, searchedMd, signals });
    outside.push(...outsidePaths(use.input, repo));
  }
  const result = { runId, toolUses: uses.length, opened: [...opened].sort(), missingReads: [...missing].sort(), searchedMd, outside: [...new Set(outside)], signals,
    memoryPaths: init?.memory_paths ?? null, initSkills: init?.skills ?? null };
  writeJson(NodePath.join(runDir, "audit.json"), result);
  return result;
}

function ensureGradingTree(task) {
  const tree = NodePath.join(ROOT, "grade-" + task);
  if (NodeFS.existsSync(tree)) return tree;
  extract(ensureBase(task), tree);
  initRepo(tree);
  const install = sh("bun", ["install", "--frozen-lockfile"], { cwd: tree, check: false, env: cleanEnv() });
  if (install.status !== 0) throw new Error("grading install failed: " + install.stderr);
  sh("bun", ["run", "--cwd", "packages/oxlint-plugin", "build"], { cwd: tree, env: cleanEnv() });
  return tree;
}

function resetTree(tree) {
  sh("git", ["-C", tree, "reset", "-q", "--hard"]);
  sh("git", ["-C", tree, "clean", "-fdq"]);
}

function runVitest(tree, workspace, files, outFile) {
  const ws = NodePath.join(tree, workspace);
  const rels = files.map((f) => NodePath.relative(ws, NodePath.join(tree, f)).replace(/\\/g, "/"));
  const cmd = workspace === "apps/server"
    ? ["bun", ["--bun", "./node_modules/vitest/vitest.mjs", "run", ...rels, "--no-file-parallelism", "--reporter=json", "--outputFile=" + outFile]]
    // Thread workers time out at start-up when the host is busy with replicate runs; forks wait instead.
    : ["bunx", ["vitest", "run", ...rels, "--pool=forks", "--no-file-parallelism", "--reporter=json", "--outputFile=" + outFile]];
  sh(cmd[0], cmd[1], { cwd: ws, check: false, env: cleanEnv() });
  if (!NodeFS.existsSync(outFile)) return [];
  const j = JSON.parse(NodeFS.readFileSync(outFile, "utf8"));
  return j.testResults.flatMap((t) => {
    const file = NodePath.basename(t.name);
    // A file that fails to import reports no assertions; keep a marker so the file still counts as run.
    if (!t.assertionResults.length) return [{ name: file + " (no tests: " + String(t.message).slice(0, 200) + ")", status: "failed", file }];
    return t.assertionResults.map((a) => ({ name: a.fullName, status: a.status, file }));
  });
}

const workspaceOf = (f) => { const m = f.match(/^(apps\/[^/]+|packages\/[^/]+)\//); return m ? m[1] : null; };

function applyDiff(tree, patch) {
  const diffText = NodeFS.readFileSync(patch, "utf8");
  if (!diffText.trim()) return { applied: true, diffBytes: 0, changed: [] };
  const apply = sh("git", ["-C", tree, "apply", "--whitespace=nowarn", patch], { check: false });
  if (apply.status !== 0) return { applied: false, diffBytes: diffText.length, applyError: (apply.stderr || "").slice(0, 2000), changed: [] };
  const changed = sh("git", ["-C", tree, "status", "--porcelain", "-uall"]).stdout.split("\n").filter(Boolean).map((l) => l.slice(3).trim());
  return { applied: true, diffBytes: diffText.length, changed };
}

function groupByWorkspace(files) {
  const groups = {};
  for (const f of files) (groups[workspaceOf(f)] ??= []).push(f);
  return groups;
}

function runProbes(tree, t, runDir) {
  for (const p of t.probes) NodeFS.copyFileSync(NodePath.join(HARNESS, p.src), NodePath.join(tree, p.dest));
  const results = [];
  for (const [ws, files] of Object.entries(groupByWorkspace(t.probes.map((p) => p.dest)))) {
    results.push(...runVitest(tree, ws, files, NodePath.join(runDir, "probe-" + ws.replace("/", "-") + ".json")));
  }
  for (const p of t.probes) NodeFS.rmSync(NodePath.join(tree, p.dest), { force: true });
  // An empty result means the runner never started, not that every probe failed; never score it.
  if (results.length === 0) throw new Error("probe run produced no results; see probe-*.json in " + runDir);
  // A probe file missing from the report never started (worker start timeout); scoring it as failed would blame the author.
  const reported = new Set(results.map((r) => r.file));
  const missingFiles = t.probes.filter((p) => !reported.has(NodePath.basename(p.dest)));
  if (missingFiles.length) throw new Error("probe files did not run: " + missingFiles.map((p) => p.dest).join(", "));
  const scored = results.filter((r) => new RegExp(t.probeFilter, "i").test(r.name));
  return { passed: scored.filter((r) => r.status === "passed").length, total: t.probeCount, failed: scored.filter((r) => r.status !== "passed").map((r) => r.name) };
}

function runTypechecks(tree, workspaces) {
  const out = {};
  for (const ws of workspaces) {
    if (!NodeFS.existsSync(NodePath.join(tree, ws, "package.json"))) continue;
    const r = sh("bun", ["run", "--cwd", ws, "typecheck"], { cwd: tree, check: false, env: cleanEnv() });
    out[ws] = { ok: r.status === 0, tail: (r.stdout + r.stderr).slice(-1500) };
  }
  return out;
}

function runLint(tree, changed) {
  const files = changed.filter((f) => /\.(ts|tsx|mjs|js)$/.test(f) && NodeFS.existsSync(NodePath.join(tree, f)));
  if (!files.length) return { ok: true, files: 0, tail: "" };
  const r = sh("bunx", ["oxlint", ...files], { cwd: tree, check: false, env: cleanEnv() });
  return { ok: r.status === 0, files: files.length, tail: ((r.stdout || "") + (r.stderr || "")).slice(-2000) };
}

function runOwnTests(tree, changed, runDir) {
  const files = changed.filter((f) => /\.test\.(ts|tsx)$/.test(f) && NodeFS.existsSync(NodePath.join(tree, f)));
  const results = [];
  for (const [ws, group] of Object.entries(groupByWorkspace(files))) {
    results.push(...runVitest(tree, ws, group, NodePath.join(runDir, "own-" + ws.replace("/", "-") + ".json")));
  }
  return { files, total: results.length, passed: results.filter((r) => r.status === "passed").length };
}

/** grade <runId>: apply the blinded diff to the task's grading tree and run the automated checks. */
function grade(runId) {
  const key = readKey()[runId];
  const t = config.tasks[key.task];
  const runDir = NodePath.join(ROOT, "runs", runId);
  const tree = ensureGradingTree(key.task);
  resetTree(tree);
  const { changed, ...applied } = applyDiff(tree, NodePath.join(runDir, "diff.patch"));
  const g = { runId, ...applied, changedFiles: changed };
  g.probe = runProbes(tree, t, runDir);
  g.typecheck = runTypechecks(tree, new Set([...t.typecheck, ...changed.map(workspaceOf).filter(Boolean)]));
  g.lint = runLint(tree, changed);
  g.ownTests = runOwnTests(tree, changed, runDir);
  writeJson(NodePath.join(runDir, "grade.json"), g);
  return g;
}

/** judge <runId>: blinded Codex judge over the diff and automated results. Leaves the diff applied while it reads. */
function judge(runId) {
  const key = readKey()[runId];
  const runDir = NodePath.join(ROOT, "runs", runId);
  const g = JSON.parse(NodeFS.readFileSync(NodePath.join(runDir, "grade.json"), "utf8"));
  const tree = ensureGradingTree(key.task);
  resetTree(tree);
  const patch = NodePath.join(runDir, "diff.patch");
  if (g.applied && NodeFS.readFileSync(patch, "utf8").trim()) sh("git", ["-C", tree, "apply", "--whitespace=nowarn", patch]);
  const task = NodeFS.readFileSync(NodePath.join(HARNESS, "tasks", key.task + ".md"), "utf8");
  const rubric = NodeFS.readFileSync(NodePath.join(HARNESS, "judge-rubric.md"), "utf8");
  const diff = NodeFS.readFileSync(patch, "utf8");
  const automated = { probesPassed: g.probe.passed + "/" + g.probe.total, failedProbes: g.probe.failed, typecheck: Object.fromEntries(Object.entries(g.typecheck).map(([k, v]) => [k, v.ok])), lintOk: g.lint.ok, lintTail: g.lint.ok ? "" : g.lint.tail.slice(-800), ownTests: g.ownTests };
  const prompt = rubric + "\n\n## Task given to the author\n\n" + task + "\n\n## Automated results\n\n" + JSON.stringify(automated, null, 2) + "\n\n## Diff (Markdown files excluded)\n\n" + (diff.length > 120_000 ? diff.slice(0, 120_000) + "\n[diff truncated]" : diff);
  const outFile = NodePath.join(runDir, "judge.json");
  const j = config.judge;
  // codex is an npm shim on Windows; spawning it without a shell fails, so bash resolves it from PATH.
  const r = sh("bash", ["-c", 'codex "$@"', "codex", "exec", "-m", j.model, "-c", "model_reasoning_effort=\"" + j.effort + "\"", "-s", "read-only", "-C", tree, "--ephemeral", "--skip-git-repo-check",
    "--output-schema", NodePath.join(HARNESS, "judge-schema.json"), "-o", outFile, "-"], { input: prompt, check: false, env: cleanEnv(), timeout: 30 * 60_000 });
  NodeFS.writeFileSync(NodePath.join(runDir, "judge.log"), String(r.error ?? "") + (r.stdout || "") + (r.stderr || ""));
  resetTree(tree);
  return JSON.parse(NodeFS.readFileSync(outFile, "utf8"));
}

/** score: combine grades and judge scores per run, then medians per condition and the pre-registered rule. */
function score() {
  const key = readKey();
  const rows = [];
  for (const [runId, k] of Object.entries(key)) {
    const runDir = NodePath.join(ROOT, "runs", runId);
    if (!NodeFS.existsSync(NodePath.join(runDir, "judge.json"))) continue;
    const g = JSON.parse(NodeFS.readFileSync(NodePath.join(runDir, "grade.json"), "utf8"));
    const jd = JSON.parse(NodeFS.readFileSync(NodePath.join(runDir, "judge.json"), "utf8"));
    const meta = JSON.parse(NodeFS.readFileSync(NodePath.join(runDir, "meta.json"), "utf8"));
    const probe = 10 * g.probe.passed / g.probe.total;
    const typecheck = Object.values(g.typecheck).every((v) => v.ok) && g.applied ? 2 : 0;
    const lint = g.lint.ok && g.applied && g.changedFiles.length ? 2 : 0;
    const judged = jd.correctness + jd.conventions + jd.tests;
    rows.push({ runId, ...k, probe, typecheck, lint, judged, total: probe + typecheck + lint + judged, costUsd: meta.costUsd, durationMin: meta.durationMin });
  }
  writeJson(NodePath.join(ROOT, "scores.json"), rows);
  return rows;
}

const [command, ...rest] = process.argv.slice(2);
const commands = {
  snapshot: () => console.log(snapshot(rest[0], rest[1], Number(rest[2]))),
  run: async () => console.log(JSON.stringify(await Promise.all(rest.map(runOne)), null, 2)),
  audit: () => console.log(JSON.stringify(rest.map(audit), null, 2)),
  grade: () => console.log(JSON.stringify(rest.map(grade), null, 2)),
  judge: () => console.log(JSON.stringify(rest.map(judge), null, 2)),
  score: () => console.log(JSON.stringify(score(), null, 2)),
};
if (!commands[command]) { console.error("usage: bun eval.mjs <" + Object.keys(commands).join("|") + "> ..."); process.exit(2); }
await commands[command]();
