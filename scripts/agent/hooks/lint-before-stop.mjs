#!/usr/bin/env bun
/**
 * Claude Code Stop hook: blocks the first attempt to finish while a changed file fails oxlint.
 * In the 2026-12 guidance ablation, 3 of 18 runs ended with lint errors and 2 of those never ran a lint,
 * so the check runs here instead of relying on AGENTS.md.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { LINTABLE_FILE, ensureLintPluginBuilt, gitChangedFiles, lintJobs } from "../check-changed.mjs";
import { baselinePath, dirtyFileHashes } from "./record-session-baseline.mjs";

let input;
try {
  input = JSON.parse(await Bun.stdin.text());
} catch {
  process.exit(0);
}
// The agent already saw one block; blocking again would loop when it chooses to stop anyway.
if (input?.stop_hook_active === true) process.exit(0);

const start = process.env.CLAUDE_PROJECT_DIR || input?.cwd || process.cwd();
const top = NodeChildProcess.spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: start, encoding: "utf8" });
if (top.status !== 0) process.exit(0);
const root = NodePath.resolve(top.stdout.trim());

function sessionFiles() {
  try {
    const baseline = JSON.parse(NodeFS.readFileSync(baselinePath(root, input.session_id), "utf8"));
    if (!/^[a-f\d]{40,64}$/.test(baseline.head) || !baseline.files || typeof baseline.files !== "object") throw new Error("Invalid baseline");
    const committed = NodeChildProcess.execFileSync("git", ["diff", "--name-only", "-z", baseline.head, "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\0").filter(Boolean);
    const dirty = Object.entries(dirtyFileHashes(root)).filter(([file, hash]) => baseline.files[file] !== hash).map(([file]) => file);
    return [...new Set([...committed, ...dirty])];
  } catch {
    return gitChangedFiles(root, null);
  }
}

try {
  const files = sessionFiles().filter((file) => LINTABLE_FILE.test(file) && NodeFS.existsSync(NodePath.join(root, file)));
  if (files.length === 0) process.exit(0);

  ensureLintPluginBuilt(root);
  let failed = false;
  for (const job of lintJobs(files)) {
    const result = NodeChildProcess.spawnSync(process.execPath, job.args, { cwd: root, encoding: "utf8" });
    if (result.error || result.status === null || result.status === 0) continue;
    console.error(`oxlint fails on files you changed. Fix every error before you finish:\n${`${result.stdout ?? ""}${result.stderr ?? ""}`.trimEnd()}`);
    failed = true;
  }
  if (failed) process.exit(2);
} catch {
  process.exit(0);
}
