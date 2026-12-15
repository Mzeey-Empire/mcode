import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ManagedRuntime } from "effect";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import { createProcessStartWorker, ProcessStartWorkerClient, ProcessStartWorkerEffects } from "../process-start-worker-client.js";
import { openProcessStart } from "../process-start.js";

describe("interactive process retirement", () => {
  it.runIf(process.platform === "win32")("kills the child tree without delivering stdin EOF before retirement", async () => {
    const pids: number[] = [];
    let output = "";
    const session = openProcessStart({
      command: "node",
      args: ["-e", `
        const child = require('node:child_process').spawn(
          process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
          { stdio: ['ignore', process.stdout, process.stderr] },
        );
        console.log(child.pid);
        process.stdin.resume();
        process.stdin.on('end', () => process.stdout.write('eof\\n', () => process.exit(0)));
      `],
      timeout: 0,
    }, { onSpawn: (pid) => pids.push(pid), onStdout: (chunk) => { output += chunk; } });
    try {
      await vi.waitFor(() => expect(output).toMatch(/^\d+\r?\n$/));
      pids.push(Number(output.trim()));
      for (const pid of pids) expect(process.kill(pid, 0)).toBe(true);
      session.write("ready\n");
      session.stop();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const retired = await Promise.race([
          session.exited.then(() => true),
          new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), 5_000); }),
        ]);
        expect(retired).toBe(true);
      } finally {
        clearTimeout(timer);
      }
      for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
      expect(output).not.toContain("eof");
    } finally {
      for (const pid of pids) killRemainingProcess(pid);
      await session.exited;
    }
  }, 10_000);

  it.runIf(process.platform === "win32")("retires a real descendant tree when the worker shutdown acknowledgement times out", async () => {
    const pids: number[] = [];
    let output = "";
    const processSession = openProcessStart({
      command: "node",
      args: ["-e", `
        const child = require('node:child_process').spawn(
          process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
          { stdio: ['ignore', process.stdout, process.stderr] },
        );
        console.log(child.pid);
        process.stdin.resume();
      `],
      timeout: 0,
    }, { onSpawn: (pid) => pids.push(pid), onStdout: (chunk) => { output += chunk; } });
    const worker = Object.assign(new EventTarget(), { postMessage: vi.fn(), terminate: vi.fn() });
    const client = new ProcessStartWorkerClient(() => worker as unknown as Worker);
    try {
      await vi.waitFor(() => expect(output).toMatch(/^\d+\r?\n$/));
      pids.push(Number(output.trim()));
      const lostSession = client.open({ command: "probe", args: [], timeout: 0 }, {});
      worker.dispatchEvent(new MessageEvent("message", { data: { id: 1, pid: pids[0] } }));

      await expect(client.close()).rejects.toMatchObject({ code: "PROCESS_START_WORKER_SHUTDOWN_TIMEOUT" });

      await lostSession.exited;
      await processSession.exited;
      for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      for (const pid of pids) killRemainingProcess(pid);
      await processSession.exited;
    }
  }, 25_000);
});

describe("process worker scope disposal", () => {
  it("bounds an unacknowledged shutdown, reports cleanup failure, and terminates the worker once", async () => {
    const worker = Object.assign(new EventTarget(), { postMessage: vi.fn(), terminate: vi.fn() });
    const client = new ProcessStartWorkerClient(() => worker as unknown as Worker);
    const session = client.open({ command: "probe", args: [], timeout: 0 }, {});
    const failures: unknown[] = [];
    vi.useFakeTimers();
    try {
      const closing = client.close();
      const cleanup = closing.catch((error: unknown) => { failures.push(error); });
      expect(client.close()).toBe(closing);
      await vi.advanceTimersByTimeAsync(5_999);
      expect(failures).toEqual([]);
      expect(worker.terminate).toHaveBeenCalledTimes(0);

      await vi.advanceTimersByTimeAsync(1);
      await cleanup;
      await session.exited;

      expect(failures).toMatchObject([{ code: "PROCESS_START_WORKER_SHUTDOWN_TIMEOUT" }]);
      expect(worker.terminate).toHaveBeenCalledTimes(1);
      worker.dispatchEvent(new MessageEvent("message", { data: { id: 0, exited: true } }));
      worker.dispatchEvent(new Event("close"));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(worker.terminate).toHaveBeenCalledTimes(1);
      expect(client.close()).toBe(closing);
    } finally {
      vi.useRealTimers();
    }
  });

  it("accepts child retirement and acknowledgement just before the shutdown deadline", async () => {
    const worker = Object.assign(new EventTarget(), { postMessage: vi.fn(), terminate: vi.fn() });
    const client = new ProcessStartWorkerClient(() => worker as unknown as Worker);
    const session = client.open({ command: "probe", args: [], timeout: 0 }, {});
    let retired = false;
    let closed = false;
    const failures: unknown[] = [];
    void session.exited.then(() => { retired = true; });
    vi.useFakeTimers();
    try {
      const closing = client.close().then(() => { closed = true; }, (error: unknown) => { failures.push(error); });
      await vi.advanceTimersByTimeAsync(5_999);
      expect(retired).toBe(false);
      expect(closed).toBe(false);
      worker.dispatchEvent(new MessageEvent("message", { data: { id: 1, exited: true } }));
      worker.dispatchEvent(new MessageEvent("message", { data: { id: 0, exited: true } }));
      await closing;
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(retired).toBe(true);
      expect(closed).toBe(true);
      expect(failures).toEqual([]);
      expect(worker.terminate).toHaveBeenCalledTimes(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the shutdown deadline when the worker fails", async () => {
    const worker = Object.assign(new EventTarget(), { postMessage: vi.fn(), terminate: vi.fn() });
    const client = new ProcessStartWorkerClient(() => worker as unknown as Worker);
    client.open({ command: "probe", args: [], timeout: 0 }, {});
    vi.useFakeTimers();
    try {
      const closing = client.close();
      worker.dispatchEvent(new Event("close"));
      await closing;
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(worker.terminate).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["buffered", "observed", "session", "cancelled"])("awaits a real %s child's exit before the worker exits", async (mode) => {
    const scratch = NodePath.resolve(".dev");
    NodeFS.mkdirSync(scratch, { recursive: true });
    const directory = NodeFS.mkdtempSync(NodePath.join(scratch, "process-disposal-"));
    const pidFile = NodePath.join(directory, "pid");
    const worker = createProcessStartWorker();
    const client = new ProcessStartWorkerClient(() => worker);
    const runtime = ManagedRuntime.make(ProcessStartWorkerClient.layer(client));
    const controller = new AbortController();
    let pid = 0;
    let exitProbeError: unknown;
    const workerExited = new Promise<void>((resolve) => worker.addEventListener("close", () => {
      try { process.kill(pid, 0); } catch (error) { exitProbeError = error; }
      resolve();
    }, { once: true }));
    try {
      const scoped = await makeBoundaryRunner(runtime).run(ProcessStartWorkerEffects);
      const request = {
        command: "node",
        args: ["-e", "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)", pidFile],
        timeout: 30_000,
      };
      const pending = mode === "session"
        ? scoped.open(request, {}).exited
        : scoped.run({ ...request, signal: controller.signal }, mode === "observed" ? {} : undefined);
      const outcome = pending.catch((error: unknown) => error);
      await vi.waitFor(() => {
        pid = Number(NodeFS.readFileSync(pidFile, "utf8"));
        expect(pid).toBeGreaterThan(0);
      }, { timeout: 5_000 });
      expect(process.kill(pid, 0)).toBe(true);
      if (mode === "cancelled") controller.abort();

      await runtime.dispose();
      await workerExited;

      expect(exitProbeError).toMatchObject({ code: "ESRCH" });
      expect(() => process.kill(pid, 0)).toThrow();
      const result = await outcome;
      if (mode === "session") expect(result).toBeUndefined();
      else {
        expect(result).toBeInstanceOf(Error);
        if (mode === "cancelled") expect(result).toMatchObject({ code: null, signal: "SIGTERM", killed: true, stdout: "", stderr: "" });
        else expect(result).toMatchObject({ message: expect.stringMatching(/Process worker exited/) });
      }
    } finally {
      await runtime.dispose();
      killRemainingProcess(pid);
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  }, 15_000);

  it("settles every pending start and refuses new starts when its scope closes", async () => {
    const client = new ProcessStartWorkerClient();
    const runtime = ManagedRuntime.make(ProcessStartWorkerClient.layer(client));
    const scoped = await makeBoundaryRunner(runtime).run(ProcessStartWorkerEffects);
    const request = { command: "node", args: ["-e", "setInterval(() => {}, 1000)"], timeout: 30_000 };
    const pending = [scoped.run(request), scoped.run(request)].map((result) => result.catch((error: unknown) => error));

    await runtime.dispose();

    for (const error of await Promise.all(pending)) {
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ message: expect.stringMatching(/Process worker exited/) });
      expect(error).not.toHaveProperty("killed");
    }
    await expect(scoped.run(request)).rejects.toMatchObject({ message: expect.stringMatching(/Process worker exited/) });
    const errors: string[] = [];
    const session = scoped.open(request, { onStartError: (message) => errors.push(message) });
    await session.exited;
    expect(errors).toEqual([expect.stringMatching(/Process worker exited/)]);
    await scoped.close();
  }, 15_000);

  it("finishes scope disposal if the worker exits during shutdown", async () => {
    const source = URL.createObjectURL(new Blob(["globalThis.onmessage = () => process.exit(1)"], { type: "application/javascript" }));
    const worker = new Worker(source);
    const client = new ProcessStartWorkerClient(() => worker);
    const runtime = ManagedRuntime.make(ProcessStartWorkerClient.layer(client));
    try {
      const scoped = await makeBoundaryRunner(runtime).run(ProcessStartWorkerEffects);
      const result = scoped.run({ command: "node", args: [], timeout: 10_000 }).catch((error: unknown) => error);

      await runtime.dispose();

      expect(await result).toMatchObject({ message: expect.stringMatching(/Process worker exited/) });
      await expect(scoped.run({ command: "node", args: [], timeout: 10_000 })).rejects.toThrow(/Process worker exited/);
    } finally {
      await runtime.dispose();
      URL.revokeObjectURL(source);
    }
  });

  it("preserves lifecycle and output order through a failed start followed by a successful start", async () => {
    const worker = createProcessStartWorker();
    const replies: string[] = [];
    worker.addEventListener("message", (event: MessageEvent) => {
      const reply = event.data;
      replies.push(`${reply.id}:${"startError" in reply ? "error" : "pid" in reply ? "pid" : "output" in reply ? "output" : "exit" in reply ? "exit" : "exited"}`);
    });
    const client = new ProcessStartWorkerClient(() => worker);
    const runtime = ManagedRuntime.make(ProcessStartWorkerClient.layer(client));
    const scoped = await makeBoundaryRunner(runtime).run(ProcessStartWorkerEffects);
    try {
      const failed = scoped.open({ command: "missing-mcode-process-disposal-binary", args: [], timeout: 10_000 }, {});
      const chunks: string[] = [];
      const successful = scoped.open({
        command: "node", args: ["-e", "process.stdin.once('data', data => { process.stdout.write(data); process.exit(0); })"], timeout: 10_000,
      }, { onStdout: (chunk) => chunks.push(chunk) });
      successful.write("ordered");
      await Promise.all([failed.exited, successful.exited]);

      expect(chunks.join("")).toBe("ordered");
      expect(replies.filter((reply) => reply.startsWith("1:"))[0]).toBe("1:error");
      expect(replies.filter((reply) => reply.startsWith("1:")).at(-1)).toBe("1:exited");
      expect(replies.filter((reply) => reply.startsWith("2:"))).toEqual(["2:pid", "2:output", "2:exit", "2:exited"]);
      expect(replies.indexOf("1:error")).toBeLessThan(replies.indexOf("2:pid"));
    } finally {
      await runtime.dispose();
    }
  }, 15_000);
});

function killRemainingProcess(pid: number): void {
  if (pid <= 0) return;
  try { process.kill(pid, "SIGKILL"); } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
  }
}
