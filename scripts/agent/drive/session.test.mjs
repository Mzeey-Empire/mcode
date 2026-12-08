import { afterEach, expect, test } from "bun:test";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { buildPortsContract } from "../runtime-contract.mjs";
import { openSession } from "./session.mjs";

const tempRoots = [];
afterEach(() => {
  for (const root of tempRoots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

function runtime(mode, serverPort = 1) {
  const repoRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-session-"));
  tempRoots.push(repoRoot);
  if (mode) {
    NodeFS.mkdirSync(NodePath.join(repoRoot, ".dev"));
    NodeFS.writeFileSync(NodePath.join(repoRoot, ".dev", "ports.json"), JSON.stringify(buildPortsContract({
      repoRoot, mode, serverPort, webPort: 41002, instanceToken: "a".repeat(32),
      seedLogin: { email: "agent@seed.local", token: "fixture-token", authHeader: "Bearer fixture-token", cookieName: "mcode-auth" },
    })));
  }
  return repoRoot;
}

for (const host of ["web", "electron"]) {
  test(`${host} without a runtime names its startup command`, async () => {
    await expect(openSession({ repoRoot: runtime(), host })).rejects.toThrow(
      `No runtime is running. Run 'bun run --shell system agent:up${host === "electron" ? " --desktop" : ""}'`,
    );
  });
}

for (const mode of ["web", "server"]) {
  test(`Electron rejects ${mode} mode before loading a browser`, async () => {
    await expect(openSession({ repoRoot: runtime(mode), host: "electron" })).rejects.toThrow(
      "Electron requires desktop mode. Run 'bun run --shell system agent:down', then 'bun run --shell system agent:up --desktop'",
    );
  });
}

test("web waits for Electron's server publication before loading a browser", async () => {
  await expect(openSession({ repoRoot: runtime("desktop", null), host: "web" })).rejects.toThrow(
    "Electron has not published its server port. Run 'bun run agent:ready'",
  );
});

test("stale runtime ports name the startup command instead of launching a browser", async () => {
  await expect(openSession({ repoRoot: runtime("web"), host: "web" })).rejects.toThrow(
    "No runtime is running at the recorded endpoint. Run 'bun run --shell system agent:up'",
  );
});
