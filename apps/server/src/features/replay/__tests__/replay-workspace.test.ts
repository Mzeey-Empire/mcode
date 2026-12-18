import "reflect-metadata";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Database } from "bun:sqlite";
import { REPLAY_WORKSPACE_ID } from "@mcode/contracts/models/replay";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { createOwnedTestDatabase, type OwnedTestDatabase } from "../../projects/testing/owned-test-database.js";
import { openReadOnlyDatabase } from "../../../runtime/persistence/sqlite/read-only-database.js";
import { ensureReplayWorkspace, ensureReplayWorkspaceInReplayMode } from "../replay-workspace.js";

describe("ensureReplayWorkspace", () => {
  let db: Database | null = null;
  let owner: OwnedTestDatabase | undefined;
  const roots: string[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    db?.close(true);
    db = null;
    await owner?.close();
    owner = undefined;
    for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
  });

  function setup() {
    owner = createOwnedTestDatabase();
    db = openReadOnlyDatabase(owner.db.filename);
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-replay-workspace-"));
    roots.push(root);
    return { workspaceRepo: new WorkspaceRepo(db, owner.writer), root, path: NodePath.resolve(root, ".dev/replays/project") };
  }

  it("registers the Replays workspace under its fixed id before any play", async () => {
    const { workspaceRepo, root, path } = setup();

    await ensureReplayWorkspace({ workspaceRepo }, root);

    expect(workspaceRepo.findById(REPLAY_WORKSPACE_ID)).toMatchObject({ id: REPLAY_WORKSPACE_ID, name: "Replays", path, kind: "project" });
  });

  it("creates the workspace at startup only in replay mode", async () => {
    const { workspaceRepo, root } = setup();
    vi.stubEnv("MCODE_WORKTREE_IDENTITY", root);

    await ensureReplayWorkspaceInReplayMode(undefined, { workspaceRepo });
    expect(workspaceRepo.listAll()).toHaveLength(0);

    await ensureReplayWorkspaceInReplayMode("replay", { workspaceRepo });
    await ensureReplayWorkspaceInReplayMode("replay", { workspaceRepo });
    expect(workspaceRepo.listAll().map((workspace) => workspace.id)).toEqual([REPLAY_WORKSPACE_ID]);
  });

  it("creates one workspace when startup runs twice", async () => {
    const { workspaceRepo, root } = setup();

    const first = await ensureReplayWorkspace({ workspaceRepo }, root);
    const second = await ensureReplayWorkspace({ workspaceRepo }, root);

    expect(second.id).toBe(first.id);
    expect(workspaceRepo.listAll()).toHaveLength(1);
  });

  it("refuses a replay path another workspace already holds", async () => {
    const { workspaceRepo, root, path } = setup();
    const other = await workspaceRepo.create("Other", path, true);

    await expect(ensureReplayWorkspace({ workspaceRepo }, root)).rejects.toThrow(`registered as workspace ${other.id}`);
    expect(workspaceRepo.findById(REPLAY_WORKSPACE_ID)).toBeNull();
  });

  it("replaces a removed Replays workspace that has no threads left", async () => {
    const { workspaceRepo, root } = setup();
    await ensureReplayWorkspace({ workspaceRepo }, root);
    await workspaceRepo.softDelete(REPLAY_WORKSPACE_ID);

    const recreated = await ensureReplayWorkspace({ workspaceRepo }, root);

    expect(recreated.id).toBe(REPLAY_WORKSPACE_ID);
    expect(workspaceRepo.listAll()).toHaveLength(1);
  });
});
