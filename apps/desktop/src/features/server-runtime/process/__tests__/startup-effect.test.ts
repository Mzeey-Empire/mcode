import { describe, expect, it } from "vitest";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { runWithLayer } from "../../../../../../../packages/shared/src/effect/testing.js";
import { acquireStartupLockScoped, type StartupLockDependencies, type StartupLockOwner } from "../startup.js";

function startupDependencies(owner: StartupLockOwner): StartupLockDependencies & { owners: Set<string> } {
  const owners = new Set<string>();
  return {
    owners,
    createLock: () => {
      owners.add(owner.token);
      return owner;
    },
    releaseLock: (held) => { owners.delete(held.token); },
    removeOwnerlessLock: () => { owners.clear(); },
    readLockOwner: () => owner,
    isOwnerAlive: () => true,
    findExistingServer: async () => null,
    wait: async () => {},
    now: () => 0,
  };
}

describe("scoped startup lock", () => {
  it("releases an acquired token when startup is interrupted", async () => {
    const dependencies = startupDependencies({ pid: 123, token: "this-start" });
    const during: string[][] = [];
    await runWithLayer(Effect.gen(function* () {
      const acquired = yield* Deferred.make<void>();
      const start = yield* Effect.forkChild(Effect.scoped(Effect.gen(function* () {
        yield* acquireStartupLockScoped(dependencies);
        during.push([...dependencies.owners]);
        yield* Deferred.succeed(acquired, undefined);
        yield* Effect.never;
      })));
      yield* Deferred.await(acquired);
      yield* Fiber.interrupt(start);
    }), Layer.empty);
    expect(during).toEqual([["this-start"]]);
    expect([...dependencies.owners]).toEqual([]);
  });

  it("leaves a replacement owner's token intact on scope release", async () => {
    const dependencies = startupDependencies({ pid: 123, token: "this-start" });
    await runWithLayer(Effect.gen(function* () {
      yield* acquireStartupLockScoped(dependencies);
      dependencies.owners.delete("this-start");
      dependencies.owners.add("replacement");
    }), Layer.empty);
    expect([...dependencies.owners]).toEqual(["replacement"]);
  });
});
