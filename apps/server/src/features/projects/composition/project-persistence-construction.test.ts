import { createServerRepositories } from "../../../application/composition/server-repositories.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProjectRepositories } from "./project-persistence.js";
import { agentStorageTestWriter, closeAgentStorageTestDatabases, openAgentStorageTestDatabase } from "../../agents/__tests__/agent-storage-fixture.js";

afterEach(async () => {
  vi.restoreAllMocks();
  await closeAgentStorageTestDatabases();
});

describe("project persistence construction", () => {
  it("retains the composed repositories across access through their owner", async () => {
    const db = openAgentStorageTestDatabase();
    const owner = createServerRepositories({ db, writer: agentStorageTestWriter(db) });
    const repositories = owner.projects;

    expect(owner.projects.workspaces).toBe(repositories.workspaces);
    expect(owner.projects.workspaces).toBe(repositories.workspaces);
    expect(owner.projects.workspaceStore).toBe(repositories.workspaceStore);
    expect(owner.projects.actionRuns).toBe(repositories.actionRuns);
    expect(owner.projects.environmentConfiguration).toBe(repositories.environmentConfiguration);
    expect(owner.projects.commitRequests).toBe(repositories.commitRequests);
  });

  it("constructs usable persistence without reflection metadata", async () => {
    const db = openAgentStorageTestDatabase();
    const writer = agentStorageTestWriter(db);
    const repositories = createProjectRepositories({ db, writer });

    expect(repositories.workspaces.findById("missing")).toBeNull();
    expect(repositories.workspaceStore.findById("missing")).toBeNull();
    expect(repositories.actionRuns.list("missing")).toEqual([]);
    expect(repositories.environmentConfiguration.storageMode("missing")).toBeNull();
    expect(repositories.commitRequests.findById("missing")).toBeNull();
    const workspace = await repositories.workspaces.create("Composed project", "/fixture/project");
    await repositories.environmentConfiguration.setStorageMode(workspace.id, "shared");
    expect(repositories.workspaceStore.findById(workspace.id)?.name).toBe("Composed project");
    expect(repositories.environmentConfiguration.storageMode(workspace.id)).toBe("shared");
  });
});
