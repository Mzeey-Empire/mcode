import { describe, expect, it } from "vitest";
import { projectRootTestFixture } from "../../../features/projects/composition/project-root-test-support.js";
import * as NodeCrypto from "node:crypto";
import { notifyCommittedCanonicalEvents } from "../../../features/agents/canonical/committed-canonical-events.js";

describe("passive feature composition", () => {
  it("keeps one settings, handoff and startup instance in the owning server graph", async () => {
    const { root, construction } = await projectRootTestFixture();
    const settings = root.settingsService;
    const handoff = root.handoff;
    const startup = root.startups;
    try {
      expect(construction.control.mock.calls[0]?.[0].settings).toBe(settings);
      expect(construction.terminals.mock.calls[0]?.[0].settings).toBe(settings);
      expect(construction.lifecycle.mock.calls[0]?.[0].handoff).toBe(handoff.storage);
      expect(construction.gitWorkflows.mock.calls[0]?.[0].handoff).toBe(handoff.checkout);
      expect(construction.control.mock.calls[0]?.[0].startups).toBe(startup.service);
      expect(root.threadControl.cancellation.threadStartupFetchDecisions).toBe(startup.fetchDecisions);
      expect(construction.startups.mock.results[0]?.value.phaseObserver).toBe(startup.phaseObserver);
      const workspace = await root.repositories.projects.workspaces.create("Startup sharing", "startup-sharing");
      const startupId = NodeCrypto.randomUUID();
      await startup.service.start({ startupId, workspaceId: workspace.id, kind: "direct" });
      await startup.service.advance(startupId, "thread");
      const thread = await startup.service.createAndBindThread(startupId, {
        args: [workspace.id, "Startup thread", "direct", "main", false, "codex", undefined, undefined, undefined],
      });
      await startup.service.advance(startupId, "agent");
      expect(startup.repo.findById(startupId)?.threadId).toBe(thread.id);
      startup.phaseObserver.start();
      const at = "2026-12-13T00:00:00.000Z";
      notifyCommittedCanonicalEvents([{
        eventId: "composition-provider-started", routing: { threadId: thread.id, turnId: "turn", executionId: "execution" },
        sourceProviderId: "codex", sourceIdentities: [], acceptedSequence: 1, durableRevision: 1,
        serverTimestamps: { acceptedAt: at, persistedAt: at }, payload: { type: "turn.provider-started", at },
      }]);
      await startup.phaseObserver.stop();
      expect(startup.service.get(startupId)?.state).toBe("completed");
      expect(startup.repo.findById(startupId)?.state).toBe("completed");
    } finally {
      await startup.phaseObserver.stop();
      await startup.service.stopListeners();

    }
  });
});
