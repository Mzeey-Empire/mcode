import { threadControlCompositionFixture, disableReflectionMetadata, lateOwner } from "./thread-control-composition-test-support.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { SettingsService } from "../../settings/settings-service.js";
import { ThreadControlMutationReservationService } from "../authority/thread-control-mutation-reservation-service.js";
import { CleanupJobRepo } from "../cleanup/persistence/cleanup-job-repo.js";
import { CompletionHolds } from "../lifecycle/completion-holds.js";
import { ThreadCompletionService } from "../lifecycle/thread-completion-service.js";
import { ThreadRepo } from "../persistence/thread-repo.js";
import { createThreadPersistenceTestRuntime } from "../testing/thread-persistence-test-runtime.js";
import { createThreadCompletion } from "./thread-completion.js";

afterEach(() => vi.restoreAllMocks());

describe("thread completion construction", () => {
  it("shares the production-owned completion across child-first consumers", async () => {
    const fixture = await threadControlCompositionFixture();
    try {
      const firstConsumer = fixture.root.threadCompletion;
      expect(fixture.construction.completion.mock.results[0]?.value).toBe(firstConsumer);
      expect(fixture.construction.completion.mock.calls[0]?.[0].teardown).toBe(fixture.root.threadTeardown);
      firstConsumer.registerResourceOwner("composition-test", async () => undefined);
      expect(() => fixture.completion.registerResourceOwner("composition-test", async () => undefined)).toThrow();
    } finally {
      await fixture.close();
    }
  });

  it("builds without metadata and observes settings only after start", async () => {
    const persistence = createThreadPersistenceTestRuntime();
    const threads = new ThreadRepo(persistence.reader, persistence.writer);
    const workspace = await new WorkspaceRepo(persistence.reader, persistence.writer).create("Completion", "/tmp/completion");
    const thread = await threads.create(workspace.id, "Complete", "direct", "main");
    const activeThreadIds = vi.fn((): string[] => [thread.id]);
    const teardownThread = vi.fn(async () => undefined);
    const on = vi.fn<SettingsService["on"]>(() => () => undefined);
    const runtimeNotReady = new Error("Agent runtime is not ready");
    const owner = lateOwner<ConstructorParameters<typeof ThreadCompletionService>[1]>(runtimeNotReady);
    disableReflectionMetadata();

    const service = createThreadCompletion({
      threads,
      agents: { runtimeAccess: () => owner.get().runtimeAccess() },
      approvals: { listPendingApprovals: () => [] }, teardown: { teardownThread },
      reservations: new ThreadControlMutationReservationService(), settings: { get: getDefaultSettings, on },
      clock: () => new Date("2026-08-12T08:00:00.000Z"),
      cleanup: new CleanupJobRepo(persistence.reader, persistence.writer), holds: new CompletionHolds(),
      runner: { run: runBoundary, start: startBoundary },
    });
    try {
      expect(on).not.toHaveBeenCalled();
      expect(teardownThread).not.toHaveBeenCalled();
      expect(activeThreadIds).not.toHaveBeenCalled();
      await expect(service.complete(thread.id)).rejects.toBe(runtimeNotReady);
      owner.bind({ runtimeAccess: () => ({ activeThreadIds }) });
      expect(await service.complete(thread.id)).toEqual({ ok: false, refusal: "running" });
      expect(threads.findById(thread.id)?.user_completed_at).toBeNull();
      activeThreadIds.mockReturnValue([]);
      expect(await service.complete(thread.id)).toMatchObject({ ok: true, thread: {
        user_completed_at: "2026-08-12T08:00:00.000Z", scheduled_deletion_at: "2026-08-15T08:00:00.000Z",
      } });
      expect(teardownThread).toHaveBeenCalledExactlyOnceWith(thread.id);
      service.start();
      expect(on).toHaveBeenCalledTimes(1);
    } finally {
      await service.shutdown();
    }
  });
});
