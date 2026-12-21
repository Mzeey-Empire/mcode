import { describe, expect, it } from "vitest";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { createThreadPersistenceTestRuntime } from "../../../thread-control/testing/thread-persistence-test-runtime.js";
import { ThreadStartupService } from "../../thread-startup-service.js";
import { createThreadStartupServices } from "../create-thread-startup-services.js";
import { notifyCommittedCanonicalEvents } from "../../../agents/canonical/committed-canonical-events.js";

describe("createThreadStartupServices", () => {
  it("exposes a shared startup service through the feature composition", async () => {
    const persistence = createThreadPersistenceTestRuntime();
    await persistence.writer.whenReady();
    const services = createThreadStartupServices({
      database: persistence.reader,
      writer: persistence.writer,
      effectRunner: { run: runBoundary, start: startBoundary },
    });
    const service = services.service;

    try {
      expect(service).toBeInstanceOf(ThreadStartupService);
      const workspaceId = "00000000-0000-4000-8000-000000000201";
      const startupId = "00000000-0000-4000-8000-000000000101";
      persistence.database.query("INSERT INTO workspaces (id, name, path, provider_config) VALUES (?, ?, ?, ?)")
        .run(workspaceId, "Composition", "/fixture", "{}");
      await service.start({ startupId, workspaceId, kind: "direct" });
      await service.advance(startupId, "thread");
      const thread = await service.createAndBindThread(startupId, { args: [workspaceId, "Startup", "direct", "main", false, "codex", undefined, undefined, undefined] });
      await service.advance(startupId, "agent");
      const transitions: string[] = [];
      service.subscribe((startup) => { transitions.push(startup.state); });
      services.phaseObserver.start();
      notifyCommittedCanonicalEvents([{
        eventId: "provider-started", routing: { threadId: thread.id, turnId: "turn-1", executionId: "execution-1" },
        sourceProviderId: "codex", sourceIdentities: [], acceptedSequence: 1, durableRevision: 1,
        serverTimestamps: { acceptedAt: "2026-12-13T00:00:00.000Z", persistedAt: "2026-12-13T00:00:00.000Z" },
        payload: { type: "turn.provider-started", at: "2026-12-13T00:00:00.000Z" },
      }]);
      await services.phaseObserver.stop();
      expect(service.get(startupId)).toMatchObject({ state: "completed", phase: "agent", threadId: thread.id });
      expect(transitions).toEqual(["completed"]);
    } finally {
      await services.phaseObserver.stop();
      await service.stopListeners();
    }
  });
});
