import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WS_METHODS } from "@mcode/contracts/ws/methods";
import { openReadOnlyDatabase } from "../../../../runtime/persistence/sqlite/read-only-database.js";
import { createOwnedTestDatabase, type OwnedTestDatabase } from "../../testing/owned-test-database.js";
import { WorkspaceRepo } from "../../persistence/workspace-repo.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { FakeGitExecutor } from "../../git/execution/index.js";
import { noProjectFolderName } from "../no-project-folder-name.js";
import { WorkspaceService } from "../workspace-service.js";

vi.mock("node:os", async (importOriginal) => {
  const original = await importOriginal<typeof NodeOS>();
  return { ...original, homedir: vi.fn(original.homedir) };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof NodeFSPromises>();
  return { ...original, access: vi.fn(original.access), stat: vi.fn(original.stat) };
});

describe("WorkspaceService.create", () => {
  let directory: string;
  let home: string;
  let project: string;
  let owned: OwnedTestDatabase;
  let reader: Database;
  let repo: WorkspaceRepo;
  let threads: ThreadRepo;
  let service: WorkspaceService;
  let git: FakeGitExecutor;

  beforeEach(async () => {
    vi.setSystemTime(new Date(2026, 0, 5, 12));
    directory = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "workspace-create-"));
    directory = await NodeFSPromises.realpath(directory);
    home = NodePath.join(directory, "home");
    project = NodePath.join(home, "project");
    await NodeFSPromises.mkdir(project, { recursive: true });
    vi.mocked(NodeOS.homedir).mockReturnValue(home);
    owned = createOwnedTestDatabase();
    reader = openReadOnlyDatabase(owned.db.filename);
    repo = new WorkspaceRepo(reader, owned.writer);
    threads = new ThreadRepo(reader, owned.writer);
    git = new FakeGitExecutor();
    service = new WorkspaceService(repo, threads, owned.writer,
      { removeForThread: vi.fn() },
      {
        teardownThread: vi.fn(async () => undefined),
        deletePersistentData: async <Result>(_ids: readonly string[], remove: () => Promise<Result>) => remove(),
        beginDeletion: () => ({ ready: Promise.resolve(), release: () => {} }),
        notifyThreadsHidden: vi.fn(),
      },
      git,
      { killByThread: vi.fn(async () => undefined) },
      directory,
    );
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.resetAllMocks();
    await owned.writer.barrier();
    reader.close(true);
    await owned.close();
    await NodeFSPromises.rm(directory, { recursive: true, force: true });
  });

  it("registers a real folder and derives its name when omitted", async () => {
    const result = await service.create(undefined, project);
    expect(result).toMatchObject({ ok: true, reused: false, workspace: { name: "project", path: project } });
    if (!result.ok) throw new Error("Expected successful registration");
    expect(repo.listAll()).toEqual([result.workspace]);
  });

  it.each(["directory", "file", "missing"])("detects a %s Git marker when Git fails", async (marker) => {
    git.setResponse(["rev-parse", "--git-dir"], new Error("Git unavailable"));
    const path = NodePath.join(project, ".git");
    if (marker === "directory") await NodeFSPromises.mkdir(path);
    if (marker === "file") await NodeFSPromises.writeFile(path, "gitdir: ../checkout.git");

    const result = await service.create(undefined, project);
    expect(result).toMatchObject({
      ok: true, reused: false, workspace: { path: project, is_git_repo: marker !== "missing" },
    });
    expect(repo.listAll().map((workspace) => workspace.is_git_repo)).toEqual([marker !== "missing"]);
  });

  it("rejects a second creation with the same no-project ID and preserves the original workspace", async () => {
    const firstProject = await repo.create("First", project);
    const secondProject = await repo.create("Second", NodePath.join(directory, "second"));
    const id = crypto.randomUUID();
    const root = NodePath.join(directory, "no-project");
    const first = await service.createNoProject(id, "First task");
    const notes = NodePath.join(first.path, "notes.txt");
    await NodeFSPromises.writeFile(notes, "original notes");
    await expect(service.createNoProject(id, "Different task")).rejects.toThrow(/Workspace ID.*already exists/);

    const name = `2026-01-05-first-task-${id}`;
    expect(first).toMatchObject({ id, path: NodePath.join(root, name), name: "No project", kind: "no_project", is_git_repo: false });
    expect(await NodeFSPromises.readdir(root)).toEqual([name]);
    expect(await NodeFSPromises.readFile(notes, "utf8")).toBe("original notes");
    expect(service.list()).toContainEqual(first);
    expect(repo.findById(firstProject.id)?.sort_order).toBe(1);
    expect(repo.findById(secondProject.id)?.sort_order).toBe(0);
    expect(repo.search("", 10).map((workspace) => workspace.id).sort()).toEqual([firstProject.id, secondProject.id].sort());
    expect(repo.search("No project", 10)).toEqual([]);
  });

  it("rejects Add project on the no-project root and its descendants", async () => {
    const workspace = await service.createNoProject(crypto.randomUUID(), undefined);
    const subfolder = NodePath.join(workspace.path, "subfolder");
    await NodeFSPromises.mkdir(subfolder);
    for (const path of [NodePath.dirname(workspace.path), workspace.path, subfolder]) {
      expect(await service.create(undefined, path)).toMatchObject({
        ok: false, error: { code: "reserved_folder" },
      });
    }
    expect(repo.listAll()).toEqual([workspace]);
  });

  it.each([
    { hint: "../../etc", slug: "etc" },
    { hint: "..\\..\\x", slug: "x" },
  ])("keeps the folder under the no-project root for hint $hint", async ({ hint, slug }) => {
    const id = crypto.randomUUID();
    const workspace = await service.createNoProject(id, hint);

    expect(workspace.path).toBe(NodePath.join(directory, "no-project", `2026-01-05-${slug}-${id}`));
    expect((await NodeFSPromises.stat(workspace.path)).isDirectory()).toBe(true);
  });

  it("rolls back the new row when the named folder already exists", async () => {
    const id = crypto.randomUUID();
    const hint = "Previous thread";
    const path = NodePath.join(directory, "no-project", noProjectFolderName(id, hint, new Date()));
    await NodeFSPromises.mkdir(path, { recursive: true });
    const notes = NodePath.join(path, "notes.txt");
    await NodeFSPromises.writeFile(notes, "previous thread notes");

    await expect(service.createNoProject(id, hint)).rejects.toThrow("No project folder still exists");
    expect(repo.findByIdIncludeDeleted(id)).toBeNull();
    expect(await NodeFSPromises.readFile(notes, "utf8")).toBe("previous thread notes");
  });

  it.for([
    { target: "outside the root" },
    { target: "a sibling folder" },
  ])("rejects creation when the no-project leaf points to $target", async ({ target }, { skip }) => {
    const id = crypto.randomUUID();
    const root = NodePath.join(directory, "no-project");
    const path = NodePath.join(root, noProjectFolderName(id, undefined, new Date()));
    await NodeFSPromises.mkdir(root);
    const linkTarget = target === "a sibling folder" ? (await service.createNoProject(crypto.randomUUID(), undefined)).path : project;
    try {
      await NodeFSPromises.symlink(linkTarget, path, process.platform === "win32" ? "junction" : "dir");
    } catch {
      skip();
      return;
    }

    await expect(service.createNoProject(id, undefined)).rejects.toThrow(/No project folder/);
    expect(repo.findByIdIncludeDeleted(id)).toBeNull();
  });

  it("refuses a redirected no-project root before creating a leaf", async ({ skip }) => {
    const root = NodePath.join(directory, "no-project");
    try {
      await NodeFSPromises.symlink(project, root, process.platform === "win32" ? "junction" : "dir");
    } catch {
      skip();
      return;
    }

    await expect(service.createNoProject(crypto.randomUUID(), undefined)).rejects.toThrow("No project root");
    expect(await NodeFSPromises.readdir(project)).toEqual([]);
  });

  it("reuses a legacy registration stored under a non-canonical alias", async () => {
    const alias = NodePath.join(directory, "alias");
    await NodeFSPromises.symlink(project, alias, "junction");
    const legacy = await repo.create("Legacy", alias, false);

    for (const path of [alias, project]) {
      const result = await service.create(undefined, path);
      expect(result).toMatchObject({ ok: true, reused: true, workspace: { id: legacy.id, path: alias } });
      expect(repo.listAll()).toHaveLength(1);
    }
  });

  it("reuses the same folder, including a trailing separator, without a second row", async () => {
    const first = await service.create("Chosen name", project);
    if (!first.ok) throw new Error("Expected successful registration");
    for (const path of [project, `${project}${NodePath.sep}`]) {
      const result = await service.create("Ignored rename", path);
      expect(result).toMatchObject({ ok: true, reused: true, workspace: { id: first.workspace.id, name: "Chosen name", path: project } });
      if (!result.ok) throw new Error("Expected successful reuse");
      expect(repo.listAll()).toEqual([result.workspace]);
    }
  });

  it("expands a folder below home using the browser's tilde syntax", async () => {
    expect(await service.create(undefined, "~/project")).toMatchObject({
      ok: true, reused: false, workspace: { name: "project", path: project },
    });
  });

  it("rejects a missing folder instead of registering its parent", async () => {
    expect(await service.create(undefined, NodePath.join(project, "missing"))).toMatchObject({
      ok: false, error: { code: "path_not_found" },
    });
    expect(repo.listAll()).toEqual([]);
  });

  it("rejects a file", async () => {
    const file = NodePath.join(project, "file.txt");
    await NodeFSPromises.writeFile(file, "fixture");
    expect(await service.create(undefined, file)).toMatchObject({ ok: false, error: { code: "not_a_directory" } });
    expect(repo.listAll()).toEqual([]);
  });

  it("rejects a relative path", async () => {
    expect(await service.create(undefined, "relative/project")).toMatchObject({ ok: false, error: { code: "path_not_absolute" } });
    expect(repo.listAll()).toEqual([]);
  });

  it("rejects home as an absolute path or a tilde path", async () => {
    for (const path of [home, `${home}${NodePath.sep}`, "~", `~${NodePath.sep}`]) {
      expect(await service.create(undefined, path)).toMatchObject({ ok: false, error: { code: "too_broad" } });
    }
    expect(repo.listAll()).toEqual([]);
  });

  it("rejects the filesystem root", async () => {
    expect(await service.create(undefined, NodePath.parse(project).root)).toMatchObject({ ok: false, error: { code: "too_broad" } });
    expect(repo.listAll()).toEqual([]);
  });

  it("canonicalizes directory links before home rejection and workspace reuse", async () => {
    const homeAlias = NodePath.join(directory, "home-alias");
    const projectAlias = NodePath.join(directory, "project-alias");
    await NodeFSPromises.symlink(home, homeAlias, "junction");
    await NodeFSPromises.symlink(project, projectAlias, "junction");
    expect(await service.create(undefined, homeAlias)).toMatchObject({ ok: false, error: { code: "too_broad" } });
    const first = await service.create(undefined, project);
    if (!first.ok) throw new Error("Expected successful registration");
    expect(await service.create(undefined, projectAlias)).toMatchObject({ ok: true, reused: true, workspace: { id: first.workspace.id, path: project } });
    expect(repo.listAll().map((workspace) => workspace.id)).toEqual([first.workspace.id]);
  });

  it.each(["EACCES", "EPERM"])("returns permission_denied when the read check fails with %s", async (code) => {
    vi.mocked(NodeFSPromises.access).mockRejectedValueOnce(Object.assign(new Error("Access denied"), { code }));
    expect(await service.create(undefined, project)).toMatchObject({ ok: false, error: { code: "permission_denied" } });
    expect(repo.listAll()).toEqual([]);
  });

  it("does not turn unexpected filesystem failures into validation errors", async () => {
    const failure = Object.assign(new Error("I/O failure"), { code: "EIO" });
    vi.mocked(NodeFSPromises.stat).mockRejectedValueOnce(failure);
    await expect(service.create(undefined, project)).rejects.toBe(failure);
    expect(repo.listAll()).toEqual([]);
  });

  it("evicts a soft-deleted workspace even while it still owns threads", async () => {
    const stale = await repo.create("Deleted", project);
    const thread = await threads.create(stale.id, "Old thread", "direct", "main");
    await repo.softDelete(stale.id);
    const result = await service.create("Replacement", `${project}${NodePath.sep}`);
    expect(result).toMatchObject({ ok: true, reused: false, workspace: { name: "Replacement", path: project } });
    if (!result.ok) throw new Error("Expected replacement registration");
    expect(result.workspace.id).not.toBe(stale.id);
    expect(repo.findByIdIncludeDeleted(stale.id)).toBeNull();
    expect(threads.findById(thread.id)).toBeNull();
    expect(repo.listAll()).toEqual([result.workspace]);
  });
});

describe("workspace.create parameters", () => {
  const schema = WS_METHODS()["workspace.create"].params;

  it("trims values and allows the server to derive the name", () => {
    expect(schema.parse({ path: " /project " })).toEqual({ path: "/project" });
    expect(schema.parse({ path: " /project ", name: " Project " })).toEqual({ path: "/project", name: "Project" });
    expect(schema.parse({ path: "p".repeat(4096), name: "n".repeat(120) })).toEqual({ path: "p".repeat(4096), name: "n".repeat(120) });
  });

  it.each([
    { path: " " },
    { path: "p".repeat(4097) },
    { path: "/project", name: " " },
    { path: "/project", name: "n".repeat(121) },
  ])("rejects empty or overlong parameters %#", (params) => {
    expect(schema.safeParse(params).success).toBe(false);
  });
});

describe("workspace.createNoProject parameters", () => {
  const schema = WS_METHODS()["workspace.createNoProject"].params;
  const id = "56a6c168-2120-4fc7-82f9-46d161f44510";

  it("accepts an omitted hint or preserves up to 200 characters", () => {
    const nameHint = " " + "x".repeat(198) + " ";
    expect(schema.parse({ id })).toEqual({ id });
    expect(schema.parse({ id, nameHint })).toEqual({ id, nameHint });
  });

  it("rejects a hint longer than 200 characters", () => {
    expect(schema.safeParse({ id, nameHint: "x".repeat(201) }).success).toBe(false);
  });
});
