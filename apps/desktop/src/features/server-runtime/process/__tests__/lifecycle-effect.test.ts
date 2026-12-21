import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeStream from "node:stream";
import { Layer, ManagedRuntime } from "effect";
import { makeBoundaryRunner } from "@mcode/shared/effect";

const fakes = vi.hoisted(() => ({
  files: new Map<string, string>(),
  spawn: vi.fn(),
  rename: vi.fn<(from: string, to: string) => void>(),
  path: (path: unknown) => String(path).replaceAll("\\", "/"),
  missing: () => Object.assign(new Error("missing test file"), { code: "ENOENT" }),
}));

vi.mock("electron", () => ({ app: {
  isPackaged: false, getVersion: () => "test", getPath: () => "/test",
} }));
vi.mock("@mcode/shared", () => ({ getMcodeDir: () => "/test/lifecycle" }));
vi.mock("node:child_process", () => ({
  spawn: fakes.spawn, execFileSync: () => "/test/bun",
}));
vi.mock("node:net", () => ({ createServer: () => ({
  once: vi.fn(), listen: (_port: number, _host: string, ready: () => void) => ready(),
  address: () => ({ port: 19600 }), close: (closed?: () => void) => closed?.(),
}) }));
vi.mock("node:fs", () => ({
  existsSync: (path: unknown) => fakes.path(path) === "/test/bun" || fakes.files.has(fakes.path(path)),
  readFileSync: (path: unknown) => {
    const contents = fakes.files.get(fakes.path(path));
    if (contents === undefined) throw fakes.missing();
    return contents;
  },
  writeFileSync: (path: unknown, contents: string) => { fakes.files.set(fakes.path(path), contents); },
  renameSync: (from: unknown, to: unknown) => {
    const source = fakes.path(from);
    const target = fakes.path(to);
    const contents = fakes.files.get(source);
    if (contents === undefined) throw fakes.missing();
    fakes.files.delete(source);
    fakes.files.set(target, contents);
    fakes.rename(source, target);
  },
  unlinkSync: vi.fn((path: unknown) => { fakes.files.delete(fakes.path(path)); }),
  linkSync: (from: unknown, to: unknown) => {
    const contents = fakes.files.get(fakes.path(from));
    if (contents === undefined) throw fakes.missing();
    if (fakes.files.has(fakes.path(to))) throw Object.assign(new Error("exists"), { code: "EEXIST" });
    fakes.files.set(fakes.path(to), contents);
  },
  statSync: () => { throw fakes.missing(); },
  mkdirSync: vi.fn(), readdirSync: () => ["owner.json"], rmdirSync: vi.fn(),
  openSync: () => 99, createWriteStream: () => new NodeStream.PassThrough(),
}));
vi.mock("node:fs/promises", () => ({ readFile: async (path: unknown) => {
  const contents = fakes.files.get(fakes.path(path));
  if (contents === undefined) throw fakes.missing();
  return contents;
} }));

import { ServerManager } from "../manager.js";

const lockPath = "/test/lifecycle/server.lock";
const ownedLock = {
  pid: 12345, port: 19600, authToken: "test-token", startedAt: "2026-01-01",
  version: "test", ipcPath: "",
};
const foreignLock = { ...ownedLock, authToken: "foreign-token", startedAt: "2026-02-01" };

describe("Effect server lifecycle cancellation", () => {
  const runtime = () => ManagedRuntime.make(Layer.empty);
  let child: ReturnType<typeof createChild>;

  function createChild() {
    return Object.assign(new NodeEvents.EventEmitter(), {
      pid: 12345, exitCode: null, signalCode: null, unref: vi.fn(),
    });
  }

  beforeEach(() => {
    fakes.files.clear();
    fakes.rename.mockReset();
    fakes.spawn.mockReset().mockImplementation(() => {
      fakes.files.set(lockPath, JSON.stringify(ownedLock));
      return child;
    });
    child = createChild();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));
    vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); });
  });

  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it("finishes an admitted lock release after stop interruption and preserves the replacement", async () => {
    const managed = runtime();
    const runner = makeBoundaryRunner(managed);
    const controller = new AbortController();
    let stopping = false;
    const manager = new ServerManager("linux", undefined, {
      ...runner, run: (effect) => stopping ? runner.runWithSignal(effect, controller.signal) : runner.run(effect),
    });
    try {
      await manager.start();
      vi.mocked(NodeFS.unlinkSync).mockClear();
      fakes.rename.mockImplementation((from) => {
        if (from !== lockPath) return;
        controller.abort();
        fakes.files.set(lockPath, JSON.stringify(foreignLock));
      });
      stopping = true;
      await expect(manager.stopServerHeldByLock()).rejects.toBeInstanceOf(Error);
      expect(fakes.files.get(lockPath)).toBe(JSON.stringify(foreignLock));
      expect([...fakes.files.keys()].filter((path) => path.endsWith(".removing"))).toEqual([]);
      expect(vi.mocked(NodeFS.unlinkSync).mock.calls.map(([path]) => fakes.path(path))).toEqual([
        expect.stringMatching(/\/\.server\.lock\.[^/]+\.removing$/),
      ]);
      expect(vi.mocked(process.kill).mock.calls).toEqual([[12345, 0], [-12345, 0]]);
    } finally {
      stopping = false;
      manager.shutdown();
      await managed.dispose();
    }
  });

  it("rechecks a foreign replacement after graceful shutdown before restart can force-kill", async () => {
    const managed = runtime();
    const manager = new ServerManager("linux", undefined, makeBoundaryRunner(managed));
    const requested = Promise.withResolvers<void>();
    const shutdown = Promise.withResolvers<Response>();
    try {
      await manager.start();
      vi.useFakeTimers();
      vi.mocked(process.kill).mockReturnValue(true);
      vi.mocked(fetch).mockImplementation((url) => {
        if (String(url).endsWith("/shutdown")) { requested.resolve(); return shutdown.promise; }
        return Promise.resolve(new Response(null, { status: 200 }));
      });
      const restart = manager.restart();
      await requested.promise;
      fakes.files.set(lockPath, JSON.stringify(foreignLock));
      let now = 0;
      vi.spyOn(Date, "now").mockImplementation(() => { now += 70_000; return now; });
      shutdown.resolve(new Response(null, { status: 200 }));
      await vi.runAllTimersAsync();
      await restart;
      expect(vi.mocked(process.kill).mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
      expect(fakes.files.get(lockPath)).toBe(JSON.stringify(foreignLock));
      expect(manager.reusedExisting).toBe(true);
      expect(manager.authToken).toBe("foreign-token");
      expect(fakes.spawn).toHaveBeenCalledTimes(1);
    } finally {
      shutdown.resolve(new Response(null, { status: 200 }));
      manager.shutdown();
      await managed.dispose();
    }
  });

  it("shares one child while an interrupted start waiter leaves the other start running", async () => {
    const managed = runtime();
    const runner = makeBoundaryRunner(managed);
    const controller = new AbortController();
    let firstWaiter = true;
    const manager = new ServerManager("linux", undefined, {
      ...runner, run: (effect) => firstWaiter ? runner.runWithSignal(effect, controller.signal) : runner.run(effect),
    });
    const probing = Promise.withResolvers<void>();
    const health = Promise.withResolvers<Response>();
    vi.mocked(fetch).mockImplementation(() => { probing.resolve(); return health.promise; });
    try {
      const first = manager.start();
      const interrupted = expect(first).rejects.toBeInstanceOf(Error);
      await probing.promise;
      firstWaiter = false;
      const second = manager.start();
      const settled = Promise.allSettled([second]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      controller.abort();
      await interrupted;
      expect(fakes.spawn).toHaveBeenCalledTimes(1);
      expect(vi.mocked(process.kill).mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
      expect([...fakes.files.keys()].filter((path) => path.includes("/server.starting/"))).toEqual([
        expect.stringMatching(/\/server\.starting\/[^/]+\.json$/),
      ]);
      health.resolve(new Response(null, { status: 200 }));
      await expect(second).resolves.toEqual({ port: 19600, authToken: "test-token" });
      await settled;
      expect(fakes.spawn).toHaveBeenCalledTimes(1);
      expect(child.listenerCount("exit")).toBe(1);
      expect([...fakes.files.keys()].filter((path) => path.includes("/server.starting/"))).toEqual([]);
    } finally {
      health.resolve(new Response(null, { status: 200 }));
      manager.shutdown();
      await managed.dispose();
    }
  });
});
