import * as NodeChildProcess from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  resolvePtyHostExecutable,
  resolvePtyHostEntryPath,
  spawnPtyHostChild,
} from "../pty-host-child.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

describe("PTY host production bundle path", () => {
  it.each(["disposal", "exit"])("disposes the process once after %s even when supervisor listeners are removed", (completion) => {
    const spawned = new NodeChildProcess.ChildProcess();
    const kill = vi.spyOn(spawned, "kill").mockReturnValue(true);
    const spawn = vi.mocked(NodeChildProcess.spawn).mockReturnValue(spawned);
    try {
      const child = spawnPtyHostChild({
        platform: process.platform,
        architecture: process.arch,
        executablePath: "test-pty-host",
        entryPath: "test-pty-entry",
      });
      if (completion === "exit") {
        spawned.exitCode = 0;
        spawned.emit("close", 0, null);
      }
      child.removeAllListeners();
      child.disposeProcess?.();
      child.disposeProcess?.();
      expect(kill.mock.calls).toEqual(completion === "disposal" ? [["SIGKILL"]] : []);
    } finally {
      spawn.mockReset();
      kill.mockRestore();
    }
  });

  it("resolves pty-host.cjs beside server.cjs", () => {
    expect(resolvePtyHostEntryPath("C:/app/dist/server/server.cjs", {})).toMatch(/C:[\\/]app[\\/]dist[\\/]server[\\/]pty-host\.cjs$/);
  });

  it("resolves the unpacked PTY host when Bun runs from a compiled executable", () => {
    expect(resolvePtyHostEntryPath("C:/app/bin/mcode-bun.exe", {
      MCODE_PACKAGED_RESOURCES_ROOT: "C:/app/resources",
    })).toMatch(/C:[\\/]app[\\/]resources[\\/]app\.asar\.unpacked[\\/]dist[\\/]server[\\/]pty-host\.cjs$/);
  });

  it("requires a launcher-selected Electron executable", () => {
    expect(() => resolvePtyHostExecutable({})).toThrow(Error);
    expect(resolvePtyHostExecutable({ MCODE_PTY_HOST_EXECUTABLE: "C:/app/mcode-server.exe" }))
      .toBe("C:/app/mcode-server.exe");
  });

  it("rejects an absent executable instead of falling back to the server runtime", () => {
    expect(() => spawnPtyHostChild({
      platform: process.platform,
      architecture: process.arch,
      entryPath: "C:/app/dist/server/pty-host.cjs",
      executablePath: "",
      env: {},
    })).toThrow(Error);
  });
});
