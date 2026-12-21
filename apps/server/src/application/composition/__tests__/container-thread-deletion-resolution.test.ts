import { describe, expect, it, vi } from "vitest";
import { threadControlCompositionFixture } from "../../../features/thread-control/composition/thread-control-composition-test-support.js";

describe("server thread deletion composition", () => {
  it("binds thread admission before the manual CI watcher registration and deletion after it", async () => {
    const fixture = await threadControlCompositionFixture();
    const { root, construction } = fixture;
    const progress = root.agents.workers.progress;
    expect("ciWatcher" in root).toBe(false);
    root.threadLifecycle.bindAcceptedProgress(progress);
    const ciWatcher = fixture.late.ciWatcher();
    const notReady = new Error("CI watcher is not ready");
    const ciOwner = vi.spyOn(fixture.late, "ciWatcher").mockImplementation(() => { throw notReady; });
    const deletion = root.deletion;
    deletion.bindAcceptedProgress(progress);
    expect(construction.workspace.mock.calls[0]?.[0].deletion).toBe(deletion);
    try {
      const workspace = await root.repositories.projects.workspaces.create("deletion-composition", ".dev/fixture-repo");
      const threads = root.repositories.threads.threads;
      const thread = await threads.create(workspace.id, "Deletion composition", "direct", "main", true, "codex");
      await expect(deletion.teardownThread(thread.id)).rejects.toBe(notReady);
      expect(ciWatcher.teardownThread).not.toHaveBeenCalled();
      ciOwner.mockReturnValue(ciWatcher);
      await deletion.teardownThread(thread.id);
      expect(ciWatcher.teardownThread).toHaveBeenCalledExactlyOnceWith(thread.id);
      await deletion.deletePersistentData([thread.id], async () => threads.hardDelete(thread.id));
      expect(threads.findById(thread.id)).toBeNull();
    } finally {
      await fixture.close();
    }
  });
});
