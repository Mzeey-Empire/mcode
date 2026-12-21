import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { ProcessStartWorkerClient } from "../process-start-worker-client.js";
import { runProcessStart } from "../process-start.js";

vi.mock("@mcode/shared/node/host-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mcode/shared/node/host-runtime")>();
  return { ...actual, hostRuntime: { ...actual.hostRuntime, get platform() { return actual.hostRuntime.platform; } } };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeChildProcess>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

describe("process worker cancellation replies", () => {
  it("cancels an unfinished request and ignores its late reply", async () => {
    const worker = new Worker(URL.createObjectURL(new Blob([""], { type: "application/javascript" })));
    const messages = vi.spyOn(worker, "postMessage");
    const client = new ProcessStartWorkerClient(() => worker);
    const controller = new AbortController();
    try {
      const result = client.run({ command: "probe", args: [], timeout: 10_000, signal: controller.signal });
      const failure = expect(result).rejects.toMatchObject({ code: null, signal: "SIGTERM", killed: true, stdout: "", stderr: "" });
      controller.abort();
      await failure;
      worker.dispatchEvent(new MessageEvent("message", { data: { id: 1, ok: true, result: { stdout: "late", stderr: "" } } }));
      controller.abort();
      expect(messages.mock.calls.map(([message]) => message.kind)).toEqual(["run", "cancel"]);
      await expect(result).rejects.toMatchObject({ killed: true });
    } finally {
      worker.terminate();
    }
  });

  it("ignores an abort after the reply", async () => {
    const worker = new Worker(URL.createObjectURL(new Blob([""], { type: "application/javascript" })));
    const messages = vi.spyOn(worker, "postMessage");
    const controller = new AbortController();
    try {
      const result = new ProcessStartWorkerClient(() => worker).run({ command: "probe", args: [], timeout: 10_000, signal: controller.signal });
      worker.dispatchEvent(new MessageEvent("message", { data: { id: 1, ok: true, result: { stdout: "ready", stderr: "" } } }));
      await expect(result).resolves.toEqual({ stdout: "ready", stderr: "" });
      controller.abort();
      expect(messages.mock.calls.map(([message]) => message.kind)).toEqual(["run"]);
    } finally {
      worker.terminate();
    }
  });

  it("does not start a worker for an already aborted request", async () => {
    const createWorker = vi.fn<() => Worker>(() => { throw new Error("Must not start a worker"); });
    const controller = new AbortController();
    controller.abort();
    await expect(new ProcessStartWorkerClient(createWorker).run({
      command: "probe", args: [], timeout: 10_000, signal: controller.signal,
    })).rejects.toMatchObject({ killed: true, code: null });
    expect(createWorker).not.toHaveBeenCalled();
  });
});

describe("buffered process cancellation", () => {
  it("waits for a directly killed child to close before rejecting its stdin failure", async () => {
    const platform = vi.spyOn(hostRuntime, "platform", "get").mockReturnValue("linux");
    const spawned = vi.mocked(NodeChildProcess.spawn);
    spawned.mockClear();
    let child: NodeChildProcess.ChildProcess | undefined;
    let closed = false;
    let pid = 0;
    try {
      const pending = runProcessStart({
        command: "node",
        args: ["-e", "process.stdout.write(String(process.pid)); setInterval(() => {}, 1000)"],
        input: "ready",
        timeout: 30_000,
      }, { onStdout: (text) => { pid = Number(text); } });
      const outcome = pending.catch((error: unknown) => error);
      await vi.waitFor(() => expect(pid).toBeGreaterThan(0), { timeout: 5_000 });
      const started = spawned.mock.results[0];
      if (started?.type !== "return" || !started.value.stdin) throw new Error("Child stdin was not opened");
      child = started.value;
      child.once("close", () => { closed = true; });
      const failure = Object.assign(new Error("stdin failed"), { code: "EIO" });

      started.value.stdin.emit("error", failure);

      expect(await outcome).toBe(failure);
      expect(closed).toBe(true);
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    } finally {
      child?.kill("SIGKILL");
      spawned.mockRestore();
      platform.mockRestore();
    }
  }, 15_000);

  it.each([
    ["calling thread", runProcessStart],
    ["process worker", new ProcessStartWorkerClient().run],
  ])("ends a sleeping child and its shell descendants on the %s", async (_name, run) => {
    const dir = await NodeFS.promises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "mcode-cancel-"));
    const script = NodePath.join(dir, "sleep.cjs");
    const pidFile = NodePath.join(dir, "pids.json");
    const controller = new AbortController();
    const pids: number[] = [];
    try {
      await NodeFS.promises.writeFile(script, sleepingChildScript());
      const shell = process.platform === "win32";
      const result = run({
        command: shell ? `"${process.execPath}" "${script}" "${pidFile}"` : process.execPath,
        args: shell ? [] : [script, pidFile], shell, timeout: 30_000, signal: controller.signal,
      });
      const failure = expect(result).rejects.toMatchObject({ killed: true });
      await vi.waitFor(async () => {
        const value: unknown = JSON.parse(await NodeFS.promises.readFile(pidFile, "utf8"));
        expect(Array.isArray(value)).toBe(true);
        if (Array.isArray(value) && value.every((pid): pid is number => typeof pid === "number" && pid > 0)) {
          pids.splice(0, pids.length, ...value);
        }
        expect(pids).toHaveLength(shell ? 3 : 1);
      }, { timeout: 5_000 });
      for (const pid of pids) expect(process.kill(pid, 0)).toBe(true);
      controller.abort();
      await failure;
      await vi.waitFor(() => {
        for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
      }, { timeout: 5_000 });
    } finally {
      controller.abort();
      killRemainingProcesses(pids);
      await NodeFS.promises.rm(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

function sleepingChildScript(): string {
  return `
    ${process.platform === "win32" ? "const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });" : ""}
    require('node:fs').writeFileSync(process.argv[2], JSON.stringify([${process.platform === "win32" ? "process.ppid, child.pid," : ""} process.pid]));
    setInterval(() => {}, 1000);
  `;
}

function killRemainingProcesses(pids: readonly number[]): void {
  for (const pid of pids) {
    try { process.kill(pid, "SIGKILL"); } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
    }
  }
}
