import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { PtyPidRegistry } from "../pty-pid-registry.js";

interface StoredEntry {
  readonly ptyId: string;
  readonly pid: number;
  readonly imageName: string;
  readonly spawnedAt: string;
}

function readDocument(dir: string): StoredEntry[] {
  return JSON.parse(NodeFS.readFileSync(registryFilePath(dir), "utf-8")) as StoredEntry[];
}

function registryFilePath(dir: string): string {
  return NodePath.join(dir, "pty-pids.json");
}

describe("PtyPidRegistry", () => {
  let tmpDir: string;
  let registry: PtyPidRegistry;

  beforeEach(() => {
    tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pty-pid-registry-test-"));
    registry = new PtyPidRegistry(tmpDir);
  });

  afterEach(() => {
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("register persists entry to disk", async () => {
    await registry.register("pty-1", 1234, "bash");

    expect(readDocument(tmpDir)).toEqual([
      expect.objectContaining({ ptyId: "pty-1", pid: 1234, imageName: "bash" }),
    ]);
  });

  it("overlapping register and deregister calls leave exactly the surviving entries on disk", async () => {
    await Promise.all([
      registry.register("pty-1", 1111, "bash"),
      registry.register("pty-2", 2222, "sh"),
      registry.register("pty-3", 3333, "zsh"),
      registry.deregister("pty-2"),
      registry.register("pty-4", 4444, "pwsh.exe"),
      registry.deregister("pty-4"),
    ]);

    expect(readDocument(tmpDir).map(({ ptyId, pid }) => ({ ptyId, pid }))).toEqual([
      { ptyId: "pty-1", pid: 1111 },
      { ptyId: "pty-3", pid: 3333 },
    ]);
    expect(NodeFS.readdirSync(tmpDir)).toEqual(["pty-pids.json"]);
  });

  it("a clear issued while a write is pending leaves the registry cleared", async () => {
    await registry.register("pty-1", 1111, "bash");
    const pending = registry.register("pty-2", 2222, "sh");
    const cleared = registry.clear();

    await Promise.all([pending, cleared]);

    expect(NodeFS.readdirSync(tmpDir)).toEqual([]);
    expect(await new PtyPidRegistry(tmpDir).loadStale()).toEqual([]);
  });

  it("a failed replacement rejects and leaves the previous document intact", async () => {
    await registry.register("pty-1", 1111, "bash");
    const before = NodeFS.readFileSync(registryFilePath(tmpDir), "utf-8");
    // A directory where the temporary file belongs makes the write fail before any rename.
    NodeFS.mkdirSync(`${registryFilePath(tmpDir)}.tmp`);

    await expect(registry.register("pty-2", 2222, "sh")).rejects.toThrow();

    expect(NodeFS.readFileSync(registryFilePath(tmpDir), "utf-8")).toBe(before);
  });

  it("keeps ordering after a failed write", async () => {
    await registry.register("pty-1", 1111, "bash");
    const tmpPath = `${registryFilePath(tmpDir)}.tmp`;
    NodeFS.mkdirSync(tmpPath);
    const failed = registry.register("pty-2", 2222, "sh");
    await expect(failed).rejects.toThrow();
    NodeFS.rmdirSync(tmpPath);

    await registry.deregister("pty-1");

    expect(readDocument(tmpDir).map((entry) => entry.ptyId)).toEqual(["pty-2"]);
  });

  it("loadStale returns all entries and clears the file", async () => {
    await registry.register("pty-1", 1111, "bash");
    await registry.register("pty-2", 2222, "sh");

    const stale = await new PtyPidRegistry(tmpDir).loadStale();

    expect(stale.map((e) => e.ptyId).sort()).toEqual(["pty-1", "pty-2"]);
    expect(NodeFS.existsSync(registryFilePath(tmpDir))).toBe(false);
  });

  it("loadStale drops malformed entries", async () => {
    NodeFS.writeFileSync(registryFilePath(tmpDir), JSON.stringify([
      { ptyId: "good", pid: 42, imageName: "bash", spawnedAt: "2026-01-01T00:00:00.000Z" },
      { ptyId: "negative", pid: -1, imageName: "bash", spawnedAt: "2026-01-01T00:00:00.000Z" },
      { ptyId: "fractional", pid: 1.5, imageName: "bash", spawnedAt: "2026-01-01T00:00:00.000Z" },
      { pid: 43, imageName: "bash", spawnedAt: "2026-01-01T00:00:00.000Z" },
      null,
    ]));

    expect((await registry.loadStale()).map((e) => e.ptyId)).toEqual(["good"]);
  });

  it("clear empties all entries and removes file", async () => {
    await registry.register("pty-1", 1111, "bash");
    await registry.clear();

    expect(NodeFS.existsSync(registryFilePath(tmpDir))).toBe(false);
  });

  it("register replaces an entry with the same ptyId", async () => {
    await registry.register("pty-1", 1111, "bash");
    await registry.register("pty-1", 2222, "bash");

    expect(readDocument(tmpDir).map(({ ptyId, pid }) => ({ ptyId, pid }))).toEqual([{ ptyId: "pty-1", pid: 2222 }]);
  });

  it("loadStale on missing file returns empty array", async () => {
    expect(await registry.loadStale()).toEqual([]);
  });

  it("loadStale on corrupted file returns empty array", async () => {
    NodeFS.writeFileSync(registryFilePath(tmpDir), "not valid json }{", "utf-8");
    expect(await registry.loadStale()).toEqual([]);
  });

  it("spawnedAt is an ISO timestamp string", async () => {
    const before = Date.now();
    await registry.register("pty-1", 9999, "bash");
    const after = Date.now();

    const parsed = new Date(readDocument(tmpDir)[0]!.spawnedAt).getTime();
    expect(parsed).toBeGreaterThanOrEqual(before);
    expect(parsed).toBeLessThanOrEqual(after);
  });

  it("imageName is stored and returned correctly", async () => {
    await registry.register("pty-1", 4242, "powershell.exe");

    const stale = await registry.loadStale();
    expect(stale.map((e) => e.imageName)).toEqual(["powershell.exe"]);
  });
});
