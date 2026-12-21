import { describe, expect, it } from "vitest";
import { Effect, Fiber } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { createMockPullRequestObservation, createMockThreadPullRequest } from "@mcode/contracts/testing";
import { DatabaseWriteOutcomeUnknown, type ApplicationDatabaseWriter } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { PullRequestLinkFunnel } from "../pull-request-link-funnel.js";

function pendingWriter(result: Promise<unknown>, dispatched: () => void = () => {}): Pick<ApplicationDatabaseWriter, "execute"> {
  return { execute: async (operation) => {
    dispatched();
    return operation.output.parse(await result);
  } };
}

describe("pull-request link Effect ownership", () => {
  it("releases every listener and stops publication after feature disposal", async () => {
    const events: string[] = [];
    const funnel = new PullRequestLinkFunnel(pendingWriter(Promise.resolve([])),
      () => events.push("push"), () => events.push("watch"));
    funnel.onChanged(() => events.push("listener"));
    funnel.onChanged(() => events.push("other listener"));
    funnel.publishCommitted("thread", []);
    expect(events).toEqual(["push", "watch", "listener", "other listener"]);
    await funnel.dispose();
    expect(funnel).toMatchObject({ listeners: new Set() });
    funnel.onChanged(() => events.push("late listener"));
    funnel.publishCommitted("thread", []);
    expect(funnel).toMatchObject({ listeners: new Set() });
    expect(events).toEqual(["push", "watch", "listener", "other listener"]);
  });

  it("publishes exactly once after acknowledgement when a dispatched write is interrupted", async () => {
    const dispatched = Promise.withResolvers<void>();
    const committed = Promise.withResolvers<unknown>();
    const events: string[] = [];
    let interrupt = () => { throw new Error("Write has not started"); };
    const runner: BoundaryRunner<never> = {
      start: startBoundary,
      run: (program) => runBoundary(Effect.scoped(Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(program, { startImmediately: true });
        interrupt = () => { startBoundary(Fiber.interrupt(fiber)); };
        return yield* Fiber.join(fiber);
      }))),
    };
    const link = createMockThreadPullRequest();
    const funnel = new PullRequestLinkFunnel(pendingWriter(committed.promise, dispatched.resolve),
      () => events.push("push"), () => events.push("watch"), runner);
    funnel.onChanged(() => events.push("listener"));
    const result = funnel.link("thread", createMockPullRequestObservation(), "manual");
    const settled = result.then(() => "completed", () => "interrupted");
    await dispatched.promise;
    interrupt();
    expect(events).toEqual([]);
    committed.resolve({ outcome: "linked", links: [link] });
    expect(await settled).toBe("interrupted");
    expect(events).toEqual(["push", "watch", "listener"]);
    await funnel.dispose();
  });

  it("preserves an unknown-outcome error without publishing an unacknowledged link", async () => {
    const committed = Promise.withResolvers<unknown>();
    const events: string[] = [];
    const error = new DatabaseWriteOutcomeUnknown("Writer disappeared after dispatch");
    const funnel = new PullRequestLinkFunnel(pendingWriter(committed.promise),
      () => events.push("push"), () => events.push("watch"));
    funnel.onChanged(() => events.push("listener"));
    const result = funnel.link("thread", createMockPullRequestObservation(), "manual");
    committed.reject(error);
    await expect(result).rejects.toBe(error);
    expect(events).toEqual([]);
    await funnel.dispose();
  });
});
