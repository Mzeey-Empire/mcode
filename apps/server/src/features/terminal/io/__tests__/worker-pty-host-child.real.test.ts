import type { TerminalPlatform } from "@mcode/contracts/models/terminal";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { InMemoryPtyHostCleanupLedger } from "../../testing/in-memory-pty-host-cleanup-ledger.js";
import { PtyHostSupervisor } from "../../host/pty-host-supervisor.js";
import type { SpawnPtyHostChildOptions } from "../../host/pty-host-child.js";
import { TerminalIoWorker } from "../worker-pty-host-child.js";

const TEST_PLATFORM: TerminalPlatform =
  process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";
const nativeRequire = NodeModule.createRequire(import.meta.url);
const desktopRequire = NodeModule.createRequire(NodePath.resolve(process.cwd(), "../desktop/package.json"));

let tempDir = "";

function hostOptions(): SpawnPtyHostChildOptions {
  const executablePath: unknown = desktopRequire("electron");
  if (typeof executablePath !== "string") throw new Error("Electron host executable is unavailable");
  return {
    platform: process.platform,
    architecture: process.arch,
    entryPath: NodePath.join(tempDir, "pty-host.cjs"),
    executablePath,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      NODE_PATH: ["node-pty", "koffi"]
        .map((name) => NodePath.dirname(NodePath.dirname(nativeRequire.resolve(`${name}/package.json`))))
        .join(NodePath.delimiter),
    },
  };
}

describe.runIf(["win32", "darwin", "linux"].includes(process.platform))("PTY host run through the terminal I/O worker", () => {
  beforeAll(async () => {
    const devDir = NodePath.resolve(process.cwd(), "../../.dev");
    NodeFS.mkdirSync(devDir, { recursive: true });
    tempDir = NodeFS.mkdtempSync(NodePath.join(devDir, "terminal-io-test-"));
    await build({
      entryPoints: [NodePath.resolve(process.cwd(), "src/features/terminal/host/pty-host-entry.ts")],
      outfile: NodePath.join(tempDir, "pty-host.cjs"),
      bundle: true, platform: "node", target: "node22", format: "cjs",
      external: ["node-pty", "koffi"],
      banner: { js: 'var __importMetaUrl = require("url").pathToFileURL(__filename).href;' },
      define: { "import.meta.url": "__importMetaUrl" },
    });
  }, 30_000);

  afterAll(() => {
    NodeFS.rmSync(tempDir, { recursive: true, force: true });
  });

  it("relays the handshake so the supervisor reaches a healthy host", async () => {
    const terminalIo = new TerminalIoWorker();
    const supervisor = new PtyHostSupervisor({
      platform: TEST_PLATFORM,
      cleanupLedger: new InMemoryPtyHostCleanupLedger(),
      startupTimeoutMs: 20_000,
      spawnHost: () => terminalIo.spawnHost(hostOptions()),
    });
    try {
      await expect(supervisor.start()).resolves.toEqual({ hostGeneration: "1", state: "healthy" });
    } finally {
      await supervisor.shutdown();
    }
  }, 30_000);

  it("reports one exit after the host's queued messages when the host is killed", async () => {
    const child = new TerminalIoWorker().spawnHost(hostOptions());
    const events: string[] = [];
    child.on("message", (message) => {
      events.push((message as { kind?: string }).kind ?? "unknown");
    });
    child.on("exit", () => events.push("exit"));
    try {
      child.send({ contractVersion: 1, kind: "handshake", requestedGeneration: "1", platform: TEST_PLATFORM });
      await vi.waitFor(() => expect(events).toContain("heartbeat"), { timeout: 20_000 });

      child.kill("SIGKILL");
      await vi.waitFor(() => expect(events).toContain("exit"), { timeout: 10_000 });
      // Several heartbeat intervals pass: a late message or a second exit would land here.
      await new Promise((resolve) => setTimeout(resolve, 1_000));

      expect(events.filter((event) => event === "exit")).toEqual(["exit"]);
      expect(events.at(-1)).toBe("exit");
      expect(events.slice(0, 2)).toEqual(["ready", "heartbeat"]);
      expect(child.connected).toBe(false);
    } finally {
      child.kill("SIGKILL");
      child.disposeContainment?.();
    }
  }, 30_000);
});
