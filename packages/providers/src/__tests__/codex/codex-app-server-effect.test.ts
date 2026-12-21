import * as NodeChildProcess from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { CodexAppServer, type CodexAppServerProcessLauncher } from "../../private/codex/codex-app-server.js";

vi.mock("@mcode/shared", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

function expectExited(pid: number): void {
  let failure: unknown;
  try {
    process.kill(pid, 0);
  } catch (error) {
    failure = error;
  }
  expect(failure).toHaveProperty("code", "ESRCH");
}

describe("Codex app-server scoped acquisition", () => {
  it("releases a real child that never answers the handshake", async () => {
    vi.useFakeTimers();
    let child: NodeChildProcess.ChildProcessWithoutNullStreams | undefined;
    let attached: (pid: number) => void = () => {};
    const pidAttached = new Promise<number>((resolve) => { attached = resolve; });
    const processLauncher: CodexAppServerProcessLauncher = () => {
      child = NodeChildProcess.spawn(process.execPath, ["-e", "process.stdin.resume()"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      return child;
    };
    const server = new CodexAppServer({
      cliPath: process.execPath,
      platform: "linux",
      workingDirectory: process.cwd(),
      processLauncher,
      processAttachment: { attach: attached },
    });
    try {
      const started = server.start();
      const failure = expect(started).rejects.toThrow("Timed out waiting for initialize (30000ms)");
      const pid = await pidAttached;
      await vi.advanceTimersByTimeAsync(60_500);
      await failure;
      expect(server.isAlive).toBe(false);
      expectExited(pid);
      expect(child?.listenerCount("exit")).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      child?.kill();
      await server.kill();
    }
  });

  it("safely joins concurrent kills and can be killed again after a real child exits", async () => {
    let child: NodeChildProcess.ChildProcessWithoutNullStreams | undefined;
    const processLauncher: CodexAppServerProcessLauncher = () => {
      child = NodeChildProcess.spawn(process.execPath, ["-e", `
        require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
          const request = JSON.parse(line);
          if (request.id) process.stdout.write(JSON.stringify({ id: request.id, result: {} }) + "\\n");
        });
      `], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      return child;
    };
    const server = new CodexAppServer({
      cliPath: process.execPath,
      platform: "linux",
      workingDirectory: process.cwd(),
      processLauncher,
      catalogOnly: true,
    });
    try {
      await server.start();
      const pid = server.pid;
      if (pid === undefined) throw new Error("The real app-server child did not have a PID");
      await Promise.all([server.kill(), server.kill()]);
      await server.kill();
      expectExited(pid);
      expect(server.isAlive).toBe(false);
      expect(child?.listenerCount("exit")).toBe(0);
      expect(child?.stdout.listenerCount("data")).toBe(0);
    } finally {
      child?.kill();
      await server.kill();
    }
  });
});
