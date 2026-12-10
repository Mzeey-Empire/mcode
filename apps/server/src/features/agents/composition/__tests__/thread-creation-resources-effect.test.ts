import "reflect-metadata";
import { NativeProviderRegistry } from "../../../providers/composition/provider-resources.js";
import { nativeProviderFixture } from "../../orchestration/__tests__/native-provider-fixture.js";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Database } from "bun:sqlite";
import { container } from "tsyringe";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import type { ScriptedProvider } from "../../orchestration/__tests__/scripted-provider.js";
import { setupContainer } from "../../../../application/composition/container.js";
import { MemoryPressureService } from "../../../../runtime/memory/memory-pressure-service.js";
import { PersistenceScope } from "../../../../runtime/persistence/persistence-scope.js";
import { ApplicationDatabaseWriter } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { HandoffStorage } from "../../../handoff/persistence/handoff-storage.js";
import { SnapshotRefPins } from "../../../projects/diffs/snapshots/snapshot-ref-pins.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { ThreadStartupFetchDecisions, ThreadStartupResolveError } from "../../../thread-startup/thread-startup-fetch-decisions.js";
import { ThreadStartupService } from "../../../thread-startup/thread-startup-service.js";
import { GitRepositoryService } from "../../../projects/git/git-repository-service.js";
import { MessageRepo } from "../../conversation/persistence/message-repo.js";
import { WorkerOwnedTurnRuntime } from "../../execution/worker-owned-turn-runtime.js";
import { TurnRuntimeController } from "../../orchestration/turn-runtime-controller.js";
import { AgentEventPublicationRegistry } from "../../orchestration/agent-event-publication-registry.js";
import { AgentResources } from "../agent-resources.js";

let directory: string | undefined;
let database: Database | undefined;

afterEach(async () => {
  if (database) {
    await container.resolve(SnapshotRefPins).drain();
    await container.resolve(WorkerOwnedTurnRuntime).close();
    await container.resolve(MemoryPressureService).dispose();
    await container.resolve(PersistenceScope).close();
    await container.resolve(ApplicationDatabaseWriter).close();
    database.close(true);
    database = undefined;
    container.reset();
  }
  if (directory) NodeFS.rmSync(directory, { recursive: true, force: true });
  directory = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function fixture(resources: typeof AgentResources.Service) {
  container.reset();
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-thread-creation-effect-"));
  directory = root;
  vi.stubEnv("MCODE_DB_PATH", NodePath.join(root, "app.sqlite"));
  await setupContainer(root, {
    authToken: "terminal-test-token", singleInstance: false, instanceToken: null, worktreeIdentity: null,
    hostname: "127.0.0.1", port: 0,
  }, { agentResources: resources, effectRunner: { run: runBoundary, start: startBoundary } });
  database = container.resolve<Database>("Database");
  await container.resolve(WorkerOwnedTurnRuntime).whenReady();
  container.resolve(AgentEventPublicationRegistry).bind(() => {});
  container.registerInstance(HandoffStorage, HandoffStorage.forTesting({ mcodeDirFn: () => root }));
  const sendTurn = vi.fn(async () => {});
  const sent = Promise.withResolvers<void>();
  sendTurn.mockImplementation(async () => { sent.resolve(); });
  const provider: ScriptedProvider = Object.assign(new NodeEvents.EventEmitter(), {
    id: "codex" as const, descriptor: { id: "codex" as const, capabilities: [] },
    supportsCompletion: false, maxInputCharactersPerTurn: 16_000,
    sendTurn, stopSession: async () => {}, shutdown: () => {}, listModels: async () => [],
    setCanonicalTurnDeliveryFailureHandler: () => {},
    fenceCanonicalTurnEvents: async () => {}, retireCanonicalTurnEvents: async () => {},
  });
  container.registerInstance(NativeProviderRegistry.key, nativeProviderFixture({
    resolve: () => provider, resolveAll: () => [provider], shutdown: async () => {},
  }));
  const workspace = await container.resolve(WorkspaceRepo).create("Creation", root);
  const controller = container.resolve(TurnRuntimeController);
  container.resolve(AgentEventPublicationRegistry).start();
  return {
    workspace, sendTurn, sent: sent.promise, threads: container.resolve(ThreadRepo),
    startups: container.resolve(ThreadStartupService), controller,
    command: { workspaceId: workspace.id, startupId: "309634a7-23f4-447e-a32b-71e7de18814d",
      content: "Create once", provider: "codex" as const, model: "gpt-5.5", permissionMode: "full" as const },
  };
}

function withResources(test: (resources: typeof AgentResources.Service, scope: Scope.Closeable) => Effect.Effect<void>) {
  return runBoundary(Effect.scoped(Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    const context = yield* Layer.buildWithScope(AgentResources.layer(null), scope);
    const resources = yield* Effect.provide(AgentResources, context);
    yield* test(resources, scope);
  })).pipe(Effect.provide(TestClock.layer())));
}

describe("thread creation owned by the agent layer", () => {
  it("joins concurrent creations for one startup and starts exactly one first turn", async () => {
    const allowed = Promise.withResolvers<void>();
    await withResources((resources) => Effect.gen(function* () {
      const { command, controller, workspace, threads, sendTurn, sent } = yield* Effect.promise(() => fixture(resources));
      const creating = Promise.withResolvers<void>();
      const writer = container.resolve(ApplicationDatabaseWriter);
      const execute = writer.execute.bind(writer);
      vi.spyOn(writer, "execute").mockImplementationOnce(async (...args) => {
        creating.resolve();
        await allowed.promise;
        return execute(...args);
      });
      const first = controller.createAndSend(command);
      yield* Effect.promise(() => creating.promise);
      const second = controller.createAndSend(command);
      yield* Effect.forkIn(Effect.sleep(1000).pipe(Effect.andThen(Effect.sync(() => allowed.resolve()))), yield* Effect.scope);
      yield* TestClock.adjust(999);
      expect(threads.listByWorkspace(workspace.id)).toEqual([]);
      expect(sendTurn.mock.calls).toEqual([]);
      yield* TestClock.adjust(1);
      const [created, replay] = yield* Effect.promise(() => Promise.all([first, second]));
      yield* Effect.promise(() => sent);
      expect(replay.id).toBe(created.id);
      expect(threads.listByWorkspace(workspace.id).map(thread => thread.id)).toEqual([created.id]);
      expect(sendTurn).toHaveBeenCalledTimes(1);
      expect(container.resolve(MessageRepo).listByThread(created.id, 10).messages.map(message => message.content)).toEqual(["Create once"]);
      yield* Effect.promise(() => controller.stopAll());
    }).pipe(Effect.ensuring(Effect.sync(() => allowed.resolve()))));
  });

  it("releases a creation on close before configuration returns and never starts it later", async () => {
    const allowed = Promise.withResolvers<void>();
    await withResources((resources, scope) => Effect.gen(function* () {
      const { command, controller, startups, threads, sendTurn } = yield* Effect.promise(() => fixture(resources));
      const writing = Promise.withResolvers<void>();
      const returned = Promise.withResolvers<void>();
      const update = threads.updateModel.bind(threads);
      vi.spyOn(threads, "updateModel").mockImplementationOnce(async (...args) => {
        writing.resolve();
        await allowed.promise;
        try { return await update(...args); } finally { returned.resolve(); }
      });
      const pending = controller.createAndSend(command).then(() => "started", () => "interrupted");
      yield* Effect.promise(() => writing.promise);
      const threadId = startups.get(command.startupId)?.threadId;
      if (!threadId) throw new Error("Expected a startup bound before configuration");
      yield* Effect.forkIn(Effect.sleep(1000).pipe(Effect.andThen(Effect.sync(() => allowed.resolve()))), yield* Effect.scope);
      yield* TestClock.adjust(999);
      yield* Scope.close(scope, Exit.void);
      expect(yield* Effect.promise(() => pending)).toBe("interrupted");
      expect(controller.runtimeAccess().activeThreadIds()).toEqual([]);
      expect(controller.runtimeAccess().activeTurnThreadIds()).toEqual([]);
      yield* TestClock.adjust(1);
      yield* Effect.promise(() => returned.promise);
      yield* TestClock.adjust(30_000);
      expect(sendTurn.mock.calls).toEqual([]);
      expect(container.resolve(MessageRepo).getLatestSequenceIncludingInternal(threadId)).toBe(0);
      expect(threads.findById(threadId)?.permission_mode).toBeNull();
      expect(startups.get(command.startupId)?.phase).toBe("thread");
    }).pipe(Effect.ensuring(Effect.sync(() => allowed.resolve()))));
  });

  it("preserves a creation error and its cause, records today's failure and frees the startup for replay", async () => {
    await withResources((resources) => Effect.gen(function* () {
      const { command, controller, startups, threads, sendTurn } = yield* Effect.promise(() => fixture(resources));
      const cause = new Error("Storage unavailable");
      const failure = new Error("Could not create thread", { cause });
      vi.spyOn(threads, "updateModel").mockRejectedValueOnce(failure);
      const failed = yield* Effect.promise(() => controller.createAndSend(command).then(() => undefined, (error: unknown) => error));
      expect(failed).toBe(failure);
      if (!(failed instanceof Error)) throw new Error("Expected the original creation error");
      expect(failed.cause).toBe(cause);
      expect(startups.get(command.startupId)).toMatchObject({ state: "failed", error: { code: "THREAD_CREATE_FAILED" } });
      yield* TestClock.adjust(30_000);
      // A stale in-flight entry would return the first error instead of the persisted replay refusal.
      yield* Effect.promise(() => expect(controller.createAndSend(command)).rejects.toThrow("failed or was cancelled"));
      expect(controller.runtimeAccess().activeTurnThreadIds()).toEqual([]);
      expect(sendTurn.mock.calls).toEqual([]);
    }));
  });

  it("releases a blocked origin-fetch decision through its existing cancellation collaborator", async () => {
    await withResources((resources, scope) => Effect.gen(function* () {
      const { command, controller, startups, threads, workspace, sendTurn } = yield* Effect.promise(() => fixture(resources));
      vi.spyOn(container.resolve(GitRepositoryService), "fetchOriginTrackingBranch").mockRejectedValueOnce(new Error("Offline"));
      const blocked = Promise.withResolvers<void>();
      const block = startups.block.bind(startups);
      vi.spyOn(startups, "block").mockImplementationOnce(async (...args) => {
        await block(...args);
        blocked.resolve();
      });
      const pending = controller.createAndSend({ ...command, startFromOrigin: true }).then(() => "started", () => "interrupted");
      yield* Effect.promise(() => blocked.promise);
      yield* Scope.close(scope, Exit.void);
      expect(yield* Effect.promise(() => pending)).toBe("interrupted");
      yield* TestClock.adjust(30_000);
      expect(() => container.resolve(ThreadStartupFetchDecisions).resolve(startups.get(command.startupId), "retry"))
        .toThrow(ThreadStartupResolveError);
      expect(threads.listByWorkspace(workspace.id)).toEqual([]);
      expect(sendTurn.mock.calls).toEqual([]);
    }));
  });
});
