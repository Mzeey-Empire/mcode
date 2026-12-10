import "reflect-metadata";
import { openWorkerServiceFixture } from "./worker-turn-fixture.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Exit, Layer, Scope, Result } from "effect";
import { TestClock } from "effect/testing";
import { container } from "tsyringe";
import { ProviderOperationFailed } from "@mcode/providers";
import { runBoundary } from "@mcode/shared/effect";
import { AgentResources } from "../../composition/agent-resources.js";
import { TurnRuntimeController } from "../turn-runtime-controller.js";
import { TurnSteerRuntimePort } from "../../steering/turn-steer-runtime-port.js";
import { TurnSteerService } from "../../steering/turn-steer-service.js";

vi.mock("../../../../application/transport/push.js", () => ({ broadcast: vi.fn(), subscribedThreadIds: () => new Set<string>() }));

let fixture: Awaited<ReturnType<typeof openWorkerServiceFixture>> | undefined;

afterEach(async () => {
  await fixture?.close({ graceful: false });
  fixture = undefined;
  vi.restoreAllMocks();
});

function send(current: NonNullable<typeof fixture>) {
  return current.service.sendMessage({ threadId: current.thread.id, content: "native dispatch",
    provider: "codex", model: "gpt-5", permissionMode: "default" });
}

function withResources(test: (current: NonNullable<typeof fixture>) => Effect.Effect<void>) {
  return runBoundary(Effect.scoped(Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    const context = yield* Layer.buildWithScope(AgentResources.layer(null), scope);
    const resources = yield* Effect.provide(AgentResources, context);
    const current = fixture = yield* Effect.promise(() => openWorkerServiceFixture("codex", undefined, undefined, resources));
    yield* test(current);
  })).pipe(Effect.provide(TestClock.layer())));
}

describe("native orchestration commands", () => {
  it("returns the original server steer error and its cause to the runtime caller", async () => {
    const current = fixture = await openWorkerServiceFixture();
    const transportFailure = new Error("steer transport closed");
    const serverError = new Error("provider steer failed", { cause: transportFailure });
    vi.spyOn(current.nativeProvider, "steerTurn").mockReturnValue(Effect.fail(new ProviderOperationFailed({
      provider: "codex", operation: "steerTurn", cause: serverError,
    })));
    await send(current);
    const turn = container.resolve(TurnSteerRuntimePort).runningTurn(current.thread.id);
    if (!turn?.steer) throw new Error("Fixture turn cannot steer");
    const result = await runBoundary(Effect.result(turn.steer({ steerId: "failed-steer", message: "continue" })));
    if (Result.isSuccess(result)) throw new Error("Native steer unexpectedly succeeded");
    expect(result.failure).toBe(serverError);
    expect(result.failure).toHaveProperty("cause", transportFailure);
    expect(current.provider.steerTurn).not.toHaveBeenCalled();
  });

  it("refuses a steer while native stop is in progress", async () => {
    const current = fixture = await openWorkerServiceFixture();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const nativeSteer = vi.spyOn(current.nativeProvider, "steerTurn");
    vi.spyOn(current.nativeProvider, "stopSession").mockReturnValue(Effect.gen(function* () {
      entered.resolve();
      yield* Effect.promise(() => release.promise);
    }));
    await send(current);
    const turn = container.resolve(TurnSteerRuntimePort).runningTurn(current.thread.id);
    if (!turn) throw new Error("Fixture has no running turn");
    const stopping = current.requestStop();
    try {
      await entered.promise;
      await expect(container.resolve(TurnSteerService).steer({ threadId: current.thread.id,
        turnExecutionId: turn.turnExecutionId, messageId: "9d6da1d2-4f58-4523-b053-bb1782592317", content: "continue" },
      { sentBy: "user" })).rejects.toMatchObject({ code: "turn_not_running" });
      expect(nativeSteer).not.toHaveBeenCalled();
      expect(current.provider.steerTurn).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await stopping;
    }
  });

  it("preserves a native steer acknowledgement during disposal and saves it before writer closure", async () => {
    const order: string[] = [];
    await runBoundary(Effect.scoped(Effect.gen(function* () {
      const scope = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
      yield* Scope.addFinalizer(scope, Effect.sync(() => { order.push("released"); }));
      const context = yield* Layer.buildWithScope(AgentResources.layer(null), scope);
      const resources = yield* Effect.provide(AgentResources, context);
      yield* Effect.promise(async () => {
        const current = fixture = await openWorkerServiceFixture("codex", undefined, undefined, resources);
        const entered = Promise.withResolvers<void>();
        const acknowledge = Promise.withResolvers<void>();
        const disposingEntered = Promise.withResolvers<void>();
        const saved = Promise.withResolvers<void>();
        vi.spyOn(current.nativeProvider, "steerTurn").mockReturnValue(Effect.gen(function* () {
          order.push("steer");
          entered.resolve();
          yield* Effect.promise(() => acknowledge.promise);
          order.push("acknowledged");
          return { outcome: "accepted" as const };
        }));
        const runtime = container.resolve(TurnSteerRuntimePort);
        const recordDelivered = runtime.recordDelivered.bind(runtime);
        vi.spyOn(runtime, "recordDelivered").mockImplementation(async (message) => {
          await recordDelivered(message);
          saved.resolve();
        });
        await send(current);
        const turn = runtime.runningTurn(current.thread.id);
        if (!turn) throw new Error("Fixture has no running turn");
        const delivery = container.resolve(TurnSteerService).steer({ threadId: current.thread.id,
          turnExecutionId: turn.turnExecutionId, messageId: "8b6a3508-411d-44b5-bdf0-7bbdff858d69", content: "steered during disposal" },
        { sentBy: "user" }).then(() => "delivered", () => "interrupted");
        await entered.promise;
        await runBoundary(Scope.addFinalizer(scope, Effect.sync(() => {
          order.push("disposing");
          disposingEntered.resolve();
        })));
        const disposing = runBoundary(Scope.close(scope, Exit.void));
        try {
          await disposingEntered.promise;
          expect(order).toEqual(["steer", "disposing"]);
        } finally {
          acknowledge.resolve();
        }
        await disposing;
        await delivery;
        await saved.promise;
        expect(order).toEqual(["steer", "disposing", "acknowledged", "released"]);
        expect(current.messages.listByThread(current.thread.id, 100).messages
          .filter((message) => message.content === "steered during disposal")
          .map((message) => message.role)).toEqual(["user"]);
        expect(current.provider.steerTurn).not.toHaveBeenCalled();
      });
    })));
  });

  it("releases a turn at 15000 milliseconds even when native stop cannot be interrupted", async () => {
    const stopEntered = Promise.withResolvers<void>();
    const stopAllowed = Promise.withResolvers<void>();
    try {
      await withResources((current) => Effect.gen(function* () {
        vi.spyOn(current.nativeProvider, "stopSession").mockReturnValue(Effect.gen(function* () {
          stopEntered.resolve();
          yield* Effect.promise(() => stopAllowed.promise);
        }).pipe(Effect.uninterruptible));
        yield* Effect.promise(() => send(current));
        let stopped = false;
        const stopping = current.service.stopAll().then(() => { stopped = true; });
        yield* Effect.promise(() => stopEntered.promise);
        yield* TestClock.adjust(14_999);
        expect(stopped).toBe(false);
        expect(current.service.runtimeAccess().activeTurnThreadIds()).toEqual([current.thread.id]);
        yield* TestClock.adjust(1);
        yield* Effect.promise(() => stopping);
        expect(stopped).toBe(true);
        expect(current.service.runtimeAccess().activeTurnThreadIds()).toEqual([]);
        expect(current.provider.stopSession).not.toHaveBeenCalled();
      }));
    } finally {
      stopAllowed.resolve();
    }
  });

  it("releases a turn when the native stop is interrupted", async () => {
    const current = fixture = await openWorkerServiceFixture();
    vi.spyOn(current.nativeProvider, "stopSession").mockReturnValue(Effect.interrupt);
    await send(current);
    await current.service.stopAll();
    expect(current.service.runtimeAccess().activeTurnThreadIds()).toEqual([]);
    expect(current.provider.stopSession).not.toHaveBeenCalled();
  });

  it("retires native canonical delivery only after the last delayed fence completes", async () => {
    const current = fixture = await openWorkerServiceFixture();
    const order: string[] = [];
    const fenceEntered = Promise.withResolvers<void>();
    const fenceAllowed = Promise.withResolvers<void>();
    vi.spyOn(current.nativeProvider, "sendTurn").mockReturnValue(Effect.sync(() => { order.push("dispatch"); }));
    vi.spyOn(current.nativeProvider, "fenceCanonicalTurnEvents").mockImplementation(() => Effect.gen(function* () {
      order.push("fence");
      fenceEntered.resolve();
      yield* Effect.promise(() => fenceAllowed.promise);
      order.push("fenced");
    }));
    vi.spyOn(current.nativeProvider, "retireCanonicalTurnEvents").mockReturnValue(Effect.sync(() => { order.push("retire"); }));
    await send(current);
    const stopping = current.requestStop();
    try {
      await fenceEntered.promise;
      expect(order).toEqual(["dispatch", "fence"]);
    } finally {
      fenceAllowed.resolve();
    }
    expect((await stopping).status).toBe("cancelled");
    await container.resolve(TurnRuntimeController).workerTurnForTest(current.thread.id)?.terminalRelease;
    expect(order).toEqual(["dispatch", "fence", "fenced", "fence", "fenced", "retire"]);
  });

  it("executes native dispatch before awaiting a delayed canonical fence", async () => {
    const current = fixture = await openWorkerServiceFixture();
    const order: string[] = [];
    const fenceEntered = Promise.withResolvers<void>();
    const fenceAllowed = Promise.withResolvers<void>();
    vi.spyOn(current.nativeProvider, "sendTurn").mockImplementation(() => Effect.sync(() => { order.push("dispatch"); }));
    vi.spyOn(current.provider, "fenceCanonicalTurnEvents").mockImplementation(async () => {
      order.push("fence");
      fenceEntered.resolve();
      await fenceAllowed.promise;
    });
    await send(current);
    let stopped = false;
    const stopping = current.requestStop().then((result) => { stopped = true; return result; });
    try {
      await fenceEntered.promise;
      expect(order).toEqual(["dispatch", "fence"]);
      expect(stopped).toBe(false);
      expect(current.provider.sendTurn).not.toHaveBeenCalled();
    } finally {
      fenceAllowed.resolve();
    }
    expect((await stopping).status).toBe("cancelled");
  });

  it("returns the original server dispatch error and its cause when recovery records the ending", async () => {
    const current = fixture = await openWorkerServiceFixture();
    const transportFailure = new Error("transport closed");
    const serverError = new Error("provider dispatch failed", { cause: transportFailure });
    vi.spyOn(current.nativeProvider, "sendTurn").mockReturnValue(Effect.fail(new ProviderOperationFailed({
      provider: "codex", operation: "sendTurn", cause: serverError,
    })));
    vi.spyOn(current.provider, "fenceCanonicalTurnEvents").mockRejectedValueOnce(new Error("fence unavailable"));
    const failure = await send(current).then(() => undefined, (error: unknown) => error);
    expect(failure).toBe(serverError);
    expect(failure).toHaveProperty("cause", transportFailure);
  });

  it("finishes an admitted native acknowledgement before its agent scope releases", async () => {
    const order: string[] = [];
    await runBoundary(Effect.scoped(Effect.gen(function* () {
      const scope = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
      yield* Scope.addFinalizer(scope, Effect.sync(() => { order.push("released"); }));
      const context = yield* Layer.buildWithScope(AgentResources.layer(null), scope);
      const resources = yield* Effect.provide(AgentResources, context);
      yield* Effect.promise(async () => {
        const current = fixture = await openWorkerServiceFixture("codex", undefined, undefined, resources);
        const entered = Promise.withResolvers<void>();
        const acknowledge = Promise.withResolvers<void>();
        const disposalEntered = Promise.withResolvers<void>();
        vi.spyOn(current.nativeProvider, "sendTurn").mockReturnValue(Effect.gen(function* () {
          order.push("dispatch");
          entered.resolve();
          yield* Effect.promise(() => acknowledge.promise);
          order.push("acknowledged");
        }).pipe(Effect.uninterruptible));
        const sending = send(current).then(() => undefined, () => undefined);
        await entered.promise;
        await runBoundary(Scope.addFinalizer(scope, Effect.sync(() => {
          order.push("disposing");
          disposalEntered.resolve();
        })));
        const disposing = runBoundary(Scope.close(scope, Exit.void));
        try {
          await disposalEntered.promise;
          expect(order).toEqual(["dispatch", "disposing"]);
        } finally {
          acknowledge.resolve();
        }
        await disposing;
        await sending;
        expect(order).toEqual(["dispatch", "disposing", "acknowledged", "released"]);
        expect(current.provider.sendTurn).not.toHaveBeenCalled();
      });
    })));
  });
});
