import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireWorkspaceMoveGate, assertTerminalOutsideMove, isInsideMoveSource } from "../workspace-move-gate.js";

vi.mock("node:fs/promises", async (importOriginal) => ({ ...await importOriginal<typeof NodeFSPromises>() }));

describe("workspace move path checks", () => {
  let root: string;
  let source: string;
  let inside: string;

  beforeEach(async () => {
    root = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "workspace-move-gate-"));
    source = NodePath.join(root, "source");
    inside = NodePath.join(source, "nested");
    await NodeFSPromises.mkdir(inside, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await NodeFSPromises.rm(root, { recursive: true, force: true });
  });

  it("refuses a terminal through a directory alias and allows a sibling", async () => {
    const alias = NodePath.join(root, "alias");
    const sibling = NodePath.join(root, "source-other");
    await NodeFSPromises.symlink(source, alias, process.platform === "win32" ? "junction" : "dir");
    await NodeFSPromises.mkdir(sibling);
    const release = acquireWorkspaceMoveGate("moving-workspace", source);
    if (!release) throw new Error("Expected the move gate");
    try {
      await expect(Promise.resolve().then(() => assertTerminalOutsideMove(NodePath.join(alias, "nested"), [])))
        .rejects.toThrow(/moving to a project/);
      await expect(Promise.resolve().then(() => assertTerminalOutsideMove(sibling, []))).resolves.toBeUndefined();
    } finally {
      release();
    }
  });

  it("keeps recorded source refusals when the source or nested folder is missing", async () => {
    await NodeFSPromises.rm(source, { recursive: true });
    await expect(Promise.resolve().then(() => assertTerminalOutsideMove(inside, [source])))
      .rejects.toThrow(/moving to a project/);
    expect(await isInsideMoveSource(source, NodePath.join(root, "source-other"))).toBe(false);
  });

  it("preserves the platform result for a path below a real file", async () => {
    const file = NodePath.join(root, "file");
    await NodeFSPromises.writeFile(file, "not a directory");
    const checking = Promise.resolve().then(() => isInsideMoveSource(source, NodePath.join(file, "nested")));
    if (process.platform === "win32") {
      await expect(checking).resolves.toBe(false);
    } else {
      await expect(checking).rejects.toMatchObject({ code: "ENOTDIR" });
    }
  });

  it("does not hide a filesystem permission error", async () => {
    vi.spyOn(NodeFSPromises, "realpath").mockRejectedValueOnce(Object.assign(new Error("Denied"), { code: "EACCES" }));
    await expect(Promise.resolve().then(() => isInsideMoveSource(source, inside))).rejects.toMatchObject({ code: "EACCES" });
  });

  it("does not finish a containment check before filesystem resolution completes", async () => {
    const proceed = Promise.withResolvers<void>();
    const realpath = NodeFSPromises.realpath;
    vi.spyOn(NodeFSPromises, "realpath").mockImplementation(async (path) => {
      await proceed.promise;
      return realpath(path);
    });
    let completed = false;
    const checking = Promise.resolve().then(() => isInsideMoveSource(source, inside)).then((result) => {
      completed = true;
      return result;
    });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(completed).toBe(false);
    } finally {
      proceed.resolve();
    }
    expect(await checking).toBe(true);
  });

  it("refuses a move acquired while another source is being resolved", async () => {
    const unrelated = NodePath.join(root, "unrelated");
    await NodeFSPromises.mkdir(unrelated);
    const proceed = Promise.withResolvers<void>();
    const realpath = NodeFSPromises.realpath;
    vi.spyOn(NodeFSPromises, "realpath").mockImplementationOnce(async (path) => {
      await proceed.promise;
      return realpath(path);
    });
    const checking = assertTerminalOutsideMove(inside, [unrelated]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const release = acquireWorkspaceMoveGate("new-moving-workspace", source);
    if (!release) throw new Error("Expected the move gate");
    try {
      const refused = expect(checking).rejects.toThrow(/moving to a project/);
      proceed.resolve();
      await refused;
    } finally {
      proceed.resolve();
      release();
    }
  });
});
