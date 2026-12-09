import "reflect-metadata";
import { Effect, Layer, Scope } from "effect";
import { describe, expect, it } from "vitest";
import type { CanonicalAgentEventEnvelope } from "@mcode/contracts/compat/agent-model";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { runWithLayer } from "../../../../../../packages/shared/src/effect/testing.js";
import { createOwnedTestDatabase } from "../../projects/testing/owned-test-database.js";
import { ThreadStartupRepo } from "../persistence/thread-startup-repo.js";
import { StartupAgentPhaseObserver } from "../startup-agent-phase-observer.js";
import { ThreadStartupService } from "../thread-startup-service.js";

describe("late startup observer scope", () => {
  it("keeps committed turn and startup listeners alive through services close, then drains and releases them", async () => {
    const owned = createOwnedTestDatabase();
    const startupId = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();
    owned.db.prepare("INSERT INTO workspaces (id, name, path, provider_config) VALUES (?, ?, ?, ?)")
      .run(workspaceId, "Fixture", "/fixture", "{}");
    const delivered: string[] = [];
    const listeners = new Set<(events: readonly CanonicalAgentEventEnvelope[]) => void>();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let servicesClosed = false;
    const f = await runWithLayer(Effect.gen(function* () {
      const servicesScope = yield* Effect.scope;
      const runner: BoundaryRunner<never> = {
        run: (effect) => servicesClosed
          ? Promise.reject(new Error("Services scope is closed"))
          : runBoundary(effect.pipe(Scope.provide(servicesScope))),
        start: (effect) => {
          if (servicesClosed) throw new Error("Services scope is closed");
          return startBoundary(effect.pipe(Scope.provide(servicesScope)));
        },
      };
      yield* Effect.acquireRelease(Effect.void, () => Effect.sync(() => { servicesClosed = true; }));
      const service = new ThreadStartupService(new ThreadStartupRepo(owned.db, owned.writer), owned.writer, undefined, runner);
      const thread = yield* Effect.promise(async () => {
        await service.start({ startupId, workspaceId, kind: "direct" });
        await service.advance(startupId, "thread");
        const created = await service.createAndBindThread(startupId, {
          args: [workspaceId, "Fixture", "direct", "main", false, "codex", undefined, undefined, undefined],
        });
        await service.advance(startupId, "agent");
        return created;
      });
      service.subscribe((startup) => delivered.push(startup.state));
      const observer = new StartupAgentPhaseObserver({
        findByThreadId: (id) => service.findByThreadId(id),
        get: (id) => service.get(id),
        complete: async (id) => {
          entered.resolve();
          await release.promise;
          return service.complete(id);
        },
        fail: (...args) => service.fail(...args),
        markCancelled: (...args) => service.markCancelled(...args),
      }, (listener) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      }, runner);
      observer.start();
      observer.start();
      return { service, observer, thread };
    }), Layer.empty);
    const event: CanonicalAgentEventEnvelope = {
      eventId: "first-frame", routing: { threadId: f.thread.id, turnId: "turn", executionId: "execution" },
      sourceProviderId: "codex", sourceIdentities: [], acceptedSequence: 1, durableRevision: 1,
      serverTimestamps: { acceptedAt: "2026-12-09T12:00:00.000Z", persistedAt: "2026-12-09T12:00:00.000Z" },
      payload: { type: "turn.provider-started", at: "2026-12-09T12:00:00.000Z" },
    };
    try {
      expect(servicesClosed).toBe(true);
      expect(listeners.size).toBe(1);
      for (const listener of listeners) listener([event]);
      await entered.promise;
      let stopped = false;
      const stopping = f.observer.stop().then(() => { stopped = true; });
      expect(listeners.size).toBe(0);
      await Promise.resolve();
      expect(stopped).toBe(false);
      release.resolve();
      await stopping;
      expect(f.service.get(startupId)?.state).toBe("completed");
      expect(delivered).toEqual(["completed"]);
      await f.service.stopListeners();
      f.service.publish(await f.service.complete(startupId));
      expect(delivered).toEqual(["completed"]);
      for (const listener of listeners) listener([event]);
      expect(listeners.size).toBe(0);
    } finally {
      release.resolve();
      await f.observer.stop();
      await f.service.stopListeners();
      await owned.close();
    }
  });
});
