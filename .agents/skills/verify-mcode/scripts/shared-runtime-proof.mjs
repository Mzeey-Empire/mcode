#!/usr/bin/env bun
import * as NodeAssertStrict from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { openSession } from "../../../../scripts/agent/drive/session.mjs";
import { readRecordedRuntimeMode, resolveRepoRoot } from "../../../../scripts/agent/runtime-contract.mjs";
import { openRuntimeVerificationSocket } from "./runtime.mjs";

/** Proves an API-created fixture thread reaches both clients of one desktop runtime. */
export async function proveSharedRuntime(repoRoot = resolveRepoRoot()) {
  if (readRecordedRuntimeMode(repoRoot) !== "desktop") {
    throw new Error("Run 'bun run --shell system agent:up --desktop', then 'bun run agent:ready' before this proof.");
  }
  const outputDir = NodePath.join(repoRoot, ".dev", "verification", "shared-runtime");
  NodeFS.mkdirSync(outputDir, { recursive: true });
  const socket = await openRuntimeVerificationSocket(repoRoot);
  const sessions = [];
  let thread;
  try {
    const fixturePath = NodePath.join(repoRoot, ".dev", "fixture-repo");
    const workspaces = await socket.rpc("workspace.list", {});
    const workspace = workspaces.find((item) => NodePath.resolve(item.path).toLowerCase() === fixturePath.toLowerCase());
    NodeAssertStrict.ok(workspace, "The .dev/fixture-repo project must be registered by agent:setup.");
    const title = `Shared runtime proof ${NodeCrypto.randomUUID().slice(0, 8)}`;
    thread = await socket.rpc("thread.create", { workspaceId: workspace.id, title, mode: "direct", branch: "main" });
    const screenshots = {};
    for (const host of ["web", "electron"]) {
      const session = await openSession({ repoRoot, host, visible: false });
      sessions.push(session);
      const toggle = session.page.getByRole("button", { name: `Toggle threads for ${workspace.name}` });
      if (await toggle.getAttribute("aria-expanded") !== "true") {
        await session.page.getByRole("button", { name: `Open project ${workspace.name}` }).click();
      }
      const row = session.page.locator('[data-testid="thread-item"]').filter({ has: session.page.getByText(title, { exact: true }) });
      await row.waitFor({ state: "visible", timeout: 15_000 });
      NodeAssertStrict.equal(await row.getAttribute("data-thread-id"), thread.id);
      screenshots[host] = NodePath.join(outputDir, `${host}.png`);
      await session.capture(screenshots[host]);
    }
    return { result: "PASS", mode: "desktop", title, threadId: thread.id, screenshots };
  } finally {
    try {
      if (thread) {
        NodeAssertStrict.equal(await socket.rpc("thread.delete", { threadId: thread.id, cleanupWorktree: false }), true, "The proof thread must be deleted.");
        const remaining = await socket.rpc("thread.listAll", {});
        NodeAssertStrict.equal(remaining.some((item) => item.id === thread.id), false, "The proof thread must be absent after deletion.");
      }
    } finally {
      try {
        await Promise.all(sessions.map((session) => session.close()));
      } finally {
        await socket.close();
      }
    }
  }
}

if (import.meta.main) console.log(JSON.stringify(await proveSharedRuntime(), null, 2));
