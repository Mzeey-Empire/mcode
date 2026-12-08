import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ManagedRuntime } from "effect";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import { createProcessStartWorker, ProcessStartWorkerClient, ProcessStartWorkerEffects } from "../process-start-worker-client.js";

describe("process worker scope disposal", () => {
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
