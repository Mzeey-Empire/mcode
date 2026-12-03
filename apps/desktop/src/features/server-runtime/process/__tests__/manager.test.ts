import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ---------------------------------------------------------------------------
// Mocks (vi.hoisted to avoid reference-before-initialization issues)
// ---------------------------------------------------------------------------

const refs = vi.hoisted(() => {
  let exitCallback: ((code: number | null) => void) | null = null;
  let isPackaged = false;

  const mockChildProcess = {
    on: vi.fn((event: string, cb: (code: number | null) => void) => {
      if (event === "exit") exitCallback = cb;
    }),
    unref: vi.fn(),
    pid: 12345,
    exitCode: null,
    signalCode: null,
  };

  // Shared existsSync spy used by "fs"/"node:fs" mocks.
  const existsSyncSpy = vi.fn((path) =>
    String(path).includes("mcode-bun") || String(path).includes("/test/bun"),
  );

  // Spy for resolveServerBinary — lets tests override the resolved binary path
  // directly without depending on node:fs mock aliasing behaviour.
  const resolveServerBinarySpy = vi.fn(
    (input: { isPackaged: boolean; execPath: string }) => input.execPath,
  );

  // Sizes only matter for the startup-failure file; every other path is missing.
  const missingFile = (): never => {
    const err = new Error("ENOENT: no such file or directory") as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  };
  const statSyncSpy = vi.fn(missingFile);

  return {
    mockChildProcess,
    existsSyncSpy,
    statSyncSpy,
    missingFile,
    resolveServerBinarySpy,
    getExitCallback: () => exitCallback,
    resetExitCallback: () => {
      exitCallback = null;
    },
    setIsPackaged: (v: boolean) => {
      isPackaged = v;
    },
    getIsPackaged: () => isPackaged,
  };
});

// Mock the binary resolver so tests can control the spawn target directly
// without depending on node:fs aliasing in the test environment.
vi.mock("../binary-resolver.js", () => ({
  resolveServerBinary: refs.resolveServerBinarySpy,
}));

vi.mock("electron", () => ({
  app: {
    get isPackaged() {
      return refs.getIsPackaged();
    },
    getPath: vi.fn().mockReturnValue("/tmp"),
    getVersion: vi.fn().mockReturnValue("0.1.0-test"),
  },
}));

vi.mock("child_process", () => ({
  spawn: vi.fn().mockReturnValue(refs.mockChildProcess),
  execFileSync: vi.fn(),
  execSync: vi.fn(),
}));

vi.mock("@mcode/shared", () => ({
  getMcodeDir: vi.fn().mockReturnValue("/tmp/mcode"),
}));

vi.mock("net", () => ({
  createServer: vi.fn().mockReturnValue({
    once: vi.fn(),
    listen: vi.fn((_port: number, _host: string, cb: () => void) => cb()),
    address: vi.fn().mockReturnValue({ port: 19600 }),
    close: vi.fn((cb: () => void) => cb()),
  }),
}));

// Single mock for both "fs" and "node:fs" (Vitest normalises them to the same
// module). binary-resolver imports existsSync from "node:fs", while manager
// imports from "fs"; the shared existsSyncSpy covers both.
vi.mock("node:fs", () => ({
  existsSync: refs.existsSyncSpy,
  readFileSync: vi.fn(() => {
    const err = new Error(
      "ENOENT: no such file or directory",
    ) as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  }),
  statSync: refs.statSyncSpy,
  renameSync: vi.fn(),
  linkSync: vi.fn(),
  mkdirSync: vi.fn(),
  readdirSync: vi.fn(() => ["owner.json"]),
  rmdirSync: vi.fn(),
  unlinkSync: vi.fn(),
  writeFileSync: vi.fn(),
  openSync: vi.fn(() => 99),
  createWriteStream: vi.fn(() => ({
    write: vi.fn(),
    end: vi.fn(),
    destroy: vi.fn(),
  })),
}));

vi.mock("fs/promises", () => ({
  readFile: vi.fn(() => {
    const err = new Error(
      "ENOENT: no such file or directory",
    ) as NodeJS.ErrnoException;
    err.code = "ENOENT";
    return Promise.reject(err);
  }),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Default lock file JSON returned after waitForReady. */
const LOCK_FILE_JSON = JSON.stringify({
  port: 19600,
  authToken: "test-auth-token",
  pid: 12345,
  startedAt: "2026-01-01T00:00:00.000Z",
  version: "0.1.0-test",
  ipcPath: "",
});
const TEST_PLATFORM: NodeJS.Platform = "linux";

/** Create lock data for a specific spawned child process. */
function lockFileJsonForPid(pid: number): string {
  return JSON.stringify({ ...JSON.parse(LOCK_FILE_JSON), pid });
}

/** Update the platform selected for this manager's explicit runtime boundary. */
function setManagerPlatform(manager: ServerManager, platform: NodeJS.Platform): void {
  Object.defineProperty(manager, "platform", { value: platform });
}

/**
 * Build the standard readFileSync mock sequence for a normal start():
 *  1. tryExistingServer: lock file -> ENOENT
 *  2. readServerHeapMb: settings.json -> ENOENT (use default heap)
 *  3. readAuthTokenFromLock: lock file -> return LOCK_FILE_JSON
 */
function setupDefaultReadFileMock() {
  const enoent = () => {
    const err = new Error(
      "ENOENT: no such file or directory",
    ) as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  };
  vi.mocked(NodeFS.readFileSync)
    .mockImplementationOnce(enoent) // tryExistingServer lock read
    .mockImplementationOnce(enoent); // readServerHeapMb settings.json read
  vi.mocked(NodeFSPromises.readFile).mockResolvedValueOnce(LOCK_FILE_JSON as never); // readAuthTokenFromLock (async)
}

// Mock fetch for health check
const originalFetch = globalThis.fetch;

import { ServerManager } from "../manager.js";
import { ServerStartupRefusedError } from "../startup-failure.js";
import * as Startup from "../startup.js";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeNet from "node:net";
import { STARTUP_DISK_FULL_EXIT_CODE, describeRefusal, type StartupRefusal } from "@mcode/contracts/startup-failure";
import { SERVER_HEAP_DEFAULT_MB, SERVER_HEAP_LEGACY_DEFAULT_MB } from "@mcode/contracts/models/settings";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("ServerManager", () => {
  let manager: ServerManager;
  let killSpy: ReturnType<typeof vi.spyOn<typeof process, "kill">>;

  beforeEach(() => {
    vi.clearAllMocks();
    killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
    vi.mocked(NodeChildProcess.execFileSync).mockReset().mockReturnValue("/test/bun\n");
    refs.resetExitCallback();
    manager = new ServerManager(TEST_PLATFORM);

    // Reset readFileSync fully (clears queued once-returns) then restore
    // the default throwing implementation so it simulates a missing file.
    vi.mocked(NodeFS.readFileSync)
      .mockReset()
      .mockImplementation(() => {
        const err = new Error(
          "ENOENT: no such file or directory",
        ) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      });

    // Reset async readFile (fs/promises) used by readAuthTokenFromLock
    vi.mocked(NodeFSPromises.readFile).mockReset();

    // Mock fetch: first call returns healthy (waitForReady); subsequent calls
    // also return ok so tryExistingServer health probes work too.
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue({ ok: true }) as unknown as typeof fetch;
    vi.mocked(NodeFS.existsSync).mockImplementation((path) =>
      String(path).includes("mcode-bun") || String(path).includes("/test/bun"),
    );

    setupDefaultReadFileMock();
  });

  afterEach(() => {
    manager.shutdown();
    killSpy.mockRestore();
    globalThis.fetch = originalFetch;
    delete process.env.MCODE_SERVER_HEAP_MB;
    refs.setIsPackaged(false);
    delete (process as Record<string, unknown>).resourcesPath;
    vi.mocked(NodeFS.existsSync).mockImplementation((path) =>
      String(path).includes("better_sqlite3"),
    );
  });

  // -----------------------------------------------------------------------
  // Basic spawn and property tests
  // -----------------------------------------------------------------------

  it("waits longer than one health poll for the server lock", async () => {
    vi.useFakeTimers();
    const lockAvailableAt = Date.now() + 300;
    vi.mocked(NodeFSPromises.readFile).mockReset().mockImplementation(async () => {
      if (Date.now() < lockAvailableAt) throw refs.missingFile();
      return LOCK_FILE_JSON;
    });

    try {
      const started = manager.start();
      const result = expect(started).resolves.toEqual({ port: 19600, authToken: "test-auth-token" });
      await vi.advanceTimersByTimeAsync(400);
      await result;
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts the server by spawning a detached child process", async () => {
    const result = await manager.start();

    expect(NodeChildProcess.spawn).toHaveBeenCalledOnce();
    const spawnCall = vi.mocked(NodeChildProcess.spawn).mock.calls[0];
    expect(spawnCall[0]).toBe("/test/bun");
    // The child writes directly to the log so its last error survives an early exit.
    const opts = spawnCall[2] as Record<string, unknown>;
    expect(opts.detached).toBe(true);
    const logStream = vi.mocked(NodeFS.createWriteStream).mock.results[0].value;
    expect(opts.stdio).toEqual(["ignore", logStream, logStream]);
    expect(result.port).toBe(19600);
    expect(result.authToken).toBe("test-auth-token");
    const portProbe = vi.mocked(NodeNet.createServer).mock.results[0]?.value;
    expect(portProbe.listen).toHaveBeenCalledWith(
      19600,
      "127.0.0.1",
      expect.any(Function),
    );
  });

  it("captures development server standard output and error in the log file", async () => {
    const previousRendererUrl = process.env.ELECTRON_RENDERER_URL;
    process.env.ELECTRON_RENDERER_URL = "http://localhost:5173";

    try {
      await manager.start();

      const spawnCall = vi.mocked(NodeChildProcess.spawn).mock.calls[0];
      const opts = spawnCall[2] as Record<string, unknown>;
      const logStream = vi.mocked(NodeFS.createWriteStream).mock.results[0].value;
      expect(opts.stdio).toEqual(["ignore", logStream, logStream]);
      expect(NodeFS.createWriteStream).toHaveBeenCalledWith(
        NodePath.join("/tmp/mcode", "server-stderr.log"),
        { fd: 99 },
      );
    } finally {
      if (previousRendererUrl === undefined) delete process.env.ELECTRON_RENDERER_URL;
      else process.env.ELECTRON_RENDERER_URL = previousRendererUrl;
    }
  });

  it("marks a new server spawned, then reports it healthy, for this launch", async () => {
    const events: string[] = [];
    manager = new ServerManager(TEST_PLATFORM, {
      launchId: crypto.randomUUID(),
      mark: (name) => events.push(name),
      healthy: (serverMode) => events.push(`healthy ${serverMode}`),
    });

    await manager.start();

    expect(events).toEqual(["serverSpawned", "healthy spawned"]);
  });

  it("fails startup 10 seconds after health when the lock read hangs, so no launch read goes out without a token", async () => {
    const events: string[] = [];
    manager = new ServerManager(TEST_PLATFORM, {
      launchId: crypto.randomUUID(),
      mark: vi.fn(),
      healthy: (serverMode) => events.push(`healthy ${serverMode}`),
    });
    vi.mocked(NodeFSPromises.readFile).mockReset().mockReturnValue(new Promise(() => {}) as never);
    vi.useFakeTimers();

    try {
      let settled = false;
      const starting = manager.start().finally(() => { settled = true; });
      const failure = expect(starting).rejects.toThrow("Server lock file not read within 10000ms");
      await vi.advanceTimersByTimeAsync(9_999);
      expect(events).toEqual(["healthy spawned"]);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await failure;
    } finally {
      vi.useRealTimers();
    }

    expect(manager.authToken).toBe("");
  });

  it("gives the launch ID to the first server only, so a respawned server cannot report the launch", async () => {
    const launchId = crypto.randomUUID();
    manager = new ServerManager(TEST_PLATFORM, { launchId, mark: vi.fn(), healthy: vi.fn() });
    await manager.start();
    vi.spyOn(manager, "stopServerHeldByLock").mockResolvedValue();
    vi.mocked(NodeFSPromises.readFile).mockResolvedValue(LOCK_FILE_JSON as never);
    vi.useFakeTimers();

    try {
      const restart = manager.restart();
      await vi.advanceTimersByTimeAsync(500);
      await restart;
    } finally {
      vi.useRealTimers();
    }

    const spawnedLaunchIds = vi.mocked(NodeChildProcess.spawn).mock.calls
      .map((call) => (call[2] as { env: Record<string, string> }).env.MCODE_LAUNCH_ID);
    expect(spawnedLaunchIds).toEqual([launchId, ""]);
  });

  it("calls unref() on the child process after spawning", async () => {
    await manager.start();
    expect(refs.mockChildProcess.unref).toHaveBeenCalledOnce();
  });

  it("exposes port and authToken as properties", async () => {
    await manager.start();

    expect(manager.port).toBe(19600);
    expect(manager.authToken).toBe("test-auth-token");
  });

  // -----------------------------------------------------------------------
  // Environment variables passed to spawn
  // -----------------------------------------------------------------------

  it("passes correct environment to spawn", async () => {
    // Ensure MCODE_AUTH_TOKEN is not present in the test environment so the
    // assertion below reflects what ServerManager sets, not a leaked env var.
    const savedToken = process.env.MCODE_AUTH_TOKEN;
    delete process.env.MCODE_AUTH_TOKEN;

    await manager.start();

    const spawnCall = vi.mocked(NodeChildProcess.spawn).mock.calls[0];
    const opts = spawnCall[2] as Record<string, unknown>;
    const env = opts.env as Record<string, string>;
    expect(env.MCODE_PORT).toBe("19600");
    expect(env.MCODE_MODE).toBe("desktop");
    expect(env.MCODE_SINGLE_INSTANCE).toBe("false");
    // Auth token is NOT set by ServerManager - it is read from the lock file
    expect(env.MCODE_AUTH_TOKEN).toBeUndefined();

    if (savedToken !== undefined) process.env.MCODE_AUTH_TOKEN = savedToken;
  });

  // -----------------------------------------------------------------------
  // Bun server arguments
  // -----------------------------------------------------------------------

  it("does not pass Electron V8 flags to the Bun server", async () => {
    await manager.start();

    const spawnCall = vi.mocked(NodeChildProcess.spawn).mock.calls[0];
    const args = spawnCall[1] as string[];
    expect(args).toHaveLength(1);
    expect(args[0]).toContain("server.cjs");
  });

  // -----------------------------------------------------------------------
  // Shutdown behaviour
  // -----------------------------------------------------------------------

  it("shutdown nulls the serverProcess reference without killing the process", async () => {
    await manager.start();

    manager.shutdown();

    // The child process mock has no kill() method - verifying it was not
    // called would throw. Instead confirm the manager no longer holds the ref
    // by checking that a subsequent shutdown is a no-op (no throw).
    expect(() => manager.shutdown()).not.toThrow();
  });

  it("shutdown is a no-op when no server is running", () => {
    expect(() => manager.shutdown()).not.toThrow();
  });

  // -----------------------------------------------------------------------
  // Exit callback / onUnexpectedExit
  // -----------------------------------------------------------------------

  it("handles process exit by clearing serverProcess reference", async () => {
    await manager.start();

    const exitCb = refs.getExitCallback();
    expect(exitCb).toBeDefined();
    exitCb!(0);

    // After exit, shutdown should be a no-op (reference already cleared)
    expect(() => manager.shutdown()).not.toThrow();
  });

  it("ends the packaged stderr stream after a normal server exit", async () => {
    const stderrStream = { write: vi.fn(), end: vi.fn(), destroy: vi.fn() };
    vi.mocked(NodeFS.createWriteStream).mockReturnValueOnce(stderrStream as never);

    await manager.start();
    refs.getExitCallback()!(0);

    expect(stderrStream.end).toHaveBeenCalledOnce();
  });

  it("calls onUnexpectedExit when the process exits without shutdown", async () => {
    const onCrash = vi.fn();
    manager.onUnexpectedExit = onCrash;
    await manager.start();

    const exitCb = refs.getExitCallback();
    exitCb!(1);

    expect(onCrash).toHaveBeenCalledWith(1);
  });

  it("does not call onUnexpectedExit after shutdown", async () => {
    const onCrash = vi.fn();
    manager.onUnexpectedExit = onCrash;
    await manager.start();

    manager.shutdown();

    const exitCb = refs.getExitCallback();
    exitCb!(0);

    expect(onCrash).not.toHaveBeenCalled();
  });

  it("suppresses the expected exit when forceReplace stops the current child", async () => {
    const onCrash = vi.fn();
    manager.onUnexpectedExit = onCrash;
    await manager.start();
    const exitCallback = refs.getExitCallback();
    vi.spyOn(manager, "stopServerHeldByLock").mockImplementation(async () => {
      exitCallback?.(0);
    });

    await manager.forceReplace();

    expect(onCrash).not.toHaveBeenCalled();
  });

  it("suppresses the expected exit when an ordinary restart replaces the child", async () => {
    const onCrash = vi.fn();
    manager.onUnexpectedExit = onCrash;
    await manager.start();
    const exitCallback = refs.getExitCallback();
    vi.spyOn(manager, "stopServerHeldByLock").mockImplementation(async () => {
      exitCallback?.(0);
    });
    vi.spyOn(
      manager as unknown as {
        startServer(): Promise<{ port: number; authToken: string }>;
      },
      "startServer",
    ).mockResolvedValue({
      port: 19600,
      authToken: "replacement-token",
    });
    vi.useFakeTimers();

    try {
      const restart = manager.restart();
      await vi.advanceTimersByTimeAsync(500);
      await restart;
    } finally {
      vi.useRealTimers();
    }

    expect(onCrash).not.toHaveBeenCalled();
  });

  it("suppresses the expected exit when a version mismatch replaces the child", async () => {
    const onCrash = vi.fn();
    manager.onUnexpectedExit = onCrash;
    await manager.start();
    const exitCallback = refs.getExitCallback();
    vi.mocked(NodeFS.readFileSync)
      .mockReset()
      .mockReturnValue(
        JSON.stringify({ ...JSON.parse(LOCK_FILE_JSON), version: "0.0.0" }),
      );
    vi.mocked(NodeFSPromises.readFile)
      .mockReset()
      .mockResolvedValueOnce(LOCK_FILE_JSON as never);
    vi.spyOn(manager, "stopServerHeldByLock").mockImplementation(async () => {
      exitCallback?.(0);
    });

    await manager.start();

    expect(onCrash).not.toHaveBeenCalled();
  });

  it("clears a version-replacement marker when the replacement fails to spawn", async () => {
    const onCrash = vi.fn();
    manager.onUnexpectedExit = onCrash;
    await manager.start();
    const exitCallback = refs.getExitCallback();
    vi.mocked(NodeFS.readFileSync)
      .mockReset()
      .mockReturnValue(
        JSON.stringify({ ...JSON.parse(LOCK_FILE_JSON), version: "0.0.0" }),
      );
    vi.mocked(NodeChildProcess.spawn).mockImplementationOnce(() => {
      throw new Error("replacement spawn failed");
    });
    vi.spyOn(manager, "stopServerHeldByLock").mockResolvedValue();

    await expect(manager.start()).rejects.toThrow("replacement spawn failed");

    exitCallback?.(1);
    expect(onCrash).toHaveBeenCalledWith(1);
  });

  it("clears an ordinary restart marker when replacement startup fails", async () => {
    const onCrash = vi.fn();
    manager.onUnexpectedExit = onCrash;
    await manager.start();
    const exitCallback = refs.getExitCallback();
    vi.spyOn(manager, "stopServerHeldByLock").mockResolvedValue();
    vi.spyOn(
      manager as unknown as {
        startServer(): Promise<{ port: number; authToken: string }>;
      },
      "startServer",
    ).mockRejectedValue(new Error("start failed"));
    vi.useFakeTimers();

    try {
      const restart = manager.restart();
      const rejectedRestart = expect(restart).rejects.toThrow("start failed");
      await vi.advanceTimersByTimeAsync(500);
      await rejectedRestart;
    } finally {
      vi.useRealTimers();
    }

    exitCallback?.(1);
    expect(onCrash).toHaveBeenCalledWith(1);
  });

  it("suppresses only the planned old child during a planned restart", async () => {
    const onCrash = vi.fn();
    manager.onUnexpectedExit = onCrash;
    const oldChild = {
      on: vi.fn((event: string, callback: (code: number | null) => void) => {
        if (event === "exit") oldChild.exit = callback;
      }),
      unref: vi.fn(),
      pid: 54321,
      exitCode: null,
      signalCode: null,
      exit: undefined as ((code: number | null) => void) | undefined,
    };
    const newChild = {
      on: vi.fn((event: string, callback: (code: number | null) => void) => {
        if (event === "exit") newChild.exit = callback;
      }),
      unref: vi.fn(),
      pid: 54322,
      exitCode: null,
      signalCode: null,
      exit: undefined as ((code: number | null) => void) | undefined,
    };
    vi.mocked(NodeChildProcess.spawn)
      .mockImplementationOnce(() => oldChild as never)
      .mockImplementationOnce(() => newChild as never);
    vi.mocked(NodeFSPromises.readFile)
      .mockReset()
      .mockResolvedValueOnce(lockFileJsonForPid(54321) as never);
    await manager.start();

    const restart = vi
      .spyOn(manager, "restart")
      .mockImplementation(async () => {
        oldChild.exit?.(0);
        vi.mocked(NodeFSPromises.readFile)
          .mockReset()
          .mockResolvedValueOnce(lockFileJsonForPid(54322) as never);
        await manager.start();
        newChild.exit?.(1);
      });

    await manager.restartPlanned();

    expect(restart).toHaveBeenCalledOnce();
    expect(onCrash).toHaveBeenCalledOnce();
    expect(onCrash).toHaveBeenCalledWith(1);
  });

  it("coalesces concurrent planned restart requests", async () => {
    const restart = vi
      .spyOn(manager, "restart")
      .mockImplementation(
        () => new Promise<void>((resolve) => setImmediate(resolve)),
      );

    const first = manager.restartPlanned();
    const second = manager.restartPlanned();

    expect(restart).toHaveBeenCalledOnce();
    await expect(Promise.all([first, second])).resolves.toEqual([
      undefined,
      undefined,
    ]);
  });

  it("coalesces concurrent restarts into one server startup", async () => {
    await manager.start();
    const stop = vi
      .spyOn(manager, "stopServerHeldByLock")
      .mockResolvedValue();
    vi.mocked(NodeFSPromises.readFile).mockResolvedValue(
      LOCK_FILE_JSON as never,
    );
    vi.useFakeTimers();

    try {
      const first = manager.restart();
      const second = manager.restart();
      await vi.advanceTimersByTimeAsync(500);
      await Promise.all([first, second]);
    } finally {
      vi.useRealTimers();
    }

    expect(stop).toHaveBeenCalledOnce();
    expect(vi.mocked(NodeChildProcess.spawn)).toHaveBeenCalledTimes(2);
  });

  it("lets a concurrent restart join an in-flight start without replacing the server", async () => {
    const stop = vi
      .spyOn(manager, "stopServerHeldByLock")
      .mockResolvedValue();
    const start = manager.start();
    const restart = manager.restart();

    await Promise.all([start, restart]);

    expect(stop).not.toHaveBeenCalled();
    expect(vi.mocked(NodeChildProcess.spawn)).toHaveBeenCalledTimes(1);
  });

  it("reports a real crash after a planned restart joins an in-flight reuse", async () => {
    await manager.start();
    const exitCallback = refs.getExitCallback();
    const onUnexpectedExit = vi.fn();
    manager.onUnexpectedExit = onUnexpectedExit;
    vi.mocked(NodeFS.readFileSync).mockReset().mockReturnValue(LOCK_FILE_JSON);
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);

    try {
      const start = manager.start();
      const planned = manager.restartPlanned();
      await Promise.all([start, planned]);
    } finally {
      killSpy.mockRestore();
    }

    exitCallback?.(1);
    expect(onUnexpectedExit).toHaveBeenCalledWith(1);
  });

  it("rejects a planned restart when the server is unowned", async () => {
    const restart = vi.spyOn(manager, "restart");
    (manager as unknown as { _reusedExisting: boolean })._reusedExisting = true;

    await expect(manager.restartPlanned()).rejects.toThrow("unowned server");
    expect(restart).not.toHaveBeenCalled();
  });

  it("does not suppress an old child after a planned restart fails", async () => {
    const onCrash = vi.fn();
    manager.onUnexpectedExit = onCrash;
    const oldChild = {
      on: vi.fn((event: string, callback: (code: number | null) => void) => {
        if (event === "exit") oldChild.exit = callback;
      }),
      unref: vi.fn(),
      pid: 54323,
      exitCode: null,
      signalCode: null,
      exit: undefined as ((code: number | null) => void) | undefined,
    };
    vi.mocked(NodeChildProcess.spawn).mockImplementationOnce(() => oldChild as never);
    vi.mocked(NodeFSPromises.readFile)
      .mockReset()
      .mockResolvedValueOnce(lockFileJsonForPid(54323) as never);
    await manager.start();
    vi.spyOn(manager, "restart").mockRejectedValue(
      new Error("planned restart failed"),
    );

    await expect(manager.restartPlanned()).rejects.toThrow(
      "planned restart failed",
    );
    oldChild.exit?.(9);

    expect(onCrash).toHaveBeenCalledWith(9);
  });

  it("clears a late planned old-child exit marker without touching the replacement", async () => {
    const onCrash = vi.fn();
    manager.onUnexpectedExit = onCrash;
    const oldChild = {
      on: vi.fn((event: string, callback: (code: number | null) => void) => {
        if (event === "exit") oldChild.exit = callback;
      }),
      unref: vi.fn(),
      pid: 54324,
      exitCode: null,
      signalCode: null,
      exit: undefined as ((code: number | null) => void) | undefined,
    };
    const replacement = {
      on: vi.fn(),
      unref: vi.fn(),
      pid: 54325,
      exitCode: null,
      signalCode: null,
    };
    vi.mocked(NodeChildProcess.spawn)
      .mockImplementationOnce(() => oldChild as never)
      .mockImplementationOnce(() => replacement as never);
    vi.mocked(NodeFSPromises.readFile)
      .mockReset()
      .mockResolvedValueOnce(lockFileJsonForPid(54324) as never);
    await manager.start();
    vi.mocked(NodeFSPromises.readFile)
      .mockReset()
      .mockResolvedValueOnce(lockFileJsonForPid(54325) as never);
    vi.spyOn(manager, "restart").mockImplementation(() =>
      manager.start().then(() => undefined),
    );

    await manager.restartPlanned();
    oldChild.exit?.(4);

    expect(onCrash).not.toHaveBeenCalled();
  });

  // -----------------------------------------------------------------------
  // Heap size configuration
  // -----------------------------------------------------------------------

  it("does not consume heap settings in the Electron launcher", async () => {
    // Re-sequence readFileSync: lock ENOENT, then settings.json with custom heap.
    // readAuthTokenFromLock uses async readFile (fs/promises), set up separately.
    vi.mocked(NodeFS.readFileSync).mockReset();
    const enoent = () => {
      const err = new Error("ENOENT") as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    };
    vi.mocked(NodeFS.readFileSync)
      .mockImplementationOnce(enoent) // tryExistingServer
      .mockReturnValueOnce(
        JSON.stringify({ server: { memory: { heapMb: 1024 } } }),
      ); // settings.json
    vi.mocked(NodeFSPromises.readFile).mockResolvedValueOnce(LOCK_FILE_JSON as never); // readAuthTokenFromLock
    await manager.start();

    const spawnCall = vi.mocked(NodeChildProcess.spawn).mock.calls[0];
    const args = spawnCall[1] as string[];
    expect(args).not.toContain("--max-old-space-size=1024");
  });

  it("does not translate the legacy heap default into a Bun flag", async () => {
    vi.mocked(NodeFS.readFileSync).mockReset();
    const enoent = () => {
      const err = new Error("ENOENT") as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    };
    vi.mocked(NodeFS.readFileSync)
      .mockImplementationOnce(enoent)
      .mockReturnValueOnce(
        JSON.stringify({
          server: { memory: { heapMb: SERVER_HEAP_LEGACY_DEFAULT_MB } },
        }),
      );
    vi.mocked(NodeFSPromises.readFile).mockResolvedValueOnce(LOCK_FILE_JSON as never);
    await manager.start();

    const spawnCall = vi.mocked(NodeChildProcess.spawn).mock.calls[0];
    const args = spawnCall[1] as string[];
    expect(args).not.toContain(`--max-old-space-size=${SERVER_HEAP_DEFAULT_MB}`);
  });

  it("does not turn MCODE_SERVER_HEAP_MB into a Bun V8 flag", async () => {
    process.env.MCODE_SERVER_HEAP_MB = "2048";

    await manager.start();

    const spawnCall = vi.mocked(NodeChildProcess.spawn).mock.calls[0];
    const args = spawnCall[1] as string[];
    expect(args).not.toContain("--max-old-space-size=2048");
  });

  it("leaves memory policy validation to the Bun server settings service", async () => {
    process.env.MCODE_SERVER_HEAP_MB = "invalid";

    vi.mocked(NodeFS.readFileSync).mockReset();
    const enoent = () => {
      const err = new Error("ENOENT") as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    };
    vi.mocked(NodeFS.readFileSync).mockImplementationOnce(enoent);
    vi.mocked(NodeFSPromises.readFile).mockResolvedValueOnce(LOCK_FILE_JSON as never);

    await manager.start();

    const spawnCall = vi.mocked(NodeChildProcess.spawn).mock.calls[0];
    const args = spawnCall[1] as string[];
    expect(args).not.toContain("--max-old-space-size=1024");
  });

  // -----------------------------------------------------------------------
  // Packaged vs dev entry path branching
  // -----------------------------------------------------------------------

  it("spawns the bundled server.cjs without ts-loader when app.isPackaged is false", async () => {
    await manager.start();

    const spawnCall = vi.mocked(NodeChildProcess.spawn).mock.calls[0];
    const args = spawnCall[1] as string[];
    expect(
      args.some(
        (arg) =>
          arg.includes("dist") &&
          arg.includes("server") &&
          arg.endsWith("server.cjs"),
      ),
    ).toBe(true);
    expect(args.join(" ")).not.toContain("tsx");
    expect(args.join(" ")).not.toContain("--import");
  });

  it("uses Bun for the server and keeps Electron as the explicit PTY host in development", async () => {
    await manager.start();

    const spawnCall = vi.mocked(NodeChildProcess.spawn).mock.calls[0];
    const options = spawnCall[2] as { env: Record<string, string> };
    expect(spawnCall[0]).toBe("/test/bun");
    expect(options.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(options.env.MCODE_PTY_HOST_EXECUTABLE).toBe(process.execPath);
  });

  it("resolves a Windows Bun shim to the runtime executable before spawning", async () => {
    manager = new ServerManager("win32");
    vi.mocked(NodeChildProcess.execFileSync)
      .mockReset()
      .mockReturnValueOnce("C:\\Users\\test\\scoop\\shims\\bun.exe\n")
      .mockReturnValueOnce("C:\\Users\\test\\scoop\\apps\\bun\\1.4.0\\bun.exe\n");
    vi.mocked(NodeFS.existsSync).mockImplementation((path) =>
      String(path).includes("mcode-bun") || String(path).includes("bun.exe"),
    );

    await manager.start();

    expect(NodeChildProcess.spawn).toHaveBeenCalledWith(
      "C:\\Users\\test\\scoop\\apps\\bun\\1.4.0\\bun.exe",
      expect.any(Array),
      expect.any(Object),
    );
  });

  it("spawns the bundled server.cjs when app.isPackaged is true", async () => {
    refs.setIsPackaged(true);
    Object.defineProperty(process, "resourcesPath", {
      value: "/test/resources",
      configurable: true,
      writable: true,
    });
    refs.resolveServerBinarySpy.mockReturnValue("/test/resources/bin/mcode-server");

    await manager.start();

    const spawnCall = vi.mocked(NodeChildProcess.spawn).mock.calls[0];
    const args = spawnCall[1] as string[];
    expect(args.join(" ")).toContain("server.cjs");
  });

  it("uses the staged Bun runtime in packaged builds", async () => {
    refs.setIsPackaged(true);
    Object.defineProperty(process, "resourcesPath", {
      value: "/test/resources",
      configurable: true,
      writable: true,
    });
    refs.resolveServerBinarySpy.mockReturnValue("/test/resources/bin/mcode-server");

    await manager.start();

    const spawnCall = vi.mocked(NodeChildProcess.spawn).mock.calls[0];
    expect(spawnCall[0]).toBe(NodePath.resolve("/test/resources", "bin", "mcode-bun"));
    expect(spawnCall[1]).toEqual([expect.stringContaining("server.cjs")]);
  });

  it("fails before spawn when the packaged Electron PTY host is missing", async () => {
    refs.setIsPackaged(true);
    Object.defineProperty(process, "resourcesPath", {
      value: "/test/resources",
      configurable: true,
      writable: true,
    });
    refs.resolveServerBinarySpy.mockReturnValue(process.execPath);

    await expect(manager.start()).rejects.toThrow("Packaged Electron PTY host not found");

    expect(refs.resolveServerBinarySpy).toHaveBeenCalledWith({
      isPackaged: true,
      execPath: process.execPath,
      resourcesPath: "/test/resources",
      platform: TEST_PLATFORM,
    });
    expect(NodeChildProcess.spawn).not.toHaveBeenCalled();
  });

  it("uses renamed binary when packaged and mcode-server binary exists", async () => {
    refs.setIsPackaged(true);
    Object.defineProperty(process, "resourcesPath", {
      value: "/test/resources",
      configurable: true,
      writable: true,
    });
    const expectedBinary = "/test/resources/bin/mcode-server";
    // Resolver returns the renamed binary when it exists
    refs.resolveServerBinarySpy.mockReturnValue(expectedBinary);

    await manager.start();

    expect(refs.resolveServerBinarySpy).toHaveBeenCalledWith({
      isPackaged: true,
      execPath: process.execPath,
      resourcesPath: "/test/resources",
      platform: TEST_PLATFORM,
    });
    const spawnCall = vi.mocked(NodeChildProcess.spawn).mock.calls[0];
    expect(spawnCall[0]).toBe(NodePath.resolve("/test/resources", "bin", "mcode-bun"));
    const opts = spawnCall[2] as { env: Record<string, string> };
    expect(opts.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(opts.env.MCODE_PTY_HOST_EXECUTABLE).toBe(expectedBinary);
  });

  it("fails before spawn when the packaged Bun runtime is unavailable", async () => {
    refs.setIsPackaged(true);
    Object.defineProperty(process, "resourcesPath", {
      value: "/test/resources",
      configurable: true,
      writable: true,
    });
    vi.mocked(NodeFS.existsSync).mockReturnValue(false);

    await expect(manager.start()).rejects.toThrow("Packaged Bun runtime not found");
    expect(NodeChildProcess.spawn).not.toHaveBeenCalled();
  });

  // -----------------------------------------------------------------------
  // forceReplace
  // -----------------------------------------------------------------------

  it("stops a spawned server whose start has not finished", async () => {
    vi.useFakeTimers();
    vi.spyOn(manager, "isHealthy").mockResolvedValue(false);
    const killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
    const onUnexpectedExit = vi.fn();
    manager.onUnexpectedExit = onUnexpectedExit;

    try {
      const startup = manager.start();
      const rejection = expect(startup).rejects.toThrow(
        "Server process exited before becoming ready",
      );
      await vi.advanceTimersByTimeAsync(0);

      manager.stopStartingServer();

      expect(killSpy).toHaveBeenCalledWith(-12345, "SIGKILL");
      refs.getExitCallback()!(1);
      await vi.advanceTimersByTimeAsync(200);
      await rejection;
      expect(onUnexpectedExit).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("leaves a started server to the lock-file stop", async () => {
    const killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
    try {
      await manager.start();
      vi.mocked(NodeChildProcess.execFileSync).mockClear();
      killSpy.mockClear();

      manager.stopStartingServer();

      expect(killSpy).not.toHaveBeenCalled();
      expect(NodeChildProcess.execFileSync).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });

  it("does not spawn a server after a quit cancels the start", async () => {
    manager.stopStartingServer();

    await expect(manager.start()).rejects.toThrow(
      "Server start was cancelled because the app is quitting",
    );
    expect(NodeChildProcess.spawn).not.toHaveBeenCalled();
    expect(NodeFS.rmdirSync).toHaveBeenCalledWith(
      NodePath.join("/tmp/mcode", "server.starting"),
    );
  });

  it("does not spawn a server when a quit cancels the start during a startup sentinel wait", async () => {
    vi.useFakeTimers();
    const sentinelWaitStarted = Promise.withResolvers<void>();
    const sentinelHeld = () => {
      throw Object.assign(new Error("Startup sentinel held"), { code: "EEXIST" });
    };
    vi.mocked(NodeFS.mkdirSync)
      .mockImplementationOnce(sentinelHeld)
      .mockImplementationOnce(() => {
        sentinelWaitStarted.resolve();
        sentinelHeld();
      });

    try {
      const start = manager.start();
      const rejection = expect(start).rejects.toThrow(
        "Server start was cancelled because the app is quitting",
      );
      await sentinelWaitStarted.promise;
      manager.stopStartingServer();
      await vi.runAllTimersAsync();

      await rejection;
      expect(NodeChildProcess.spawn).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not spawn a server when a quit cancels the start during the port search", async () => {
    const portSearch = Promise.withResolvers<number>();
    const portSearchStarted = Promise.withResolvers<void>();
    const findPort = vi.spyOn(Startup, "findAvailablePort").mockImplementationOnce(() => {
      portSearchStarted.resolve();
      return portSearch.promise;
    });

    try {
      const start = manager.start();
      await portSearchStarted.promise;
      manager.stopStartingServer();
      portSearch.resolve(19600);

      await expect(start).rejects.toThrow(
        "Server start was cancelled because the app is quitting",
      );
      expect(NodeChildProcess.spawn).not.toHaveBeenCalled();
    } finally {
      findPort.mockRestore();
    }
  });

  it("forceReplace sends POST /shutdown to the running server", async () => {
    // Lock file exists with a running server
    vi.mocked(NodeFS.existsSync).mockReturnValue(true);
    vi.mocked(NodeFS.readFileSync).mockReset().mockReturnValue(LOCK_FILE_JSON);

    // process.kill returns normally (server is alive) then throws (server dead)
    const killSpy = vi
      .spyOn(process, "kill")
      .mockImplementationOnce(() => true as never); // alive check
    // Keep both the process and its group absent during shutdown polling.
    killSpy.mockImplementation(() => {
      throw new Error("ESRCH");
    });

    await manager.forceReplace();

    expect(globalThis.fetch).toHaveBeenCalledWith(
      "http://127.0.0.1:19600/shutdown",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer test-auth-token",
          "X-Mcode-Shutdown-Reason": "desktop-update-exit",
        }),
      }),
    );

    killSpy.mockRestore();
  });

  it("stopServerHeldByLock matches forceReplace shutdown behavior", async () => {
    vi.mocked(NodeFS.existsSync).mockReturnValue(true);
    vi.mocked(NodeFS.readFileSync).mockReset().mockReturnValue(LOCK_FILE_JSON);
    const killSpy = vi
      .spyOn(process, "kill")
      .mockImplementationOnce(() => true as never);
    killSpy.mockImplementation(() => {
      throw new Error("ESRCH");
    });

    await manager.stopServerHeldByLock();

    expect(globalThis.fetch).toHaveBeenCalledWith(
      "http://127.0.0.1:19600/shutdown",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer test-auth-token",
          "X-Mcode-Shutdown-Reason": "desktop-update-exit",
        }),
      }),
    );
    killSpy.mockRestore();
  });

  it("rejects a lock with an invalid PID before probing or stopping it", async () => {
    vi.mocked(NodeFS.existsSync).mockReturnValue(true);
    vi.mocked(NodeFS.readFileSync)
      .mockReset()
      .mockReturnValue(
        JSON.stringify({ ...JSON.parse(LOCK_FILE_JSON), pid: 0 }),
      );
    const killSpy = vi.spyOn(process, "kill").mockReturnValue(true as never);

    try {
      await expect(manager.stopServerHeldByLock()).rejects.toThrow(
        "Invalid server lock file",
      );

      expect(killSpy).not.toHaveBeenCalled();
      expect(globalThis.fetch).not.toHaveBeenCalled();
      expect(NodeFS.unlinkSync).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });

  it("allows the server to finish terminal cleanup before the desktop fallback", async () => {
    vi.useFakeTimers();
    vi.mocked(NodeFS.existsSync).mockReturnValue(true);
    vi.mocked(NodeFS.readFileSync).mockReset().mockReturnValue(LOCK_FILE_JSON);
    setManagerPlatform(manager, "win32");
    const started = Date.now();
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
      if (Date.now() - started >= 30_000) {
        throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      }
      return true;
    });
    try {
      const stopped = manager.stopServerHeldByLock();
      await vi.advanceTimersByTimeAsync(30_200);
      await stopped;
      expect(NodeChildProcess.execFileSync).not.toHaveBeenCalled();
      expect(NodeFS.unlinkSync).toHaveBeenCalledOnce();
    } finally {
      killSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("rejects malformed lock JSON and preserves the lock file", async () => {
    vi.mocked(NodeFS.existsSync).mockReturnValue(true);
    vi.mocked(NodeFS.readFileSync).mockReset().mockReturnValue("{ malformed");

    await expect(manager.stopServerHeldByLock()).rejects.toThrow(
      "Unable to read server lock file",
    );
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(NodeFS.unlinkSync).not.toHaveBeenCalled();
  });

  it("rejects an unreadable lock and preserves the lock file", async () => {
    vi.mocked(NodeFS.existsSync).mockReturnValue(true);
    const denied = Object.assign(new Error("EACCES"), { code: "EACCES" });
    vi.mocked(NodeFS.readFileSync)
      .mockReset()
      .mockImplementation(() => {
        throw denied;
      });

    await expect(manager.stopServerHeldByLock()).rejects.toThrow(
      "Unable to read server lock file",
    );
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(NodeFS.unlinkSync).not.toHaveBeenCalled();
  });

  it("preserves a foreign port-band lock without probing or stopping it", async () => {
    vi.mocked(NodeFS.existsSync).mockReturnValue(true);
    vi.mocked(NodeFS.readFileSync)
      .mockReset()
      .mockReturnValue(
        JSON.stringify({ ...JSON.parse(LOCK_FILE_JSON), port: 19500 }),
      );
    const killSpy = vi.spyOn(process, "kill");

    try {
      await manager.stopServerHeldByLock();

      expect(globalThis.fetch).not.toHaveBeenCalled();
      expect(killSpy).not.toHaveBeenCalled();
      expect(NodeFS.unlinkSync).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });

  it("refuses to force-kill a live process it does not own", async () => {
    vi.mocked(NodeFS.existsSync).mockReturnValue(true);
    vi.mocked(NodeFS.readFileSync).mockReset().mockReturnValue(LOCK_FILE_JSON);
    const killSpy = vi.spyOn(process, "kill").mockReturnValue(true as never);
    let now = 1000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      now += 5000;
      return now;
    });

    try {
      await expect(manager.stopServerHeldByLock()).rejects.toThrow(
        "refusing to terminate unrelated process",
      );
      expect(NodeChildProcess.execFileSync).not.toHaveBeenCalled();
      expect(NodeFS.unlinkSync).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      dateSpy.mockRestore();
    }
  });

  it("keeps the lock and reports Windows tree-kill failure", async () => {
    vi.mocked(NodeFS.existsSync).mockReturnValue(true);
    vi.mocked(NodeFS.readFileSync).mockReset().mockReturnValue(LOCK_FILE_JSON);
    vi.mocked(NodeChildProcess.execFileSync).mockImplementation(() => {
      throw new Error("taskkill failed");
    });
    (manager as unknown as { serverProcess: unknown }).serverProcess =
      refs.mockChildProcess;
    (
      manager as unknown as { ownedServerIdentity: unknown }
    ).ownedServerIdentity = JSON.parse(LOCK_FILE_JSON);
    (
      manager as unknown as { ownedServerProcess: unknown }
    ).ownedServerProcess = refs.mockChildProcess;
    const killSpy = vi.spyOn(process, "kill").mockReturnValue(true as never);
    setManagerPlatform(manager, "win32");
    let now = 1000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      now += 5000;
      return now;
    });

    try {
      await expect(manager.stopServerHeldByLock()).rejects.toThrow(
        "Failed to terminate server process tree 12345",
      );
      expect(NodeFS.unlinkSync).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      dateSpy.mockRestore();
    }
  });

  it("kills the owned POSIX process group and treats ESRCH as success", async () => {
    vi.mocked(NodeFS.existsSync).mockReturnValue(true);
    vi.mocked(NodeFS.readFileSync).mockReset().mockReturnValue(LOCK_FILE_JSON);
    (manager as unknown as { serverProcess: unknown }).serverProcess =
      refs.mockChildProcess;
    (
      manager as unknown as { ownedServerIdentity: unknown }
    ).ownedServerIdentity = JSON.parse(LOCK_FILE_JSON);
    (
      manager as unknown as { ownedServerProcess: unknown }
    ).ownedServerProcess = refs.mockChildProcess;
    setManagerPlatform(manager, "linux");
    const killSpy = vi.spyOn(process, "kill").mockImplementation((pid) => {
      if (pid < 0) {
        const error = Object.assign(new Error("ESRCH"), { code: "ESRCH" });
        throw error;
      }
      return true as never;
    });
    let now = 1000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      now += 5000;
      return now;
    });

    try {
      await manager.stopServerHeldByLock();

      expect(killSpy).toHaveBeenCalledWith(-12345, "SIGKILL");
      expect(NodeFS.unlinkSync).toHaveBeenCalledOnce();
    } finally {
      killSpy.mockRestore();
      dateSpy.mockRestore();
    }
  });

  it("refuses a PID-reused POSIX process group after the owned leader exits", async () => {
    await manager.start();
    refs.getExitCallback()!(1);

    vi.mocked(NodeFS.existsSync).mockReturnValue(true);
    vi.mocked(NodeFS.readFileSync).mockReset().mockReturnValue(LOCK_FILE_JSON);
    vi.mocked(NodeFS.unlinkSync).mockReset();
    setManagerPlatform(manager, "linux");
    const killSpy = vi
      .spyOn(process, "kill")
      .mockImplementation((pid, signal) => {
        if (pid > 0) {
          const error = Object.assign(new Error("ESRCH"), { code: "ESRCH" });
          throw error;
        }
        if (signal === 0) {
          return true as never;
        }
        return true as never;
      });
    let now = 1000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      now += 5000;
      return now;
    });

    try {
      await expect(manager.stopServerHeldByLock()).rejects.toThrow(
        "refusing to terminate unrelated process",
      );

      expect(killSpy).not.toHaveBeenCalledWith(-12345, "SIGKILL");
      expect(NodeFS.unlinkSync).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      dateSpy.mockRestore();
    }
  });

  it("refuses a PID-reused Windows process after the owned child exits", async () => {
    await manager.start();
    refs.getExitCallback()!(1);

    vi.mocked(NodeFS.existsSync).mockReturnValue(true);
    vi.mocked(NodeFS.readFileSync).mockReset().mockReturnValue(LOCK_FILE_JSON);
    vi.mocked(NodeChildProcess.execFileSync).mockReset();
    setManagerPlatform(manager, "win32");
    const killSpy = vi.spyOn(process, "kill").mockReturnValue(true as never);
    let now = 1000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      now += 5000;
      return now;
    });

    try {
      await expect(manager.stopServerHeldByLock()).rejects.toThrow(
        "refusing to terminate unrelated process",
      );

      expect(NodeChildProcess.execFileSync).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      dateSpy.mockRestore();
    }
  });

  it("preserves an unknown lock when its leader is dead but POSIX group remains", async () => {
    vi.mocked(NodeFS.existsSync).mockReturnValue(true);
    vi.mocked(NodeFS.readFileSync).mockReset().mockReturnValue(LOCK_FILE_JSON);
    setManagerPlatform(manager, "linux");
    const killSpy = vi.spyOn(process, "kill").mockImplementation((pid) => {
      if (pid > 0) {
        const error = Object.assign(new Error("ESRCH"), { code: "ESRCH" });
        throw error;
      }
      return true as never;
    });
    let now = 1000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      now += 5000;
      return now;
    });

    try {
      await expect(manager.stopServerHeldByLock()).rejects.toThrow(
        "refusing to terminate unrelated process",
      );
      expect(killSpy).not.toHaveBeenCalledWith(-12345, "SIGKILL");
      expect(NodeFS.unlinkSync).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      dateSpy.mockRestore();
    }
  });

  it("does not unlink a lock replaced while shutdown was in progress", async () => {
    vi.mocked(NodeFS.existsSync).mockReturnValue(true);
    const replacement = JSON.stringify({
      ...JSON.parse(LOCK_FILE_JSON),
      authToken: "replacement-token",
    });
    vi.mocked(NodeFS.readFileSync)
      .mockReset()
      .mockReturnValueOnce(LOCK_FILE_JSON)
      .mockReturnValueOnce(replacement);
    const killSpy = vi
      .spyOn(process, "kill")
      .mockImplementationOnce(() => true as never)
      .mockImplementation(() => {
        const error = Object.assign(new Error("ESRCH"), { code: "ESRCH" });
        throw error;
      });

    try {
      await manager.stopServerHeldByLock();

      expect(NodeFS.unlinkSync).not.toHaveBeenCalledWith(
        NodePath.join("/tmp/mcode", "server.lock"),
      );
    } finally {
      killSpy.mockRestore();
    }
  });

  it("does not signal a replacement lock after the owned child exits", async () => {
    await manager.start();
    refs.getExitCallback()!(1);

    const replacement = JSON.stringify({
      ...JSON.parse(LOCK_FILE_JSON),
      authToken: "replacement-token",
    });
    vi.mocked(NodeFS.existsSync).mockReturnValue(true);
    vi.mocked(NodeFS.readFileSync).mockReset().mockReturnValue(replacement);
    vi.mocked(NodeFS.unlinkSync).mockReset();
    globalThis.fetch = vi.fn() as unknown as typeof fetch;
    const killSpy = vi.spyOn(process, "kill").mockReturnValue(true as never);

    try {
      await manager.stopServerHeldByLock();

      expect(globalThis.fetch).not.toHaveBeenCalled();
      expect(killSpy).not.toHaveBeenCalled();
      expect(NodeFS.unlinkSync).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });

  it("forceReplace polls PID until process exits", async () => {
    vi.mocked(NodeFS.existsSync).mockReturnValue(true);
    vi.mocked(NodeFS.readFileSync).mockReset().mockReturnValue(LOCK_FILE_JSON);

    // process.kill sequence during poll loop and force-kill check:
    // call 1 = alive (poll continues), call 2 = alive (poll continues),
    // call 3 = throws ESRCH (poll breaks), subsequent = throws (dead)
    const killSpy = vi
      .spyOn(process, "kill")
      .mockImplementation(() => {
        throw new Error("ESRCH");
      }) // default: dead
      .mockImplementationOnce(() => true as never) // poll: alive
      .mockImplementationOnce(() => true as never) // poll: alive
      .mockImplementationOnce(() => {
        throw new Error("ESRCH");
      }); // poll: dead, breaks loop

    try {
      await manager.forceReplace();

      expect(globalThis.fetch).toHaveBeenCalledWith(
        "http://127.0.0.1:19600/shutdown",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            Authorization: "Bearer test-auth-token",
            "X-Mcode-Shutdown-Reason": "desktop-update-exit",
          }),
        }),
      );

      expect(killSpy).toHaveBeenCalledWith(12345, 0);
    } finally {
      killSpy.mockRestore();
    }
  });

  it("forceReplace force-kills server if it does not exit within timeout", async () => {
    vi.mocked(NodeFS.existsSync).mockReturnValue(true);
    vi.mocked(NodeFS.readFileSync).mockReset().mockReturnValue(LOCK_FILE_JSON);
    (manager as unknown as { serverProcess: unknown }).serverProcess =
      refs.mockChildProcess;
    (
      manager as unknown as { ownedServerIdentity: unknown }
    ).ownedServerIdentity = JSON.parse(LOCK_FILE_JSON);
    (
      manager as unknown as { ownedServerProcess: unknown }
    ).ownedServerProcess = refs.mockChildProcess;

    // Always report alive so we hit the SIGKILL fallback.
    // Mock Date.now to fast-forward past the 10s deadline.
    const killSpy = vi
      .spyOn(process, "kill")
      .mockImplementation(() => true as never);
    let now = 1000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      now += 5000; // jump 5s each call to exceed 10s deadline quickly
      return now;
    });
    setManagerPlatform(manager, "win32");

    try {
      await manager.forceReplace();

      expect(NodeChildProcess.execFileSync).toHaveBeenCalledWith(
        "taskkill",
        ["/T", "/F", "/PID", "12345"],
        expect.objectContaining({ stdio: "ignore" }),
      );
    } finally {
      killSpy.mockRestore();
      dateSpy.mockRestore();
    }
  });

  // -----------------------------------------------------------------------
  // Reuse existing server from lock file
  // -----------------------------------------------------------------------

  // -----------------------------------------------------------------------
  // stderrStream cleanup on spawn failure
  // -----------------------------------------------------------------------

  it("destroys stderrStream when spawn throws in non-dev mode", async () => {
    // Capture the stream instance created by createWriteStream so we can
    // assert that destroy() was called on it after spawn fails.
    const mockStream = { write: vi.fn(), end: vi.fn(), destroy: vi.fn() };
    vi.mocked(NodeFS.createWriteStream).mockReturnValueOnce(mockStream as never);

    // Make spawn throw synchronously - simulates a missing executable or
    // other OS-level failure before any child process is created.
    vi.mocked(NodeChildProcess.spawn).mockImplementationOnce(() => {
      throw new Error("spawn ENOENT");
    });

    await expect(manager.start()).rejects.toThrow("spawn ENOENT");
    expect(mockStream.destroy).toHaveBeenCalledOnce();
  });

  it("notices readiness within one 25 ms poll", async () => {
    vi.useFakeTimers();
    const readyAt = Date.now() + 30;
    vi.spyOn(manager, "isHealthy").mockImplementation(async () => Date.now() >= readyAt);

    try {
      let result: { port: number; authToken: string } | undefined;
      const startup = manager.start().then((connection) => {
        result = connection;
      });
      await vi.advanceTimersByTimeAsync(50);

      expect(result).toEqual({ port: 19600, authToken: "test-auth-token" });
      await startup;
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([318_000, 400_000])(
    "waits for awaited data migration readiness at %ims",
    async (readyAfterMs) => {
      vi.useFakeTimers();
      const startedAt = new Date("2026-09-22T00:00:00.000Z");
      vi.setSystemTime(startedAt);
      const readyAt = startedAt.valueOf() + readyAfterMs;
      const isHealthy = vi
        .spyOn(manager, "isHealthy")
        .mockImplementation(async () => Date.now() >= readyAt);

      try {
        const startup = manager.start();
        await vi.advanceTimersByTimeAsync(readyAfterMs);

        await expect(startup).resolves.toEqual({
          port: 19600,
          authToken: "test-auth-token",
        });
        expect(isHealthy).toHaveBeenLastCalledWith();
        expect(Date.now()).toBeGreaterThanOrEqual(readyAt);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("ends stderr and clears the child reference when readiness never succeeds", async () => {
    const stderrStream = { write: vi.fn(), end: vi.fn(), destroy: vi.fn() };
    vi.mocked(NodeFS.createWriteStream).mockReturnValueOnce(stderrStream as never);
    vi.spyOn(manager, "isHealthy").mockResolvedValue(false);
    vi.useFakeTimers();

    try {
      const startup = manager.start();
      const rejection = expect(startup).rejects.toThrow(
        "Server did not become ready within 600s",
      );
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await rejection;

      expect(stderrStream.end).toHaveBeenCalledOnce();
      expect(
        (manager as unknown as { serverProcess: unknown }).serverProcess,
      ).toBeNull();
      expect(NodeFS.rmdirSync).toHaveBeenCalledWith(
        NodePath.join("/tmp/mcode", "server.starting"),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  describe("a start that fails while its child is still running", () => {
    let onUnexpectedExit: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      onUnexpectedExit = vi.fn();
      manager.onUnexpectedExit = onUnexpectedExit;
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("stops the child as a planned exit when readiness times out", async () => {
      vi.spyOn(manager, "isHealthy").mockResolvedValue(false);

      const rejection = expect(manager.start()).rejects.toThrow("Server did not become ready within 600s");
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await rejection;

      expect(killSpy).toHaveBeenCalledWith(-12345, "SIGKILL");
      refs.getExitCallback()!(null);
      expect(onUnexpectedExit).not.toHaveBeenCalled();
    });

    it("reports both the startup failure and a failure to stop the child", async () => {
      killSpy.mockImplementation((pid) => {
        if (pid === -12345) {
          throw Object.assign(new Error("Permission denied"), { code: "EPERM" });
        }
        return true;
      });
      vi.spyOn(manager, "isHealthy").mockResolvedValue(false);

      const rejection = expect(manager.start()).rejects.toThrow(
        /Server did not become ready within 600s[\s\S]*Failed to terminate server process tree 12345/,
      );
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await rejection;
    });

    it("stops the child as a planned exit when its lock never becomes readable", async () => {
      vi.mocked(NodeFSPromises.readFile).mockReset().mockImplementation(async () => refs.missingFile());

      const rejection = expect(manager.start()).rejects.toThrow("Server lock file not available after health check passed");
      await vi.advanceTimersByTimeAsync(2_000);
      await rejection;

      expect(killSpy).toHaveBeenCalledWith(-12345, "SIGKILL");
      refs.getExitCallback()!(null);
      expect(onUnexpectedExit).not.toHaveBeenCalled();
    });
  });

  it("stops waiting when the child exits during delayed readiness", async () => {
    vi.spyOn(manager, "isHealthy").mockResolvedValue(false);
    vi.useFakeTimers();

    try {
      const startup = manager.start();
      await vi.advanceTimersByTimeAsync(0);
      const exitCallback = refs.getExitCallback();
      expect(exitCallback).toBeDefined();
      setTimeout(() => exitCallback!(1), 400_000);
      const rejection = expect(startup).rejects.toThrow(
        "Server process exited before becoming ready",
      );
      await vi.advanceTimersByTimeAsync(400_200);
      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });

  describe("a server that exits before becoming ready", () => {
    const refusal: StartupRefusal = {
      kind: "database-newer",
      databasePath: "/tmp/mcode/mcode.db",
      raisedBy: "0093_next",
    };

    async function startExitedServer(failureFile: (startupId: string) => string | null, exitCode = 78, logTail = ""): Promise<unknown> {
      vi.spyOn(manager, "isHealthy").mockResolvedValue(false);
      vi.useFakeTimers();
      try {
        const startup = manager.start().catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(0);
        const spawnOptions = vi.mocked(NodeChildProcess.spawn).mock.calls.at(-1)?.[2];
        const startupId = spawnOptions?.env?.MCODE_STARTUP_ID;
        expect(startupId).toEqual(expect.any(String));
        const failureText = (path: unknown): string | null =>
          String(path).endsWith("startup-failure.json") ? failureFile(String(startupId)) : null;
        refs.statSyncSpy.mockImplementation((path) => {
          const text = failureText(path);
          return text === null ? refs.missingFile() : { size: Buffer.byteLength(text) };
        });
        vi.mocked(NodeFS.readFileSync).mockReset().mockImplementation((path) => {
          if (String(path).endsWith("server-stderr.log")) return logTail;
          const text = failureText(path);
          if (text !== null) return text;
          return refs.missingFile();
        });
        refs.getExitCallback()!(exitCode);
        await vi.advanceTimersByTimeAsync(400);
        return await startup;
      } finally {
        refs.statSyncSpy.mockImplementation(refs.missingFile);
        vi.useRealTimers();
      }
    }

    it("returns the refusal the server recorded for this spawn", async () => {
      const error = await startExitedServer((startupId) => JSON.stringify({ version: 1, startupId, refusal }), STARTUP_DISK_FULL_EXIT_CODE);

      expect(error).toBeInstanceOf(ServerStartupRefusedError);
      expect(error).toMatchObject({ refusal, message: describeRefusal(refusal) });
    });

    it("returns disk-full for exit 79 when the server left no record", async () => {
      vi.stubEnv("MCODE_DB_PATH", "/tmp/custom-data/app.sqlite");
      try {
        const error = await startExitedServer(() => null, STARTUP_DISK_FULL_EXIT_CODE);
        expect(error).toBeInstanceOf(ServerStartupRefusedError);
        expect(error).toMatchObject({ refusal: {
          kind: "disk-full",
          databasePath: "/tmp/custom-data/app.sqlite",
          detail: "The disk was too full for Mcode to record how much space the update needs.",
        } });
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it.each([
      ["the startup lock", () => vi.mocked(NodeFS.mkdirSync)],
      ["the server log", () => vi.mocked(NodeFS.openSync)],
    ])("returns disk-full when the disk is too full to write %s", async (_name, write) => {
      vi.stubEnv("MCODE_DB_PATH", "/tmp/custom-data/app.sqlite");
      write().mockImplementation(() => {
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      });
      try {
        const error = await manager.start().catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(ServerStartupRefusedError);
        expect(error).toMatchObject({ refusal: { kind: "disk-full", databasePath: "/tmp/custom-data/app.sqlite", detail: "ENOSPC: no space left on device" } });
      } finally {
        write().mockReset();
        vi.unstubAllEnvs();
      }
    });

    it("returns disk-full from startup-failure.json as a typed refusal", async () => {
      const diskFull: StartupRefusal = { kind: "disk-full", databasePath: "/tmp/mcode/mcode.db", detail: "SQLITE_FULL: database or disk is full" };
      const error = await startExitedServer((startupId) => JSON.stringify({ version: 1, startupId, refusal: diskFull }));
      expect(error).toBeInstanceOf(ServerStartupRefusedError);
      expect(error).toMatchObject({ refusal: diskFull });
    });

    it("retries with a new environment ID and rejects a late refusal from the old spawn", async () => {
      await startExitedServer((startupId) => JSON.stringify({ version: 1, startupId, refusal }));
      const oldId = vi.mocked(NodeChildProcess.spawn).mock.calls.at(-1)?.[2]?.env?.MCODE_STARTUP_ID;
      const oldExit = refs.getExitCallback()!;
      vi.useFakeTimers();
      try {
        let settled = false;
        const retry = manager.retryFailedStart().catch((error: unknown) => error).finally(() => { settled = true; });
        await vi.advanceTimersByTimeAsync(0);
        const newId = vi.mocked(NodeChildProcess.spawn).mock.calls.at(-1)?.[2]?.env?.MCODE_STARTUP_ID;
        expect(typeof newId).toBe("string");
        expect(newId).not.toBe(oldId);
        oldExit(78);
        await vi.advanceTimersByTimeAsync(400);
        expect(settled).toBe(false);
        const late = JSON.stringify({ version: 1, startupId: oldId, refusal });
        refs.statSyncSpy.mockImplementation((path) => String(path).endsWith("startup-failure.json") ? { size: Buffer.byteLength(late) } : refs.missingFile());
        vi.mocked(NodeFS.readFileSync).mockReset().mockImplementation((path) => String(path).endsWith("startup-failure.json") ? late : refs.missingFile());
        refs.getExitCallback()!(78);
        await vi.advanceTimersByTimeAsync(400);
        const error = await retry;
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(ServerStartupRefusedError);
        expect(vi.mocked(NodeChildProcess.spawn).mock.calls).toHaveLength(2);
      } finally {
        refs.statSyncSpy.mockImplementation(refs.missingFile);
        vi.useRealTimers();
      }
    });

    it.each([
      {
        name: "names a different startup",
        file: () => JSON.stringify({ version: 1, startupId: "left-by-an-earlier-start", refusal }),
      },
      {
        name: "fails the contract schema",
        file: (startupId: string) => JSON.stringify({ version: 1, startupId, refusal: { kind: "disk-on-fire", databasePath: "/x" } }),
      },
      { name: "is not JSON", file: () => "{ half a fi" },
      {
        name: "records an unexpected failure rather than a refusal",
        file: (startupId: string) => JSON.stringify({ version: 1, startupId, unexpected: { message: "boom" } }),
      },
    ])("falls back to the stderr tail when the file $name", async ({ file }) => {
      const error = await startExitedServer(file);

      expect(error).not.toBeInstanceOf(ServerStartupRefusedError);
      expect(error).toEqual(expect.objectContaining({ message: expect.stringContaining("Server process exited before becoming ready") }));
    });

    it("falls back to the stderr tail when the server left no file", async () => {
      vi.mocked(NodeFS.existsSync).mockImplementation((path) =>
        String(path).endsWith("server-stderr.log") || String(path).includes("/test/bun"),
      );
      const error = await startExitedServer(() => null, 78, "Startup log tail");

      expect(error).not.toBeInstanceOf(ServerStartupRefusedError);
      expect(error).toEqual(expect.objectContaining({ message: expect.stringContaining("Server process exited before becoming ready") }));
      expect(error).toEqual(expect.objectContaining({ message: expect.stringContaining("Startup log tail") }));
    });
  });

  it("rotates the previous stderr log before opening a new one", async () => {
    vi.mocked(NodeFS.existsSync).mockImplementation(
      (path) =>
        String(path).endsWith("server-stderr.log") ||
        String(path).includes("/test/bun"),
    );

    await manager.start();

    expect(NodeFS.renameSync).toHaveBeenCalledWith(
      NodePath.join("/tmp/mcode", "server-stderr.log"),
      NodePath.join("/tmp/mcode", "server-stderr.1.log"),
    );
    expect(NodeFS.createWriteStream).toHaveBeenCalledWith(
      NodePath.join("/tmp/mcode", "server-stderr.log"),
      { fd: 99 },
    );
  });

  // -----------------------------------------------------------------------
  // Reuse existing server from lock file
  // -----------------------------------------------------------------------

  it("bounds a never-resolving existing-server health probe before spawning", async () => {
    vi.mocked(NodeFS.readFileSync).mockReset().mockReturnValueOnce(LOCK_FILE_JSON);
    vi.mocked(NodeFSPromises.readFile)
      .mockReset()
      .mockResolvedValueOnce(LOCK_FILE_JSON as never);
    const killSpy = vi.spyOn(process, "kill").mockReturnValue(true as never);
    globalThis.fetch = vi
      .fn()
      .mockImplementationOnce(() => new Promise(() => undefined))
      .mockResolvedValue({ ok: true }) as unknown as typeof fetch;
    vi.useFakeTimers();

    try {
      const start = manager.start();
      await vi.advanceTimersByTimeAsync(3_000);

      await expect(start).resolves.toEqual({
        port: 19600,
        authToken: "test-auth-token",
      });
      expect(NodeChildProcess.spawn).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      killSpy.mockRestore();
    }
  });

  it("rejects a readiness lock that belongs to a different spawned child", async () => {
    vi.mocked(NodeFSPromises.readFile)
      .mockReset()
      .mockResolvedValueOnce(
        JSON.stringify({ ...JSON.parse(LOCK_FILE_JSON), pid: 99999 }) as never,
      );

    await expect(manager.start()).rejects.toThrow(
      "Server lock does not match the spawned server process",
    );
    expect(
      (manager as unknown as { serverProcess: unknown }).serverProcess,
    ).toBeNull();
  });

  it("rejects readiness when the spawned child exits before lock application", async () => {
    vi.mocked(NodeFSPromises.readFile)
      .mockReset()
      .mockImplementationOnce(async () => {
        refs.getExitCallback()!(1);
        return LOCK_FILE_JSON as never;
      });

    await expect(manager.start()).rejects.toThrow(
      "Server process exited before lock application",
    );
    expect(
      (manager as unknown as { serverProcess: unknown }).serverProcess,
    ).toBeNull();
  });

  it("detaches a prior child before it adopts an external lock holder", async () => {
    const onCrash = vi.fn();
    manager.onUnexpectedExit = onCrash;
    await manager.start();
    const delayedExit = refs.getExitCallback();
    const externalLock = JSON.stringify({
      ...JSON.parse(LOCK_FILE_JSON),
      pid: 54326,
      authToken: "external-token",
      startedAt: "2026-01-02T00:00:00.000Z",
    });
    vi.mocked(NodeFS.readFileSync).mockReset().mockReturnValue(externalLock);
    const killSpy = vi.spyOn(process, "kill").mockReturnValue(true as never);

    try {
      await expect(manager.start()).resolves.toEqual({
        port: 19600,
        authToken: "external-token",
      });
      delayedExit?.(1);

      expect(onCrash).not.toHaveBeenCalled();
      expect(manager.reusedExisting).toBe(true);
    } finally {
      killSpy.mockRestore();
    }
  });

  it("preserves a replacement lock when stale-lock cleanup reaches the deletion race", async () => {
    const replacement = JSON.stringify({
      ...JSON.parse(LOCK_FILE_JSON),
      authToken: "replacement-token",
    });
    const enoent = () => {
      const error = new Error("ENOENT") as NodeJS.ErrnoException;
      error.code = "ENOENT";
      throw error;
    };
    vi.mocked(NodeFS.readFileSync)
      .mockReset()
      .mockReturnValueOnce(LOCK_FILE_JSON)
      .mockReturnValueOnce(replacement)
      .mockImplementation(enoent);
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
      const error = new Error("ESRCH") as NodeJS.ErrnoException;
      error.code = "ESRCH";
      throw error;
    });

    try {
      await manager.start();

      expect(NodeFS.unlinkSync).not.toHaveBeenCalledWith(
        NodePath.join("/tmp/mcode", "server.lock"),
      );
      expect(NodeFS.renameSync).toHaveBeenCalledTimes(1);
    } finally {
      killSpy.mockRestore();
    }
  });

  it("reuses existing server when lock file is present and health check passes", async () => {
    // tryExistingServer: lock file returns valid JSON and health check passes
    vi.mocked(NodeFS.readFileSync).mockReset().mockReturnValueOnce(LOCK_FILE_JSON);
    // fetch already returns ok from beforeEach

    // Allow PID liveness check to succeed (process.kill(pid, 0) should not throw)
    const killSpy = vi.spyOn(process, "kill").mockReturnValue(true as never);

    const result = await manager.start();

    killSpy.mockRestore();

    // spawn should NOT have been called - we reused the existing server
    expect(NodeChildProcess.spawn).not.toHaveBeenCalled();
    expect(result.port).toBe(19600);
    expect(result.authToken).toBe("test-auth-token");
    expect(manager.reusedExisting).toBe(true);
  });

  it("reports a reused server healthy for this launch without a spawn mark", async () => {
    const events: string[] = [];
    manager = new ServerManager(TEST_PLATFORM, {
      launchId: crypto.randomUUID(),
      mark: (name) => events.push(name),
      healthy: (serverMode) => events.push(`healthy ${serverMode}`),
    });
    vi.mocked(NodeFS.readFileSync).mockReset().mockReturnValueOnce(LOCK_FILE_JSON);
    const killSpy = vi.spyOn(process, "kill").mockReturnValue(true as never);

    await manager.start();
    killSpy.mockRestore();

    expect(events).toEqual(["healthy reused"]);
  });

  it("does not probe or reuse an existing server with an invalid PID", async () => {
    const enoent = () => {
      const err = new Error(
        "ENOENT: no such file or directory",
      ) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    };
    vi.mocked(NodeFS.readFileSync)
      .mockReset()
      .mockReturnValueOnce(
        JSON.stringify({ ...JSON.parse(LOCK_FILE_JSON), pid: 0 }),
      )
      .mockImplementationOnce(enoent);
    vi.mocked(NodeFSPromises.readFile).mockResolvedValueOnce(LOCK_FILE_JSON as never);
    const killSpy = vi
      .spyOn(process, "kill")
      .mockImplementation(() => true as never);

    try {
      await manager.start();

      expect(killSpy).not.toHaveBeenCalled();
      expect(NodeChildProcess.spawn).toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });
});
