import { projectCompositionTestFixture } from "./project-composition-test-support.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { agentStorageTestWriter, closeAgentStorageTestDatabases, openAgentStorageTestDatabase } from "../../agents/__tests__/agent-storage-fixture.js";
import { TurnSnapshotRepo } from "../../agents/turns/persistence/turn-snapshot-repo.js";
import { StoreIdSchema } from "../diffs/snapshots/snapshot-store-identity.js";
import { FakeGitExecutor } from "../git/execution/fake-git-executor.js";
import { RepositoryGitMutationLock } from "../git/repository-git-mutation-lock.js";
import { createProjectSnapshots } from "./project-snapshots.js";

afterEach(async () => {
  vi.restoreAllMocks();
  await closeAgentStorageTestDatabases();
});

function dependencies() {
  const db = openAgentStorageTestDatabase();
  const writer = agentStorageTestWriter(db);
  return {
    db,
    writer,
    git: new FakeGitExecutor(),
    mutationLock: new RepositoryGitMutationLock(hostRuntime),
    storeId: StoreIdSchema.parse("e468694a-703e-49a1-96ad-2008ec8f37e9"),
    host: hostRuntime,
    runner: { run: runBoundary, start: startBoundary },
    turnSnapshots: new TurnSnapshotRepo(db, writer),
  };
}

describe("project snapshot construction", () => {
  it("retains one set of snapshot services through the project owner", async () => {
    const { projects, inputs } = await projectCompositionTestFixture();
    const services = projects.snapshots;

    expect(projects.snapshots.snapshots).toBe(services.snapshots);
    expect(projects.snapshots.snapshots).toBe(services.snapshots);
    expect(projects.snapshots.pins).toBe(services.pins);
    expect(projects.snapshots.pins).toBe(services.pins);
    expect(projects.snapshots.ranges).toBe(services.ranges);
    expect(inputs.git.calls).toEqual([]);
  });

  it("builds usable snapshots and missing-turn reads without reflection metadata", async () => {
    const inputs = dependencies();
    const services = createProjectSnapshots(inputs);
    inputs.git.setResponse(["diff", "--find-renames", "before", "after"], {
      stdout: "diff --git a/file.txt b/file.txt\n@@ -1 +1 @@\n-before\n+after\n",
      stderr: "",
    });

    await expect(services.snapshots.getDiff("/fixture", "before", "after"))
      .resolves.toBe("diff --git a/file.txt b/file.txt\n@@ -1 +1 @@\n-before\n+after\n");
    expect(services.ranges.turnSnapshotRange("missing-thread", "missing-message"))
      .toEqual({ status: "unavailable", reason: "snapshot-expired" });
    await services.pins.drain();
  });
});
