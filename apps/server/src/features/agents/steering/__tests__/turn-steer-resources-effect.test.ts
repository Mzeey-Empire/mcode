import "reflect-metadata";
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import type { TurnSteerOutcome } from "@mcode/contracts/providers/interfaces";
import { PersistenceScope } from "../../../../runtime/persistence/persistence-scope.js";
import { SessionOccupancyRegistry } from "../../../session-occupancy/session-occupancy-registry.js";
import { agentStorageTestWriter, closeAgentStorageTestDatabases, openAgentStorageTestDatabase } from "../../__tests__/agent-storage-fixture.js";
import { AgentResources } from "../../composition/agent-resources.js";
import type { AcceptedSteerMessage } from "../../canonical/canonical-accepted-progress.js";
import { TurnSteerRepo } from "../persistence/turn-steer-repo.js";
import type { TurnSteerRuntime } from "../turn-steer-runtime-port.js";
import { TurnSteerService } from "../turn-steer-service.js";

const runner = { run: runBoundary, start: startBoundary };
const params = { threadId: "steer-thread", turnExecutionId: "steer-execution",
  messageId: "6f1c2b8e-3d4a-4c5b-9e7f-0a1b2c3d4e5f", content: "Use staging." };
const refusedId = "6f1c2b8e-3d4a-4c5b-9e7f-0a1b2c3d4e50";
const options = { sentBy: "user" } as const;

describe("steering work owned by the agent layer", () => {
  let db: Database;
  let repo: TurnSteerRepo;
  let persistence: PersistenceScope;
  let outcome: () => Promise<TurnSteerOutcome>;
  let saveGate: Promise<void>;
  let saveStarted: ReturnType<typeof Promise.withResolvers<void>>;
  let saveCompleted: ReturnType<typeof Promise.withResolvers<void>>;
  let sent: number;
  let saved: AcceptedSteerMessage[];

  beforeEach(async () => {
    db = openAgentStorageTestDatabase();
    const writer = agentStorageTestWriter(db);
    await writer.whenReady();
    const now = "2026-12-10T12:00:00.000Z";
    db.prepare("INSERT INTO workspaces (id, name, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run("steer-workspace", "Steering", ".", now, now);
    db.prepare("INSERT INTO threads (id, workspace_id, title, branch, provider, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(params.threadId, "steer-workspace", "Steering", "main", "codex", now, now);
    repo = new TurnSteerRepo(db, writer);
    persistence = new PersistenceScope();
    outcome = async () => ({ outcome: "accepted" });
    saveGate = Promise.resolve();
    saveStarted = Promise.withResolvers<void>();
    saveCompleted = Promise.withResolvers<void>();
    sent = 0;
    saved = [];
  });

  afterEach(async () => {
    await persistence.close();
    await closeAgentStorageTestDatabases();
  });

  function withResources(test: (service: TurnSteerService, scope: Scope.Closeable) => Effect.Effect<void>): Promise<void> {
    return runBoundary(Effect.scoped(Effect.gen(function* () {
      const scope = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
      const context = yield* Layer.buildWithScope(AgentResources.layer(null), scope);
      const resources = yield* Effect.provide(AgentResources, context);
      const runtime: TurnSteerRuntime = {
        runningTurn: () => ({ turnExecutionId: params.turnExecutionId, workspaceId: "steer-workspace", providerId: "codex",
          holdsDelegationLease: false, steer: () => Effect.tryPromise({
            try: () => { sent++; return outcome(); }, catch: (cause) => cause,
          }) }),
        recordDelivered: async (message) => {
          saveStarted.resolve();
          await saveGate;
          saved.push(message);
          await repo.markDelivered(message.messageId);
          saveCompleted.resolve();
        },
      };
      const files = { validateMentionPath: () => { throw new Error("No mentions in this fixture"); },
        read: async () => { throw new Error("No mentions in this fixture"); } };
      const service = new TurnSteerService(repo, runtime, files, new SessionOccupancyRegistry(), resources, runner, persistence);
      yield* test(service, scope);
    })).pipe(Effect.provide(TestClock.layer())));
  }

  it("answers at 10000 milliseconds, never 9999, and commits the accepted save after layer closure", async () => {
    const gate = Promise.withResolvers<void>();
    saveGate = gate.promise;
    await withResources((service, scope) => Effect.gen(function* () {
      let answered = false;
      const delivery = service.steer(params, options).then((result) => { answered = true; return result; });
      const duplicate = service.steer(params, options);
      yield* Effect.promise(() => saveStarted.promise);
      yield* TestClock.adjust(9_999);
      expect(answered).toBe(false);
      expect(saved).toEqual([]);
      yield* TestClock.adjust(1);
      expect(yield* Effect.promise(() => delivery)).toEqual({ status: "delivered", messageId: params.messageId });
      expect(yield* Effect.promise(() => duplicate)).toEqual({ status: "delivered", messageId: params.messageId });
      expect(repo.find(params.messageId)?.state).toBe("delivered");
      expect(service.listHeldSteers()).toEqual([]);
      yield* Scope.close(scope, Exit.void);
      gate.resolve();
      yield* Effect.promise(() => saveCompleted.promise);
      expect(saved).toEqual([{ ...params }]);
      expect(sent).toBe(1);
    }).pipe(Effect.ensuring(Effect.sync(() => gate.resolve()))));
  });

  it("interrupts the layer's active wait while its already accepted save still commits", async () => {
    const gate = Promise.withResolvers<void>();
    saveGate = gate.promise;
    await withResources((service, scope) => Effect.gen(function* () {
      const delivery = service.steer(params, options).then(() => "delivered", () => "interrupted");
      yield* Effect.promise(() => saveStarted.promise);
      yield* Scope.close(scope, Exit.void);
      expect(yield* Effect.promise(() => delivery)).toBe("interrupted");
      expect(saved).toEqual([]);
      gate.resolve();
      yield* Effect.promise(() => saveCompleted.promise);
      yield* TestClock.adjust(20_000);
      expect(saved).toEqual([{ ...params }]);
      expect(repo.find(params.messageId)?.state).toBe("delivered");
      expect(sent).toBe(1);
    }).pipe(Effect.ensuring(Effect.sync(() => gate.resolve()))));
  });

  it("keeps adapter uncertainty held while a refusal remains rejected with its detail", async () => {
    await withResources((service) => Effect.gen(function* () {
      outcome = async () => { throw new Error("Connection lost after send"); };
      expect(yield* Effect.promise(() => service.steer(params, options)))
        .toEqual({ status: "delivery_unknown", messageId: params.messageId });
      expect(repo.find(params.messageId)?.state).toBe("delivery_unknown");
      outcome = async () => ({ outcome: "rejected", reason: "provider", detail: "Provider is busy" });
      yield* Effect.promise(() => expect(service.steer({ ...params, messageId: refusedId }, options))
        .rejects.toMatchObject({ code: "steer_rejected", detail: "Provider is busy" }));
      expect(repo.find(refusedId)?.state).toBe("rejected");
      expect(saved).toEqual([]);
      expect(sent).toBe(2);
    }));
  });
});
