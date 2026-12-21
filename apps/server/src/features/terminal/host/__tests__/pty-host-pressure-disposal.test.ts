import { afterEach, describe, expect, it, vi } from "vitest";
import type { IPty } from "node-pty";
import { PtyHostProcessRuntime } from "../pty-host-runtime.js";

const SESSION_ID = "abcdef12-abcd-4abc-8abc-abcdefabcdef";

class PressurePty implements IPty {
  readonly pid = 123;
  readonly cols = 80;
  readonly rows = 24;
  readonly process = "pwsh.exe";
  handleFlowControl = false;
  data: ((data: string) => void) | null = null;
  exit: ((event: { exitCode: number; signal?: number }) => void) | null = null;
  readonly write = vi.fn();
  readonly resize = vi.fn();
  readonly pause = vi.fn();
  readonly resume = vi.fn();
  readonly clear = vi.fn();
  readonly kill = vi.fn();
  readonly onData: IPty["onData"] = (listener) => {
    this.data = listener;
    return { dispose: () => { this.data = null; } };
  };
  readonly onExit: IPty["onExit"] = (listener) => {
    this.exit = listener;
    return { dispose: () => { this.exit = null; } };
  };
}

describe("PTY pressure retry disposal", () => {
  afterEach(() => vi.useRealTimers());

  it.each(["session", "runtime"] as const)("cancels a pending retry on %s disposal", async (owner) => {
    vi.useFakeTimers();
    const pty = new PressurePty();
    let queued = 800 * 1024;
    const queueBytes = vi.fn(() => queued);
    const publish = vi.fn();
    const runtime = new PtyHostProcessRuntime({
      platform: "windows",
      hostRuntime: { platform: "win32", architecture: "x64" },
      nativeAbi: "fake-v1",
      publish,
      queueBytes,
      spawnPty: () => pty,
      createScope: () => ({
        mechanism: "job-object",
        processGroupId: "job-123",
        establish: async () => true,
        hasChildren: async () => false,
        close: async () => undefined,
        dispose: () => undefined,
      }),
    });
    try {
      await runtime.receive({
        contractVersion: 1, kind: "handshake", requestedGeneration: "7", platform: "windows",
      });
      await runtime.receive({
        contractVersion: 1, kind: "create", sessionId: SESSION_ID, hostGeneration: "7",
        scope: { kind: "workspace", workspaceId: SESSION_ID }, executable: "pwsh.exe",
        arguments: [], cwd: "C:\\repo", cols: 80, rows: 24, env: [],
      });
      pty.data?.("pending output");
      await vi.advanceTimersByTimeAsync(2);
      expect(vi.getTimerCount()).toBe(2);
      expect(pty.pause).toHaveBeenCalledTimes(2);

      if (owner === "runtime") {
        await runtime.dispose();
      } else {
        queued = 0;
        pty.exit?.({ exitCode: 0 });
        expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({
          kind: "exit", sessionId: SESSION_ID, finalOutputSeq: "1", code: 0,
        }));
      }
      expect(vi.getTimerCount()).toBe(owner === "runtime" ? 0 : 1);
      queueBytes.mockClear();
      publish.mockClear();
      await vi.advanceTimersByTimeAsync(2);
      expect(queueBytes).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      expect(pty.resume).toHaveBeenCalledTimes(1);
    } finally {
      await runtime.dispose();
    }
  });
});
