import * as NodeEvents from "node:events";
import { Exit, Scope } from "effect";
import { runBoundary } from "@mcode/shared/effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryPtyHostCleanupLedger } from "../../testing/in-memory-pty-host-cleanup-ledger.js";
import type { PtyHostCreate } from "../pty-host-adapter.js";
import type { PtyHostServerMessage } from "../pty-host-protocol.js";
import { PtyHostSupervisor, type PtyHostChild } from "../pty-host-supervisor.js";

const SESSION_ID = "abcdef12-abcd-4abc-8abc-abcdefabcdef";
const createRequest: PtyHostCreate = {
  sessionId: SESSION_ID,
  hostGeneration: "1",
  launch: {
    requestedProfileId: "automatic",
    resolvedProfile: {
      id: "certified:windows-powershell-7",
      name: "PowerShell 7",
      executable: "pwsh.exe",
      arguments: [],
      source: "certified",
      platform: "windows",
    },
    scope: { kind: "workspace", workspaceId: SESSION_ID },
    arguments: [],
  },
  cwd: "C:\\repo",
  protectedEnv: [],
  cols: 80,
  rows: 24,
};

class DisposableHostChild extends NodeEvents.EventEmitter implements PtyHostChild {
  connected = true;
  respondToShutdown = true;
  readonly kill = vi.fn(() => { this.connected = false; return true; });
  readonly disposeContainment = vi.fn();

  send(message: PtyHostServerMessage, callback?: (error: Error | null) => void): boolean {
    callback?.(null);
    if (message.kind === "shutdown" && this.respondToShutdown) {
      this.connected = false;
      this.emit("exit", 0, null);
    }
    if (message.kind === "handshake") {
      this.emit("message", {
        contractVersion: 1,
        kind: "ready",
        hostGeneration: message.requestedGeneration,
        platform: message.platform,
        nativeAbi: "fake-v1",
        capabilities: { pty: "conpty", containment: "job-object", maxSessions: 20, protocolVersion: 1 },
      });
      this.emit("message", {
        contractVersion: 1,
        kind: "heartbeat",
        hostGeneration: message.requestedGeneration,
        monotonicMs: "1",
        activeSessions: 0,
        queueBytes: 0,
        rssBytes: "1",
      });
    }
    return true;
  }
}

afterEach(() => vi.useRealTimers());

describe("PTY host supervisor scope disposal", () => {
  it.each(["shutdown", "server scope"])("settles a pending create and releases the heartbeat and listeners on %s", async (stopWith) => {
    vi.useFakeTimers();
    const scope = Scope.makeUnsafe();
    const child = new DisposableHostChild();
    const supervisor = new PtyHostSupervisor({
      scope,
      platform: "windows",
      spawnHost: () => child,
      cleanupLedger: new InMemoryPtyHostCleanupLedger(),
    });
    try {
      await supervisor.start();
      const creating = supervisor.create(createRequest);
      const rejected = expect(creating).rejects.toThrow(/stopped/);
      expect(vi.getTimerCount()).toBe(2);
      expect(child.eventNames().sort()).toEqual(["error", "exit", "message"]);

      if (stopWith === "shutdown") await supervisor.shutdown();
      else await runBoundary(Scope.close(scope, Exit.void));

      await rejected;
      expect(vi.getTimerCount()).toBe(0);
      expect(child.eventNames()).toEqual([]);
      expect(child.connected).toBe(false);
      expect(child.disposeContainment).toHaveBeenCalledTimes(1);
      expect(supervisor.health()).toEqual({ hostGeneration: "1", state: "stopped" });
    } finally {
      await runBoundary(Scope.close(scope, Exit.void));
    }
  });

  it("cancels a healthy generation's scheduled replacement on shutdown", async () => {
    vi.useFakeTimers();
    const child = new DisposableHostChild();
    const spawnHost = vi.fn(() => child);
    const supervisor = new PtyHostSupervisor({
      platform: "windows",
      spawnHost,
      cleanupLedger: new InMemoryPtyHostCleanupLedger(),
    });
    try {
      await supervisor.start();
      child.connected = false;
      child.emit("error", new Error("IPC channel closed"));
      expect(supervisor.health().state).toBe("unhealthy");
      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);

      await supervisor.shutdown();

      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(spawnHost).toHaveBeenCalledTimes(1);
      expect(child.eventNames()).toEqual([]);
    } finally {
      await supervisor.shutdown();
    }
  });

  it("releases a graceful shutdown wait when the server scope closes before the child exits", async () => {
    vi.useFakeTimers();
    const scope = Scope.makeUnsafe();
    const child = new DisposableHostChild();
    child.respondToShutdown = false;
    const supervisor = new PtyHostSupervisor({
      scope,
      platform: "windows",
      spawnHost: () => child,
      cleanupLedger: new InMemoryPtyHostCleanupLedger(),
    });
    try {
      await supervisor.start();
      const stopping = supervisor.shutdown();
      expect(vi.getTimerCount()).toBe(1);

      await runBoundary(Scope.close(scope, Exit.void));
      await stopping;

      expect(vi.getTimerCount()).toBe(0);
      expect(child.eventNames()).toEqual([]);
      expect(child.kill).toHaveBeenCalledTimes(1);
    } finally {
      await runBoundary(Scope.close(scope, Exit.void));
    }
  });
});
