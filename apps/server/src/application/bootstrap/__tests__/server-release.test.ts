import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { runBoundary } from "@mcode/shared/effect";
import { createShutdownCoordinator } from "../../../runtime/lifecycle/shutdown-coordinator.js";
import { releaseServer, type ServerReleaseSteps } from "../server-release.js";

function fixture() {
  const events: string[] = [];
  let phase = "not started";
  let attemptsUntil = -1;
  const record = (name: string) => () => { events.push(name); };
  const steps: ServerReleaseSteps = {
    beginShutdown: record("begin shutdown"),
    drainAdmittedTransport: record("drain admitted transport"),
    detachMessageTransport: record("detach message transport"),
    closeIpcPushServer: record("close IPC push"),
    closeExternalThreadControl: record("close external thread control"),
    closeMcodeMcpServer: record("close MCP and session authority"),
    stopAgentSessions: record("stop agents"),
    drainProviderCatalogs: record("drain catalogs"),
    shutdownProviders: record("stop providers and ingress"),
    saveStoppedBackgroundCommands: record("save stopped commands and close browser"),
    shutdownProjectCommands: record("stop Project commands"),
    shutdownTerminal: record("stop terminal"),
    stopWatchers: record("stop watchers and memory pressure"),
    shutdownCleanupWorker: record("stop cleanup and completion"),
    shutdownCiWatcher: record("stop CI and PR links"),
    drainSnapshotPinsAndTurnStatus: record("drain snapshot pins and turn status"),
    disposeRuntime: record("dispose runtime"),
    writeAcceptedTurnOutput: async (_capture, deadline) => {
      attemptsUntil = deadline;
      events.push("save accepted output");
    },
    stopPostTurnObservers: record("stop post-turn observers"),
    closePersistenceScope: record("close persistence scope"),
    closeDatabaseWriter: record("close writer"),
    stopTransportPush: record("stop transport push"),
    closeTransports: record("close transports and telemetry"),
    closeDatabase: record("close read database"),
  };
  return {
    steps, events,
    attemptsUntil: () => attemptsUntil,
    options: {
      setPhase: (next: string) => { phase = next; },
      getPhase: () => phase,
      onServicesOverrun: record("service overrun"),
    },
  };
}

describe("server release program", () => {
  it("runs every release in the existing order before closing the read database", async () => {
    const { steps, events, options } = fixture();
    await runBoundary(releaseServer(steps, options).pipe(Effect.orDie));
    expect(events).toEqual([
      "begin shutdown", "drain admitted transport", "detach message transport", "close IPC push",
      "close external thread control", "close MCP and session authority", "stop agents", "drain catalogs",
      "stop providers and ingress", "save stopped commands and close browser", "stop Project commands",
      "stop terminal", "stop watchers and memory pressure", "stop cleanup and completion", "stop CI and PR links",
      "drain snapshot pins and turn status", "dispose runtime", "save accepted output", "stop post-turn observers",
      "close persistence scope", "close writer", "stop transport push", "close transports and telemetry", "close read database",
    ]);
  });

  it("starts protected saving at 30 seconds when runtime finalization never finishes", async () => {
    const test = fixture();
    await runBoundary(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(releaseServer({
        ...test.steps,
        disposeRuntime: () => {
          test.events.push("hung runtime finalizer");
          return new Promise<void>(() => {});
        },
      }, test.options));
      yield* TestClock.adjust(29_999);
      expect(test.events.at(-1)).toBe("hung runtime finalizer");
      expect(test.attemptsUntil()).toBe(-1);
      yield* TestClock.adjust(1);
      yield* Fiber.join(fiber);
      expect(test.events.slice(-8)).toEqual([
        "service overrun", "save accepted output", "stop post-turn observers", "close persistence scope",
        "close writer", "stop transport push", "close transports and telemetry", "close read database",
      ]);
      expect(test.attemptsUntil()).toBe(34_000);
    }).pipe(Effect.provide(TestClock.layer()), Effect.orDie));
  });

  it("reports the first cleanup failure only after protected saving and closing", async () => {
    const { steps, events, options } = fixture();
    const firstFailure = new Error("agent stop failed");
    const failure = await runBoundary(releaseServer({
      ...steps,
      stopAgentSessions: (capture) => capture(() => { throw firstFailure; }),
      closePersistenceScope: (capture) => capture(() => {
        events.push("close persistence scope");
        throw new Error("scope close failed");
      }),
    }, options).pipe(Effect.flip, Effect.orDie));
    expect(failure).toMatchObject({ _tag: "ServerShutdownFailed", phase: "stop agent sessions" });
    expect(failure.cause).toBe(firstFailure);
    expect(events.slice(-7)).toEqual([
      "save accepted output", "stop post-turn observers", "close persistence scope", "close writer",
      "stop transport push", "close transports and telemetry", "close read database",
    ]);
  });

  it("joins a second trigger to the in-flight release without running releases twice", async () => {
    const { steps, events, options } = fixture();
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const coordinator = createShutdownCoordinator({
      shutdown: () => runBoundary(releaseServer({
        ...steps,
        beginShutdown: async () => {
          events.push("begin shutdown");
          entered.resolve();
          await gate.promise;
        },
      }, options).pipe(Effect.orDie)),
    });
    try {
      const first = coordinator.requestShutdown({ trigger: "http", client: "desktop" });
      await entered.promise;
      const second = coordinator.requestShutdown({ trigger: "signal", signal: "SIGTERM" });
      expect(second).toBe(first);
      expect(events).toEqual(["begin shutdown"]);
      gate.resolve();
      await second;
      expect(events.filter((event) => event === "begin shutdown")).toEqual(["begin shutdown"]);
      expect(events.filter((event) => event === "save accepted output")).toEqual(["save accepted output"]);
      expect(events.at(-1)).toBe("close read database");
    } finally { gate.resolve(); }
  });
});
