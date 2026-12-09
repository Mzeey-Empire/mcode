import "reflect-metadata";
import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockWorkspace } from "@mcode/contracts/testing";
import { FileService } from "../file-service.js";
import { WorkspaceFileNotFoundError } from "../workspace-file-access.js";
import { FilesystemBrowser } from "../../lifecycle/filesystem-browser.js";
import { GitWorktreeService } from "../../git/git-worktree-service.js";

vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof NodeFS>();
  return {
    ...original,
    realpathSync: vi.fn(original.realpathSync),
    statSync: vi.fn(original.statSync),
    promises: { ...original.promises, open: vi.fn(original.promises.open) },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof NodeFSPromises>();
  return { ...original, readdir: vi.fn(original.readdir) };
});

class FileReadFailure extends Error {
  readonly code = "EIO";
}

describe("file Effect boundary contracts", () => {
  let root: string;
  let service: FileService;

  beforeEach(() => {
    root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-file-effects-"));
    NodeFS.writeFileSync(NodePath.join(root, "inside.txt"), "inside\n");
    service = new FileService(
      { findById: () => createMockWorkspace({ path: root }) },
      { findById: () => null },
      { resolveWorkingDir: GitWorktreeService.prototype.resolveWorkingDir },
      { exec: async () => ({ stdout: "", stderr: "" }) },
      { platform: process.platform },
    );
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    NodeFS.rmSync(root, { recursive: true, force: true });
  });

  it.each(["../outside.txt", "sub/../../outside.txt"])("rejects escape %s before any filesystem access", async (path) => {
    const failure: unknown = await service.read("workspace", path).catch((error: unknown) => error);
    expect(Object.getPrototypeOf(failure)).toBe(Error.prototype);
    expect(failure).toHaveProperty("message", "Invalid file path");
    expect(failure).not.toHaveProperty("code");
    expect(NodeFS.realpathSync).not.toHaveBeenCalled();
    expect(NodeFS.statSync).not.toHaveBeenCalled();
    expect(NodeFS.promises.open).not.toHaveBeenCalled();
  });

  it("rethrows the exact filesystem failure through the file Promise facade", async () => {
    const failure = new FileReadFailure("Cannot read workspace file");
    vi.mocked(NodeFS.promises.open).mockRejectedValueOnce(failure);
    await expect(service.read("workspace", "inside.txt")).rejects.toBe(failure);
  });

  it("keeps the typed missing-file error and its wire code", async () => {
    const failure: unknown = await service.read("workspace", "missing.txt").catch((error: unknown) => error);
    expect(Object.getPrototypeOf(failure)).toBe(WorkspaceFileNotFoundError.prototype);
    expect(failure).toMatchObject({
      code: "not_found",
      message: "This file no longer exists.",
    });
  });

  it("still reads bounded text through the Promise facade", async () => {
    await expect(service.read("workspace", "inside.txt")).resolves.toEqual({
      kind: "text", path: "inside.txt", size: 7, content: "inside\n", encoding: "utf-8",
    });
  });

  it("rethrows the exact directory I/O failure through the browser facade", async () => {
    const failure = new FileReadFailure("Cannot list workspace folder");
    vi.mocked(NodeFSPromises.readdir).mockRejectedValueOnce(failure);
    await expect(new FilesystemBrowser().browse(root)).rejects.toBe(failure);
  });
});
