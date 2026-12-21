import { disableReflectionMetadata, lateOwner, threadControlCompositionFixture } from "./thread-control-composition-test-support.js";
import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { createThreadPersistenceTestRuntime } from "../testing/thread-persistence-test-runtime.js";
import { createNoProjectWorkspaceCleanup } from "./no-project-workspace-cleanup.js";

afterEach(() => vi.restoreAllMocks());

async function dependencies() {
  const persistence = createThreadPersistenceTestRuntime();
  await persistence.writer.whenReady();
  const mcodeDir = await NodeFSPromises.realpath(NodePath.dirname(persistence.database.filename));
  const orphan = NodePath.join(mcodeDir, "no-project", "2026-12-11-orphan-00000000-0000-4000-8000-000000000001");
  NodeFS.mkdirSync(orphan, { recursive: true });
  const attachments = { removeForThread: () => { throw new Error("Unexpected attachment deletion"); } };
  const moves = { cleanExpiredSources: async () => undefined, protectsFolder: () => false };
  return {
    workspaces: new WorkspaceRepo(persistence.reader, persistence.writer), attachments, mcodeDir, moves, orphan,
  };
}

describe("No project workspace cleanup construction", () => {
  it("waits for move retention, then bridges one passive instance in the resolving container", async () => {
    const fixture = await threadControlCompositionFixture();
    try {
      const orphan = NodePath.join(fixture.directory, "no-project", "2026-12-11-orphan-00000000-0000-4000-8000-000000000001");
      NodeFS.mkdirSync(orphan, { recursive: true });
      const moves = lateOwner<Parameters<typeof createNoProjectWorkspaceCleanup>[0]["moves"]>("WorkspaceMoveRetention");
      vi.spyOn(fixture.late, "moves").mockImplementation(() => moves.get());
      const sweep = fixture.root.sweep;
      expect(fixture.construction.cleanup.mock.calls[0]?.[0].sweep).toBe(sweep);
      expect(NodeFS.existsSync(orphan)).toBe(true);
      await expect(sweep.run()).rejects.toThrow(/WorkspaceMoveRetention/);
      expect(NodeFS.existsSync(orphan)).toBe(true);
      moves.bind({ cleanExpiredSources: async () => {}, protectsFolder: () => false });
      await sweep.run();
      expect(NodeFS.existsSync(orphan)).toBe(false);
    } finally { await fixture.close(); }
  });

  it("constructs without metadata and preserves folders protected by move retention", async () => {
    const inputs = await dependencies();
    disableReflectionMetadata();
    const sweep = createNoProjectWorkspaceCleanup({ ...inputs, moves: {
      ...inputs.moves, protectsFolder: (path) => path === inputs.orphan,
    } });

    await sweep.run();
    expect(NodeFS.existsSync(inputs.orphan)).toBe(true);
    await createNoProjectWorkspaceCleanup(inputs).run();
    expect(NodeFS.existsSync(inputs.orphan)).toBe(false);
  });
});
