#!/usr/bin/env bun
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { gitChangedFiles } from "../check-changed.mjs";

/** Locate a session snapshot without allowing session IDs to escape its directory. */
export function baselinePath(root, sessionId) {
  if (typeof sessionId !== "string" || !/^[\w-]+$/.test(sessionId)) throw new Error("Invalid session ID");
  return NodePath.join(root, ".dev/agent-sessions", `${sessionId}.json`);
}

/** Hash the current contents of dirty and untracked files. Deleted files have no content. */
export function dirtyFileHashes(root) {
  const hashes = {};
  for (const file of gitChangedFiles(root, null)) {
    const path = NodePath.join(root, file);
    hashes[file] = NodeFS.existsSync(path) ? NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex") : null;
  }
  return hashes;
}

if (NodePath.resolve(process.argv[1] ?? "") === NodeURL.fileURLToPath(import.meta.url)) {
  try {
    const input = JSON.parse(await Bun.stdin.text());
    const root = NodeChildProcess.execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: process.env.CLAUDE_PROJECT_DIR || process.cwd(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const head = NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const target = baselinePath(root, input.session_id);
    const files = dirtyFileHashes(root);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    // SessionStart also fires on resume and compact; keep the first snapshot so edits made
    // earlier in the session still count as the agent's own at Stop.
    NodeFS.writeFileSync(target, JSON.stringify({ head, files }), { flag: "wx" });
  } catch {
    // A missing snapshot must never prevent a session from starting.
  }
}
