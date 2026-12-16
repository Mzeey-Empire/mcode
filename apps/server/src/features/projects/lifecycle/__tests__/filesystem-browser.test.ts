/**
 * Tests for FilesystemBrowser — verifies path resolution, entry listing,
 * path traversal rejection, and result truncation.
 */

import { afterEach, describe, it, expect, vi } from "vitest";
import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import { FilesystemBrowser } from "../../index.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, exists: vi.fn(actual.exists) };
});

describe("FilesystemBrowser", () => {
  const browser = new FilesystemBrowser();
  const directories: string[] = [];

  async function createDirectory(): Promise<string> {
    const fixtures = NodePath.resolve("../../.dev/fixture-repo");
    await NodeFSPromises.mkdir(fixtures, { recursive: true });
    const directory = await NodeFSPromises.mkdtemp(NodePath.join(fixtures, "fs-browse-"));
    directories.push(directory);
    return directory;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const directory of directories.splice(0)) {
      await NodeFSPromises.rm(directory, { recursive: true, force: true });
    }
  });

  it("browse returns entries and a parent for a real directory", async () => {
    const tmp = await createDirectory();
    await NodeFSPromises.mkdir(NodePath.join(tmp, "a_dir"));
    await NodeFSPromises.writeFile(NodePath.join(tmp, "b.txt"), "");
    await NodeFSPromises.mkdir(NodePath.join(tmp, "Z_dir"));
    await NodeFSPromises.writeFile(NodePath.join(tmp, "a.txt"), "");
    expect(await browser.browse(tmp)).toEqual({
      path: tmp,
      parent: NodePath.dirname(tmp),
      entries: [
        { name: "a_dir", isDir: true },
        { name: "Z_dir", isDir: true },
        { name: "a.txt", isDir: false },
        { name: "b.txt", isDir: false },
      ],
      requestedPath: "folder",
      isTooBroad: false,
    });
  });

  it("marks home and filesystem roots as too broad to add", async () => {
    expect((await browser.browse("~")).isTooBroad).toBe(true);
    expect((await browser.browse(NodeOS.homedir())).isTooBroad).toBe(true);
    expect((await browser.browse(NodePath.parse(NodeOS.tmpdir()).root)).isTooBroad).toBe(true);
    expect((await browser.browse("/")).isTooBroad).toBe(true);
  });

  it("browse expands ~ to home dir", async () => {
    const result = await browser.browse("~");
    expect(result.path).toBe(NodeOS.homedir());
    expect(Array.isArray(result.entries)).toBe(true);
  });

  it("browse on a file returns the file's parent directory", async () => {
    const tmp = await createDirectory();
    const f = NodePath.join(tmp, "x.txt");
    await NodeFSPromises.writeFile(f, "");
    const result = await browser.browse(f);
    expect(result.path).toBe(tmp);
    expect(result.entries.some((e) => e.name === "x.txt")).toBe(true);
    expect(result.requestedPath).toBe("file");
  });

  it("browse on a non-existent path walks up to nearest existing parent", async () => {
    const tmp = await createDirectory();
    const result = await browser.browse(NodePath.join(tmp, "ghost", "child"));
    expect(result).toEqual({
      path: tmp,
      parent: NodePath.dirname(tmp),
      entries: [],
      requestedPath: "missing",
      isTooBroad: false,
    });
  });

  it.skipIf(process.getuid?.() === 0)(
    "preserves the access error for a real unreadable directory",
    async () => {
      const directory = await createDirectory();
      const windows = NodeOS.platform() === "win32";
      const user = NodeOS.userInfo().username;
      if (windows) {
        await NodeUtil.promisify(NodeChildProcess.execFile)("icacls", [directory, "/deny", `${user}:(RD)`]);
      } else {
        await NodeFSPromises.chmod(directory, 0o000);
      }
      try {
        await expect(browser.browse(directory)).rejects.toMatchObject({
          code: windows ? "EPERM" : "EACCES",
          path: directory,
        });
      } finally {
        if (windows) {
          await NodeUtil.promisify(NodeChildProcess.execFile)("icacls", [directory, "/remove:d", user]);
        } else {
          await NodeFSPromises.chmod(directory, 0o700);
        }
      }
    },
  );

  it.skipIf(NodeOS.platform() !== "win32")("awaits the drive probes before returning and caches the completed listing", async () => {
    vi.resetModules();
    const { FilesystemBrowser: FreshFilesystemBrowser } = await import("../filesystem-browser.js");
    const freshBrowser = new FreshFilesystemBrowser();
    const root = NodePath.parse(NodePath.resolve(".")).root;
    const { exists } = await vi.importActual<typeof import("node:fs")>("node:fs");
    const started = Promise.withResolvers<void>();
    let release = () => {};
    vi.spyOn(NodeFS, "exists").mockImplementation((path, callback) => {
      exists(path, (present) => {
        if (path === root) {
          release = () => callback(present);
          started.resolve();
        } else {
          callback(present);
        }
      });
    });
    let completed = false;
    const response = freshBrowser.browse("/").then((result) => {
      completed = true;
      return result;
    });
    try {
      await Promise.race([
        started.promise,
        response.then(() => { throw new Error("Browse completed before its drive probe"); }),
      ]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(completed).toBe(false);
    } finally {
      release();
    }
    const result = await response;
    expect(result).toEqual({
      path: "/",
      parent: null,
      entries: expect.arrayContaining([{ name: root, isDir: true }]),
      requestedPath: "missing",
      isTooBroad: true,
    });
    expect(result.entries).toEqual([...result.entries].sort((a, b) => a.name.localeCompare(b.name)));
    vi.mocked(NodeFS.exists).mockImplementation(() => { throw new Error("Cached browse probed the filesystem"); });
    expect(await freshBrowser.browse("/")).toEqual(result);
  });

  it.skipIf(NodeOS.platform() !== "win32")("overlapping drive picker requests share one probe pass", async () => {
    vi.resetModules();
    const { FilesystemBrowser: FreshFilesystemBrowser } = await import("../filesystem-browser.js");
    const freshBrowser = new FreshFilesystemBrowser();
    const root = NodePath.parse(NodePath.resolve(".")).root;
    const { exists } = await vi.importActual<typeof import("node:fs")>("node:fs");
    const started = Promise.withResolvers<void>();
    let release = () => {};
    let rootProbes = 0;
    vi.spyOn(NodeFS, "exists").mockImplementation((path, callback) => {
      exists(path, (present) => {
        if (path === root) {
          rootProbes += 1;
          if (rootProbes === 1) {
            release = () => callback(present);
            started.resolve();
          } else {
            callback(present);
          }
        } else {
          callback(present);
        }
      });
    });
    const first = freshBrowser.browse("/");
    await started.promise;
    const second = freshBrowser.browse("/");
    await new Promise<void>((resolve) => setImmediate(resolve));
    release();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(rootProbes).toBe(1);
    expect(secondResult).toEqual(firstResult);
    expect(firstResult.entries).toEqual(expect.arrayContaining([{ name: root, isDir: true }]));
  });

  // Picker is intentionally permissive — the user can browse anywhere they own,
  // mirroring an OS folder dialog. We only block the literal `..` token alone.
  it("browse resolves '..' relative paths without throwing", async () => {
    const result = await browser.browse("./..");
    expect(Array.isArray(result.entries)).toBe(true);
  });

  it("browse on '/' returns drives list on Windows, root listing on POSIX", async () => {
    const result = await browser.browse("/");
    expect(Array.isArray(result.entries)).toBe(true);
    if (NodeOS.platform() === "win32") {
      // Drive entries look like "C:\", "D:\", etc.
      const allDrives = result.entries.every((e) => /^[A-Z]:\\$/.test(e.name) && e.isDir);
      expect(allDrives).toBe(true);
      // C: practically always exists on Windows test envs.
      expect(result.entries.some((e) => e.name === "C:\\")).toBe(true);
      expect(result.parent).toBeNull();
      expect(result.path).toBe("/");
    } else {
      // POSIX: `/` resolves to the actual filesystem root, which has no parent
      // and contains real entries (e.g. /etc, /usr, /tmp).
      expect(result.path).toBe("/");
      expect(result.parent).toBeNull();
      expect(result.entries.length).toBeGreaterThan(0);
    }
  });

  it("browse returns at most 500 entries", async () => {
    const tmp = await createDirectory();
    await Promise.all(
      Array.from({ length: 600 }, (_, i) => NodeFSPromises.writeFile(NodePath.join(tmp, `f${i}.txt`), "")),
    );
    const result = await browser.browse(tmp);
    expect(result.entries).toHaveLength(500);
  });
});
