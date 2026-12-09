import "reflect-metadata";
import { Effect, Fiber, Layer } from "effect";
import { runWithLayer } from "../../../../../../../packages/shared/src/effect/testing.js";
import { describe, expect, it, vi } from "vitest";
import { ThreadDeletionTeardownService } from "../thread-deletion-teardown-service.js";

function createDeletion() {
  const barriers = new Set<string>();
  const fences = new Set<string>();
  const released: string[] = [];
  const stopping = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  let pause = true;
  const runtimeTeardown = vi.fn(async () => {});
  const service = new ThreadDeletionTeardownService(
    { findById: () => null },
    {
      beginThreadDeletion: () => {
        if (barriers.has("deletion")) throw new Error("deletion still blocked");
        barriers.add("deletion");
        return () => { barriers.delete("deletion"); released.push("deletion"); };
      },
      cancelSetupForThread: async () => {},
    },
    {
      beginThreadTeardown: async () => {
        if (barriers.has("action")) throw new Error("action still blocked");
        barriers.add("action");
        return () => { barriers.delete("action"); released.push("action"); };
      },
      stopForThread: async () => {
        if (pause) {
          pause = false;
          stopping.resolve();
          await stopped.promise;
        }
      },
    },
    { cancelForRepoPath: async () => {} },
    { teardownThread: async () => {} },
    { teardownThread: runtimeTeardown },
    { unwatchThreadWorktree: () => {} },
  );
  service.bindAcceptedProgress({
    discardThreads: async (ids) => {
      for (const id of ids) {
        if (fences.has(id)) throw new Error("save still fenced");
        fences.add(id);
      }
    },
    finishThreadDeletion: (id, deleted) => {
      fences.delete(id);
      released.push(`save:${deleted}`);
    },
  });
  return { service, barriers, fences, released, stopping, stopped, runtimeTeardown };
}

describe("thread deletion scope", () => {
  it("releases both barriers and the save fence on interruption, permitting another deletion", async () => {
    const { service, barriers, fences, released, stopping, stopped, runtimeTeardown } = createDeletion();
    const notified: string[][] = [];
    const unsubscribe = service.onPersistentDataDeleted((ids) => notified.push([...ids]));
    try {
      await runWithLayer(Effect.scoped(Effect.gen(function* () {
        const fiber = yield* Effect.forkScoped(service.deletePersistentDataEffect(
          ["thread"], service.teardownThreadEffect("thread"),
        ));
        yield* Effect.promise(() => stopping.promise);
        expect([...barriers]).toEqual(["deletion", "action"]);
        expect([...fences]).toEqual(["thread"]);
        yield* Fiber.interrupt(fiber);
      })), Layer.empty);

      expect([...barriers]).toEqual([]);
      expect([...fences]).toEqual([]);
      expect(released).toEqual(["action", "deletion", "save:false"]);
      expect(notified).toEqual([[]]);
      stopped.resolve();
      await stopped.promise;
      expect(runtimeTeardown).not.toHaveBeenCalled();

      await service.deletePersistentData(["thread"], () => service.teardownThread("thread"));
      expect(runtimeTeardown).toHaveBeenCalledExactlyOnceWith("thread");
      expect(released).toEqual(["action", "deletion", "save:false", "action", "deletion", "save:true"]);
      expect(notified).toEqual([[], []]);
    } finally {
      stopped.resolve();
      unsubscribe();
    }
  });

  it("releases a save fence even when acquiring the accepted-save boundary fails", async () => {
    const { service } = createDeletion();
    const failure = new Error("accepted save failed");
    const finish = vi.fn();
    const remove = vi.fn(async () => {});
    service.bindAcceptedProgress({
      discardThreads: async () => { throw failure; },
      finishThreadDeletion: finish,
    });

    await expect(service.deletePersistentData(["thread", "child"], remove)).rejects.toBe(failure);
    expect(remove).not.toHaveBeenCalled();
    expect(finish.mock.calls).toEqual([["thread", false], ["child", false]]);
  });
});
