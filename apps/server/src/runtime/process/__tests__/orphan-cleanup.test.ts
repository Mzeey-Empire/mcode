import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeChildProcess from "node:child_process";
import { PtyPidRegistry } from "../../../features/terminal/host/pty-pid-registry.js";
import { killOrphanedServer, type OrphanCleanupDeps, reapOrphanedPtys } from "../orphan-cleanup.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeDeps(overrides: Partial<OrphanCleanupDeps> = {}): OrphanCleanupDeps {
  return {
    lockFilePath: "/nonexistent/server.lock",
    logger: { warn: vi.fn(), debug: vi.fn() },
    processKill: vi.fn(),
    execSync: vi.fn(),
    // Default: process name is "node" so kill proceeds unless overridden.
    getProcessName: vi.fn().mockReturnValue("node"),
    currentPid: 12345,
    platform: "linux",
    ...overrides,
  };
}

function writeTempLock(dir: string, content: object): string {
  const path = NodePath.join(dir, "server.lock");
  NodeFS.writeFileSync(path, JSON.stringify(content), { encoding: "utf-8" });
  return path;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("reapOrphanedPtys", () => {
  let tmpDir: string;
  let registryPath: string;

  beforeEach(async () => {
    tmpDir = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "orphan-pty-"));
    registryPath = NodePath.join(tmpDir, "pty-pids.json");
  });

  afterEach(async () => {
    await NodeFSPromises.rm(tmpDir, { recursive: true, force: true });
  });

  it("warns and lets startup continue without signalling processes when the registry is unreadable", async () => {
    await NodeFSPromises.mkdir(registryPath);
    const deps = makeDeps();

    await reapOrphanedPtys(new PtyPidRegistry(tmpDir), deps.logger, deps);

    expect(deps.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("PTY registry"),
      expect.objectContaining({ error: expect.stringMatching(/.+/) }),
    );
    expect(deps.processKill).not.toHaveBeenCalled();
  });

  it("treats corrupt JSON as an empty registry at startup", async () => {
    await NodeFSPromises.writeFile(registryPath, '[{"pid":4210');
    const deps = makeDeps();

    await reapOrphanedPtys(new PtyPidRegistry(tmpDir), deps.logger, deps);

    expect(deps.logger.warn).not.toHaveBeenCalled();
    expect(deps.processKill).not.toHaveBeenCalled();
  });

  it("consumes the stale registry and reaps only processes that still match the recorded shell", async () => {
    const previous = new PtyPidRegistry(tmpDir);
    await previous.register("pty-1", 4210, "bash");
    await previous.register("pty-2", 4211, "zsh");
    const processKill = vi.fn();
    const deps = makeDeps({ processKill, getProcessName: () => "bash" });

    await reapOrphanedPtys(new PtyPidRegistry(tmpDir), deps.logger, deps);

    expect(await NodeFSPromises.readdir(tmpDir)).toEqual([]);
    expect(processKill.mock.calls).toEqual([
      [4210, 0],
      [-4210, "SIGKILL"],
      [4211, 0],
    ]);
  });
});

describe("killOrphanedServer", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = NodePath.join(NodeOS.tmpdir(), `orphan-test-${process.pid}-${Date.now()}`);
    NodeFS.mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(() => {
    try { NodeFS.unlinkSync(NodePath.join(tmpDir, "server.lock")); } catch { /* ok */ }
  });

  it("does nothing when lock file does not exist", () => {
    const deps = makeDeps({ lockFilePath: NodePath.join(tmpDir, "server.lock") });
    killOrphanedServer(deps);
    expect(deps.processKill).not.toHaveBeenCalled();
    expect(deps.execSync).not.toHaveBeenCalled();
  });

  it("does nothing when lock file has no pid", () => {
    const lockFilePath = writeTempLock(tmpDir, { port: 19400 });
    const deps = makeDeps({ lockFilePath });
    killOrphanedServer(deps);
    expect(deps.processKill).not.toHaveBeenCalled();
  });

  it("rejects string PID to prevent command injection", () => {
    const lockFilePath = writeTempLock(tmpDir, { pid: "1234; whoami", port: 19400 });
    const deps = makeDeps({ lockFilePath });
    killOrphanedServer(deps);
    expect(deps.processKill).not.toHaveBeenCalled();
  });

  it("rejects PID 1 to prevent kill(-1) from signaling all user processes", () => {
    const lockFilePath = writeTempLock(tmpDir, { pid: 1 });
    const deps = makeDeps({ lockFilePath, currentPid: 12345 });
    killOrphanedServer(deps);
    expect(deps.processKill).not.toHaveBeenCalled();
  });

  it("does nothing when lock file pid matches current process", () => {
    const lockFilePath = writeTempLock(tmpDir, { pid: 12345 });
    const deps = makeDeps({ lockFilePath, currentPid: 12345 });
    killOrphanedServer(deps);
    // processKill should never be called — no liveness probe, no kill
    expect(deps.processKill).not.toHaveBeenCalled();
  });

  it("does nothing when the old process is already dead", () => {
    const lockFilePath = writeTempLock(tmpDir, { pid: 99999 });
    // Signal-0 probe throws, simulating a dead process
    const processKill = vi.fn().mockImplementation(() => {
      throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    });
    const deps = makeDeps({ lockFilePath, currentPid: 12345, processKill });
    killOrphanedServer(deps);
    // Only the liveness probe (signal 0) should have been attempted
    expect(processKill).toHaveBeenCalledTimes(1);
    expect(processKill).toHaveBeenCalledWith(99999, 0);
    expect(deps.logger.warn).not.toHaveBeenCalled();
  });

  it("kills process group on Unix when old process is alive", () => {
    const lockFilePath = writeTempLock(tmpDir, { pid: 99999 });
    const processKill = vi.fn().mockImplementation((_pid: number, signal: number | string) => {
      // Signal 0 probe succeeds (process is alive), kill calls also succeed
      if (signal !== 0) return;
    });
    const deps = makeDeps({ lockFilePath, currentPid: 12345, platform: "linux", processKill });
    killOrphanedServer(deps);
    expect(deps.logger.warn).toHaveBeenCalledWith(
      "Found orphaned server process, killing",
      { pid: 99999 },
    );
    // Should kill process group (negative PID) with SIGTERM
    expect(processKill).toHaveBeenCalledWith(-99999, "SIGTERM");
  });

  it("falls back to killing the process directly on Unix when group kill fails", () => {
    const lockFilePath = writeTempLock(tmpDir, { pid: 99999 });
    const processKill = vi.fn().mockImplementation((pid: number, signal: number | string) => {
      if (signal === 0) return; // probe: alive
      if (pid === -99999) throw new Error("EPERM"); // group kill fails
      // direct kill succeeds
    });
    const deps = makeDeps({ lockFilePath, currentPid: 12345, platform: "linux", processKill });
    killOrphanedServer(deps);
    expect(processKill).toHaveBeenCalledWith(-99999, "SIGTERM");
    expect(processKill).toHaveBeenCalledWith(99999, "SIGTERM");
  });

  it("uses taskkill on Windows when old process is alive", () => {
    const lockFilePath = writeTempLock(tmpDir, { pid: 99999 });
    const processKill = vi.fn(); // signal-0 probe succeeds (no throw)
    const execSync = vi.fn();
    const deps = makeDeps({
      lockFilePath,
      currentPid: 12345,
      platform: "win32",
      processKill,
      execSync,
    });
    killOrphanedServer(deps);
    expect(execSync).toHaveBeenCalledWith("taskkill /T /F /PID 99999", { stdio: "ignore", timeout: 5000, windowsHide: true });
  });

  it("logs a warning but does not throw when lock file contains invalid JSON", () => {
    const lockFilePath = NodePath.join(tmpDir, "server.lock");
    NodeFS.writeFileSync(lockFilePath, "not-json", "utf-8");
    const deps = makeDeps({ lockFilePath, currentPid: 12345 });
    expect(() => killOrphanedServer(deps)).not.toThrow();
    expect(deps.logger.warn).toHaveBeenCalledWith(
      "Failed to clean up orphaned server",
      expect.objectContaining({ error: expect.any(String) }),
    );
  });

  describe("process image name verification", () => {
    it("skips kill when getProcessName returns an unrelated process name", () => {
      const lockFilePath = writeTempLock(tmpDir, { pid: 99999 });
      const processKill = vi.fn(); // signal-0 probe succeeds (no throw)
      const getProcessName = vi.fn().mockReturnValue("chrome.exe");
      const deps = makeDeps({ lockFilePath, currentPid: 12345, processKill, getProcessName });
      killOrphanedServer(deps);
      // Should warn but NOT kill
      expect(deps.logger.warn).toHaveBeenCalledWith(
        "Orphaned lock PID does not belong to a known server process; skipping kill",
        expect.objectContaining({ pid: 99999, name: "chrome.exe" }),
      );
      expect(processKill).toHaveBeenCalledTimes(1); // only signal-0 probe
      expect(processKill).not.toHaveBeenCalledWith(-99999, "SIGTERM");
    });

    it("proceeds with kill when getProcessName returns 'node'", () => {
      const lockFilePath = writeTempLock(tmpDir, { pid: 99999 });
      const processKill = vi.fn();
      const getProcessName = vi.fn().mockReturnValue("node");
      const deps = makeDeps({ lockFilePath, currentPid: 12345, platform: "linux", processKill, getProcessName });
      killOrphanedServer(deps);
      expect(processKill).toHaveBeenCalledWith(-99999, "SIGTERM");
    });

    it("proceeds with kill when getProcessName returns 'bun.exe'", () => {
      const lockFilePath = writeTempLock(tmpDir, { pid: 99999 });
      const processKill = vi.fn();
      const execSync = vi.fn();
      const getProcessName = vi.fn().mockReturnValue("bun.exe");
      const deps = makeDeps({ lockFilePath, currentPid: 12345, platform: "win32", processKill, execSync, getProcessName });
      killOrphanedServer(deps);
      expect(execSync).toHaveBeenCalledWith("taskkill /T /F /PID 99999", { stdio: "ignore", timeout: 5000, windowsHide: true });
    });

    it("skips kill for substring-matching names like 'nodemon' (exact basename required)", () => {
      const lockFilePath = writeTempLock(tmpDir, { pid: 99999 });
      const processKill = vi.fn();
      const getProcessName = vi.fn().mockReturnValue("nodemon");
      const deps = makeDeps({ lockFilePath, currentPid: 12345, processKill, getProcessName });
      killOrphanedServer(deps);
      expect(deps.logger.warn).toHaveBeenCalledWith(
        "Orphaned lock PID does not belong to a known server process; skipping kill",
        expect.objectContaining({ pid: 99999, name: "nodemon" }),
      );
      expect(processKill).toHaveBeenCalledTimes(1); // only signal-0 probe
    });

    it("uses single-process kill (not group kill) when getProcessName returns null", () => {
      const lockFilePath = writeTempLock(tmpDir, { pid: 99999 });
      const processKill = vi.fn();
      const getProcessName = vi.fn().mockReturnValue(null);
      const deps = makeDeps({ lockFilePath, currentPid: 12345, platform: "linux", processKill, getProcessName });
      killOrphanedServer(deps);
      // Identity unknown: kill the specific process but never the group,
      // to avoid collateral damage if the PID was recycled.
      expect(processKill).toHaveBeenCalledWith(99999, "SIGTERM");
      expect(processKill).not.toHaveBeenCalledWith(-99999, "SIGTERM");
    });
  });

  it("kills a real child process and verifies it is dead afterward", async () => {
    // Spawn a real long-lived process so we can safely kill it
    const child = NodeChildProcess.spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    const childPid = child.pid!;

    const lockFilePath = writeTempLock(tmpDir, { pid: childPid });

    // Use actual process.kill (no mock) to exercise the real kill path.
    // Skip the slow tasklist probe on Windows; this test targets kill(), not
    // image-name resolution.
    const deps: OrphanCleanupDeps = {
      lockFilePath,
      logger: { warn: vi.fn(), debug: vi.fn() },
      currentPid: process.pid,
      platform: process.platform,
      getProcessName: () => (process.platform === "win32" ? "node.exe" : "node"),
    };

    killOrphanedServer(deps);

    // Wait for the OS to reap the child (taskkill on Windows can take a few seconds).
    const deadline = Date.now() + 10_000;
    let dead = false;
    while (Date.now() < deadline) {
      try {
        process.kill(childPid, 0);
      } catch {
        dead = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(dead).toBe(true);
  }, 15_000);
});
