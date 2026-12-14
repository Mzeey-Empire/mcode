import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  normalizePathForComparison,
  normalizePathForComparisonAsync,
  stripWindowsPathNamespace,
} from "../path-identity.js";

const syncFsCalls = vi.hoisted(() => ({ recording: false, names: [] as string[] }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const record = <F extends (...args: never[]) => unknown>(name: string, fn: F): F =>
    ((...args: Parameters<F>) => {
      if (syncFsCalls.recording) syncFsCalls.names.push(name);
      return fn(...args);
    }) as F;
  const wrapped: Record<string, unknown> = { ...actual };
  for (const [name, value] of Object.entries(actual)) {
    if (!name.endsWith("Sync") || typeof value !== "function") continue;
    const recorder = record(name, value as (...args: never[]) => unknown);
    const native = (value as { native?: (...args: never[]) => unknown }).native;
    if (native) {
      Object.assign(recorder, { native: record(`${name}.native`, native) });
    }
    wrapped[name] = recorder;
  }
  return { ...wrapped, default: wrapped };
});

type Form = (path: string) => Promise<string>;
const forms: ReadonlyArray<readonly [string, Form]> = [
  ["synchronous", async (path) => normalizePathForComparison(path, "win32")],
  ["awaited", (path) => normalizePathForComparisonAsync(path, "win32")],
];

describe("stripWindowsPathNamespace", () => {
  it("removes the Windows namespace only for an explicit Windows platform", () => {
    const path = "\\\\?\\C:\\Workspace\\Mcode";

    expect(stripWindowsPathNamespace(path, "win32")).toBe("C:\\Workspace\\Mcode");
    expect(stripWindowsPathNamespace(path, "linux")).toBe(path);
  });
});

/** Ask cmd.exe for the 8.3 alias of an existing path; returns the input when the volume has none. */
function windowsShortAlias(path: string): string {
  const result = NodeChildProcess.spawnSync("cmd.exe", ["/d", "/s", "/c", `"for %I in ("${path}") do @echo %~sI"`], {
    encoding: "utf8",
    windowsVerbatimArguments: true,
  });
  return result.stdout.trim() || path;
}

/** The identity a Windows path must have: forward slashes, lower case, no trailing separator. */
function identityOf(longPath: string): string {
  return longPath.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

describe.skipIf(process.platform !== "win32")("Windows path identity over real paths", () => {
  let root = "";
  let unicodeDir = "";
  let longDir = "";
  let linkDir = "";
  let shortAlias = "";

  beforeAll(() => {
    // realpath here only normalizes the temp root's own 8.3 user segment; the cases below
    // spell their expectations from the directories created beneath it.
    root = NodeFS.realpathSync.native(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pathid-")));
    unicodeDir = NodePath.join(root, "\u00dcn\u00ef \u00c7\u00f6d\u00e9 \u65e5\u672c\u8a9e");
    longDir = NodePath.join(root, "Long Directory Name");
    linkDir = NodePath.join(root, "link-to-long");
    NodeFS.mkdirSync(unicodeDir);
    NodeFS.mkdirSync(longDir);
    try {
      NodeFS.symlinkSync(longDir, linkDir, "dir");
    } catch {
      // Creating a directory symlink needs a privilege many Windows accounts lack; a junction
      // is the unprivileged link the realpath call also follows.
      NodeFS.symlinkSync(longDir, linkDir, "junction");
    }
    shortAlias = windowsShortAlias(longDir);
  });

  afterAll(() => {
    NodeFS.rmSync(root, { recursive: true, force: true });
  });

  describe.each(forms)("%s form", (_name, identity) => {
    it("gives every spelling of one location the same identity", async () => {
      const expected = identityOf(longDir);
      const spellings = {
        plain: longDir,
        upperCase: longDir.toUpperCase(),
        lowerCase: longDir.toLowerCase(),
        extendedLength: `\\\\?\\${longDir}`,
        trailingSeparator: `${longDir}\\`,
        // Spelled raw: NodePath.join would collapse the segments before the form under test saw them.
        dotSegments: `${longDir}\\child\\..`,
        forwardSlashes: longDir.replace(/\\/g, "/"),
        symlink: linkDir,
      };

      for (const [name, spelling] of Object.entries(spellings)) {
        expect({ name, identity: await identity(spelling) }).toEqual({ name, identity: expected });
      }
    });

    it("resolves the 8.3 short alias to the long name", async (ctx) => {
      if (shortAlias === longDir) ctx.skip();
      expect(await identity(shortAlias)).toBe(identityOf(longDir));
    });

    it("preserves Unicode path segments", async () => {
      expect(await identity(unicodeDir)).toBe(identityOf(unicodeDir));
      expect(await identity(unicodeDir.toUpperCase())).toBe(identityOf(unicodeDir));
    });

    it("appends a tail that does not exist yet to the resolved existing prefix", async () => {
      const expected = `${identityOf(longDir)}/not-yet/deeper/file.txt`;

      expect(await identity(NodePath.join(longDir, "not-yet", "deeper", "file.txt"))).toBe(expected);
      expect(await identity(NodePath.join(linkDir, "not-yet", "deeper", "file.txt"))).toBe(expected);
    });

    it("resolves the existing prefix of a missing tail under a short alias", async (ctx) => {
      if (shortAlias === longDir) ctx.skip();
      expect(await identity(NodePath.join(shortAlias, "not-yet"))).toBe(`${identityOf(longDir)}/not-yet`);
    });

    it("keeps a path whose drive does not exist lexical", async (ctx) => {
      const freeDrive = "ZYXWVUTSRQPONMLKJIHGFED".split("").find((letter) => !NodeFS.existsSync(`${letter}:\\`));
      if (freeDrive === undefined) return ctx.skip();
      expect(await identity(`${freeDrive}:\\Does\\Not\\Exist`)).toBe(`${freeDrive.toLowerCase()}:/does/not/exist`);
    });
  });

  it("makes no synchronous filesystem call in the awaited form", async () => {
    const tails = [longDir, linkDir, shortAlias, unicodeDir, NodePath.join(longDir, "not-yet", "deeper")];

    syncFsCalls.names = [];
    syncFsCalls.recording = true;
    try {
      normalizePathForComparison(longDir, "win32");
      const syncCalls = [...syncFsCalls.names];
      syncFsCalls.names = [];
      await Promise.all(tails.map((path) => normalizePathForComparisonAsync(path, "win32")));
      // The synchronous form must register on the probe, or an empty list proves nothing.
      expect(syncCalls).toContain("realpathSync.native");
      expect(syncFsCalls.names).toEqual([]);
    } finally {
      syncFsCalls.recording = false;
    }
  });
});

// CI runs on Linux only, so this is the sole coverage of the awaited form's non-Windows branch.
describe.skipIf(process.platform === "win32")("path identity on a non-Windows platform", () => {
  const linuxForms: ReadonlyArray<readonly [string, Form]> = [
    ["synchronous", async (path) => normalizePathForComparison(path, "linux")],
    ["awaited", (path) => normalizePathForComparisonAsync(path, "linux")],
  ];

  describe.each(linuxForms)("%s form", (_name, identity) => {
    it("stays lexical and case sensitive", async () => {
      expect(await identity("/Workspace/Mcode/")).toBe("/Workspace/Mcode");
      expect(await identity("/Workspace/Mcode/a/../b")).toBe("/Workspace/Mcode/b");
    });
  });
});
