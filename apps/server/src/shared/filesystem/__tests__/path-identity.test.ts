import { spawnSync } from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { normalizePathForComparison, stripWindowsPathNamespace } from "../path-identity.js";

describe("stripWindowsPathNamespace", () => {
  it("removes the Windows namespace only for an explicit Windows platform", () => {
    const path = "\\\\?\\C:\\Workspace\\Mcode";

    expect(stripWindowsPathNamespace(path, "win32")).toBe("C:\\Workspace\\Mcode");
    expect(stripWindowsPathNamespace(path, "linux")).toBe(path);
  });
});

/** Ask cmd.exe for the 8.3 alias of an existing path; returns the input when the volume has none. */
function windowsShortAlias(path: string): string {
  const result = spawnSync("cmd.exe", ["/d", "/s", "/c", `"for %I in ("${path}") do @echo %~sI"`], {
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

  it("gives every spelling of one location the same identity", () => {
    const expected = identityOf(longDir);
    const spellings = {
      plain: longDir,
      upperCase: longDir.toUpperCase(),
      lowerCase: longDir.toLowerCase(),
      extendedLength: `\\\\?\\${longDir}`,
      trailingSeparator: `${longDir}\\`,
      dotSegments: NodePath.join(longDir, "child", ".."),
      forwardSlashes: longDir.replace(/\\/g, "/"),
      symlink: linkDir,
    };

    for (const [name, spelling] of Object.entries(spellings)) {
      expect({ name, identity: normalizePathForComparison(spelling, "win32") }).toEqual({ name, identity: expected });
    }
  });

  it("resolves the 8.3 short alias to the long name", (ctx) => {
    if (shortAlias === longDir) ctx.skip();
    expect(shortAlias).not.toBe(longDir);
    expect(normalizePathForComparison(shortAlias, "win32")).toBe(identityOf(longDir));
  });

  it("preserves Unicode path segments", () => {
    expect(normalizePathForComparison(unicodeDir, "win32")).toBe(identityOf(unicodeDir));
    expect(normalizePathForComparison(unicodeDir.toUpperCase(), "win32")).toBe(identityOf(unicodeDir));
  });

  it("appends a tail that does not exist yet to the resolved existing prefix", () => {
    const expected = `${identityOf(longDir)}/not-yet/deeper/file.txt`;

    expect(normalizePathForComparison(NodePath.join(longDir, "not-yet", "deeper", "file.txt"), "win32")).toBe(expected);
    expect(normalizePathForComparison(NodePath.join(linkDir, "not-yet", "deeper", "file.txt"), "win32")).toBe(expected);
  });

  it("resolves the existing prefix of a missing tail under a short alias", (ctx) => {
    if (shortAlias === longDir) ctx.skip();
    expect(normalizePathForComparison(NodePath.join(shortAlias, "not-yet"), "win32")).toBe(
      `${identityOf(longDir)}/not-yet`,
    );
  });

  it("keeps a path whose drive does not exist lexical", (ctx) => {
    const freeDrive = "ZYXWVUTSRQPONMLKJIHGFED".split("").find((letter) => !NodeFS.existsSync(`${letter}:\\`));
    if (freeDrive === undefined) return ctx.skip();
    expect(normalizePathForComparison(`${freeDrive}:\\Does\\Not\\Exist`, "win32")).toBe(
      `${freeDrive.toLowerCase()}:/does/not/exist`,
    );
  });
});

describe.skipIf(process.platform === "win32")("path identity on a non-Windows platform", () => {
  it("stays lexical and case sensitive", () => {
    expect(normalizePathForComparison("/Workspace/Mcode/", "linux")).toBe("/Workspace/Mcode");
    expect(normalizePathForComparison("/Workspace/Mcode/a/../b", "linux")).toBe("/Workspace/Mcode/b");
  });
});
