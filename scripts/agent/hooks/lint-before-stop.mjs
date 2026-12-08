#!/usr/bin/env bun
/**
 * Claude Code Stop hook: blocks the first attempt to finish while a changed file fails oxlint.
 * In the 2026-12 guidance ablation, 3 of 18 runs ended with lint errors and 2 of those never ran a lint,
 * so the check runs here instead of relying on AGENTS.md.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { LINTABLE_FILE, ensureLintPluginBuilt, gitChangedFiles, lintJob } from "../check-changed.mjs";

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

const files = gitChangedFiles(root, null).filter((file) => LINTABLE_FILE.test(file) && NodeFS.existsSync(NodePath.join(root, file)));
if (files.length === 0) process.exit(0);

ensureLintPluginBuilt(root);
const job = lintJob(files);
const result = NodeChildProcess.spawnSync(process.execPath, job.args, { cwd: root, encoding: "utf8" });
if (result.status === 0) process.exit(0);
console.error(`oxlint fails on files you changed. Fix every error before you finish:\n${`${result.stdout ?? ""}${result.stderr ?? ""}`.trimEnd()}`);
process.exit(2);
