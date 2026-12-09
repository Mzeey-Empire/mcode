import * as NodeAssertStrict from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { buildPortsContract } from "../../../../scripts/agent/runtime-contract.mjs";
import { resolveMermaidRuntime } from "./mermaid-streaming-proof.mjs";

function fixture(t) {
  const scratch = NodePath.resolve(".dev", "verification", "mermaid-runtime-tests");
  NodeFS.mkdirSync(scratch, { recursive: true });
  const root = NodeFS.mkdtempSync(NodePath.join(scratch, "runtime-"));
  NodeFS.mkdirSync(NodePath.join(root, ".dev"));
  t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  return root;
}

NodeTest.test("resolves RPC and Electron from the managed desktop runtime despite standalone state", (t) => {
  const root = fixture(t);
  const ports = buildPortsContract({
    repoRoot: root,
    mode: "desktop",
    serverPort: 43101,
    webPort: 43102,
    instanceToken: "fixture-instance-token-for-mermaid-proof",
    seedLogin: { email: "agent@seed.local", cookieName: "mcode-auth", token: "fixture-login", authHeader: "Bearer fixture-login" },
  });
  NodeFS.writeFileSync(NodePath.join(root, ".dev", "ports.json"), JSON.stringify(ports));
  NodeFS.writeFileSync(NodePath.join(root, ".dev", "electron-agent-runtime.json"), "{}");
  NodeFS.writeFileSync(NodePath.join(root, ".dev", "electron-live-testing.json"), "{}");

  const runtime = resolveMermaidRuntime(root);
  const endpoint = new URL(runtime.serverUrl);
  NodeAssertStrict.equal(endpoint.origin, "ws://127.0.0.1:43101");
  NodeAssertStrict.equal(endpoint.searchParams.get("token"), "fixture-login");
  NodeAssertStrict.equal(endpoint.searchParams.get("instanceToken"), "fixture-instance-token-for-mermaid-proof");
  NodeAssertStrict.equal(endpoint.searchParams.get("worktree"), root);
  NodeAssertStrict.deepEqual(runtime.electronOptions, {
    repoRoot: root,
    sessionFileName: "electron-agent-runtime.json",
  });
});

NodeTest.test("requires agent:up --desktop when only a standalone session exists", (t) => {
  const root = fixture(t);
  NodeFS.writeFileSync(NodePath.join(root, ".dev", "electron-live-testing.json"), "{}");
  NodeAssertStrict.throws(() => resolveMermaidRuntime(root), /agent:up --desktop/);
});
