import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import { Effect, ManagedRuntime } from "effect";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ ipcMain: {}, shell: { openPath: vi.fn() } }));

import { OpenIn, makeOpenInLayer, type OpenInDependencies } from "../scope.js";
import type { OpenInIpc } from "../ipc/handlers.js";

const runtimes: { dispose(): Promise<void> }[] = [];

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function createSubject(overrides: Partial<OpenInDependencies> = {}) {
  const handlers = new Map<string, Parameters<OpenInIpc["handle"]>[1]>();
  const removed: string[] = [];
  const child = new NodeChildProcess.ChildProcess();
  const unref = vi.spyOn(child, "unref").mockImplementation(() => {});
  const kill = vi.spyOn(child, "kill").mockReturnValue(true);
  const spawned = deferred();
  const spawn = vi.fn<typeof NodeChildProcess.spawn>(() => { spawned.resolve(); return child; });
  const runtime = ManagedRuntime.make(makeOpenInLayer({
    platform: "linux",
    probeCommand: async (command) => command,
    fileExists: async () => true,
    spawn,
    openPath: async () => "",
    ipc: {
      handle: (channel, handler) => { handlers.set(channel, handler); },
      removeHandler: (channel) => { removed.push(channel); handlers.delete(channel); },
    },
    ...overrides,
  }));
  runtimes.push(runtime);
  const runner = makeBoundaryRunner(runtime);
  await runner.run(Effect.flatMap(OpenIn, (openIn) => openIn.register(runner)));
  function invoke(channel: string, ...args: unknown[]) {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`Missing handler: ${channel}`);
    return handler({}, ...args);
  }
  return { runtime, handlers, removed, child, unref, kill, spawn, spawned: spawned.promise, invoke };
}

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
});

describe("open-in scope ownership", () => {
  it("removes both IPC handlers on disposal and rejects a retained handler", async () => {
    const subject = await createSubject();
    const list = subject.handlers.get("list-open-in-apps");
    expect([...subject.handlers.keys()]).toEqual(["list-open-in-apps", "open-in"]);
    await subject.runtime.dispose();
    expect(subject.removed).toEqual(["open-in", "list-open-in-apps"]);
    expect([...subject.handlers.keys()]).toEqual([]);
    const outcome = await Promise.resolve(list?.({})).then(() => "accepted", () => "rejected");
    expect(outcome).toBe("rejected");
    expect(subject.spawn).toHaveBeenCalledTimes(0);
  });

  it("interrupts a pending spawn handshake and releases listeners without killing the child", async () => {
    const subject = await createSubject();
    const pending = Promise.resolve(subject.invoke("open-in", "code", NodePath.resolve("fixture.txt")))
      .then(() => "launched", () => "interrupted");
    await subject.spawned;
    expect(subject.child.listenerCount("spawn")).toBe(1);
    expect(subject.child.listenerCount("error")).toBe(1);
    await subject.runtime.dispose();
    expect(await pending).toBe("interrupted");
    expect(subject.child.listenerCount("spawn")).toBe(0);
    expect(subject.child.listenerCount("error")).toBe(0);
    expect(subject.unref).toHaveBeenCalledTimes(1);
    expect(subject.kill).toHaveBeenCalledTimes(0);
  });

  it("hands a successful launch to the user and never kills it on disposal", async () => {
    const subject = await createSubject();
    const target = NodePath.resolve("fixture.txt");
    const pending = subject.invoke("open-in", "code", target, 12);
    await subject.spawned;
    subject.child.emit("spawn");
    await expect(pending).resolves.toBeUndefined();
    expect(subject.spawn).toHaveBeenCalledWith("code", ["-g", `${target}:12`], { detached: true, stdio: "ignore" });
    expect(subject.child.listenerCount("spawn")).toBe(0);
    expect(subject.child.listenerCount("error")).toBe(0);
    await subject.runtime.dispose();
    expect(subject.unref).toHaveBeenCalledTimes(1);
    expect(subject.kill).toHaveBeenCalledTimes(0);
  });

  it("preserves the IPC rejection for a spawn handshake error", async () => {
    const subject = await createSubject();
    const pending = subject.invoke("open-in", "code", NodePath.resolve("fixture.txt"));
    const rejected = expect(pending).rejects.toThrow("spawn refused");
    await subject.spawned;
    subject.child.emit("error", new Error("spawn refused"));
    await rejected;
    expect(subject.child.listenerCount("spawn")).toBe(0);
    expect(subject.child.listenerCount("error")).toBe(0);
  });

  it("preserves the IPC rejection for a synchronous spawn failure", async () => {
    const subject = await createSubject({ spawn: () => { throw new Error("spawn denied"); } });
    await expect(subject.invoke("open-in", "code", NodePath.resolve("fixture.txt"))).rejects.toThrow("spawn denied");
  });

  it("preserves shell rejection and the existing ignored shell error-string result", async () => {
    const openPath = vi.fn<typeof import("electron").shell.openPath>()
      .mockRejectedValueOnce(new Error("shell refused")).mockResolvedValueOnce("Explorer returned an error string");
    const subject = await createSubject({ openPath });
    const target = NodePath.resolve("fixture.txt");
    await expect(subject.invoke("open-in", "explorer", target)).rejects.toThrow("shell refused");
    await expect(subject.invoke("open-in", "explorer", target)).resolves.toBeUndefined();
    expect(openPath.mock.calls).toEqual([[target], [target]]);
    expect(subject.spawn).toHaveBeenCalledTimes(0);
  });

  it("interrupts detection in flight and never delivers its late result", async () => {
    const started = deferred();
    const late = deferred();
    const signals: AbortSignal[] = [];
    const delivered: unknown[] = [];
    const probeCommand = vi.fn(async (_command: string, _platform: NodeJS.Platform, signal: AbortSignal) => {
      signals.push(signal);
      started.resolve();
      await late.promise;
      return "code";
    });
    const subject = await createSubject({ probeCommand });
    const pending = Promise.resolve(subject.invoke("list-open-in-apps"))
      .then((result) => { delivered.push(result); return "delivered"; }, () => "interrupted");
    await started.promise;
    await subject.runtime.dispose();
    expect(await pending).toBe("interrupted");
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
    late.resolve();
    await late.promise;
    expect(delivered).toEqual([]);
    expect(probeCommand).toHaveBeenCalledTimes(1);
  });
});
