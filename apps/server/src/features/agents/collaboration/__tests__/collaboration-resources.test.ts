import "reflect-metadata";
import { nativeProviderFixture } from "../../orchestration/__tests__/native-provider-fixture.js";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, expect, it, vi } from "vitest";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import type { ScriptedProvider } from "../../orchestration/__tests__/scripted-provider.js";
import type { CanonicalAgentEventEnvelope } from "@mcode/contracts/compat/agent-model";
import { openAgentStorageTestDatabase, agentStorageTestWriter, closeAgentStorageTestDatabases, registerAgentStorageTestProducer } from "../../__tests__/agent-storage-fixture.js";
import { AgentFeatureResources } from "../../composition/agent-feature-effects.js";
import { PersistenceScope } from "../../../../runtime/persistence/persistence-scope.js";
import { NarrativeStore } from "../../conversation/narrative/narrative-store.js";
import { MessageRepo } from "../../conversation/persistence/message-repo.js";
import { ToolCallRecordRepo } from "../../tools/persistence/tool-call-record-repo.js";
import { ThoughtSegmentRepo } from "../../conversation/narrative/persistence/thought-segment-repo.js";
import { HookExecutionRepo } from "../../events/persistence/hook-execution-repo.js";
import { CanonicalAgentBoundary } from "../../canonical/canonical-agent-boundary.js";
import { CanonicalAgentWriterClient } from "../../canonical/canonical-agent-writer-client.js";
import { ProviderResources } from "../../../providers/composition/provider-resources.js";
import type { ModelCacheService } from "../../../providers/models/model-cache-service.js";
import type { SettingsService } from "../../../settings/settings-service.js";
import { SubagentRosterService } from "../subagent-roster-service.js";
import { DelegationDiscoveryError, DelegationTargetResolver } from "../delegation-target-resolver.js";
import type { SubagentLifecycleDurability } from "../subagent-lifecycle-durability.js";
import * as push from "../../../../application/transport/push.js";

const runner = { run: runBoundary, start: startBoundary };
const now = "2026-10-10T10:00:00.000Z";
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await closeAgentStorageTestDatabases(); });

async function fixture() {
  const db = openAgentStorageTestDatabase();
  const writer = agentStorageTestWriter(db);
  db.query("INSERT INTO workspaces (id, name, path, created_at, updated_at) VALUES ('workspace', 'Fixture', '.', ?, ?)").run(now, now);
  for (const id of ["parent", "child"]) {
    db.query("INSERT INTO threads (id, workspace_id, title, branch, provider, created_at, updated_at) VALUES (?, 'workspace', 'Fixture', 'main', 'codex', ?, ?)").run(id, now, now);
  }
  const persistence = new PersistenceScope();
  const scope = Scope.makeUnsafe();
  const context = await runBoundary(Layer.build(AgentFeatureResources.layer()).pipe(Scope.provide(scope)));
  const resources = Context.get(context, AgentFeatureResources);
  const canonical = new CanonicalAgentBoundary(db, writer, new CanonicalAgentWriterClient(writer, persistence), () => {});
  const narrative = new NarrativeStore(new MessageRepo(db, writer), new ToolCallRecordRepo(db, writer),
    new ThoughtSegmentRepo(db, writer), new HookExecutionRepo(db, writer), db);
  const durability: SubagentLifecycleDurability = {
    loadSubagentRoster: () => ({ owningParentThreadId: "parent", rosterRevision: 0, active: [], done: [] }),
    loadLiveSubagentChildren: () => [], liveSubagentParentIds: () => [],
    loadSubagentStopTarget: () => ({ childThread: { id: "child", providerId: "codex" }, latestTurn: { status: "Running" }, nativeThreadId: "native-child", nativeTurnId: "native-turn" }),
    loadActiveSubagentStopTargets: () => [], interruptSubagentTurns: async () => {},
    finishSubagentTurn: async (input) => {
      const result = await canonical.finishCanonicalChildTurn(input);
      if (!result) throw new Error("Expected a running child turn");
      return result;
    },
  };
  const provider = { id: "codex", descriptor: { capabilities: [{ name: "child-cancellation", support: "supported" }] }, interruptChildTurn: async () => {} } as unknown as ScriptedProvider;
  const registry = { resolve: () => provider, resolveAll: () => [provider], shutdown: async () => {} };
  const nativeRegistry = nativeProviderFixture(registry);
  const service = new SubagentRosterService(durability, nativeRegistry, narrative, db, undefined, resources, runner, persistence);
  let changed = (_threadId: string, _revision: number, _activityChanged: boolean) => {};
  service.bindAcceptedProgress({ ...durability, finishSubagentTurn: (input) => durability.finishSubagentTurn(input),
    interruptSubagentTurns: () => true, subagentOwningParent: () => null,
    onSubagentRosterChange: (listener) => { changed = listener; } });
  registerAgentStorageTestProducer(db, async () => {
    await service.release();
    await runBoundary(Scope.close(scope, Exit.void));
    await persistence.close();
  });
  return { service, changed: () => changed("parent", 1, true), resources, registry, nativeRegistry, persistence, scope, db, durability };
}

it("cancels a pending roster push and publishes nothing after release", async () => {
  const { service, changed } = await fixture();
  const broadcast = vi.spyOn(push, "broadcast");
  const listener = vi.fn();
  service.onChanged(listener);
  vi.useFakeTimers();
  changed();
  await service.release();
  changed();
  vi.advanceTimersByTime(1_000);
  expect(broadcast.mock.calls).toEqual([]);
  expect(listener.mock.calls).toEqual([]);
  expect(service.loadRoster({ owningParentThreadId: "parent" }).revision).toBe(1);
});

it("pushes once at the leading 250 ms deadline despite another invalidation", async () => {
  const { service, changed } = await fixture();
  const broadcast = vi.spyOn(push, "broadcast");
  const listener = vi.fn();
  service.onChanged(listener);
  vi.useFakeTimers();
  changed();
  vi.advanceTimersByTime(200);
  changed();
  vi.advanceTimersByTime(49);
  expect(listener.mock.calls).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(listener.mock.calls).toEqual([["parent"]]);
  expect(broadcast.mock.calls.map(([channel, payload]) => [channel, payload.revision])).toEqual([["subagents.changed", 2]]);
  vi.advanceTimersByTime(1_000);
  expect(listener.mock.calls).toEqual([["parent"]]);
});

it("unsubscribes every releasable source and fences callbacks retained by sources", async () => {
  const { service, changed, durability } = await fixture();
  const releases: string[] = [];
  let workload = (_id: string) => {};
  let delegated = (_id: string) => {};
  let committed = (_events: readonly CanonicalAgentEventEnvelope[]) => {};
  let accepted = () => {};
  service.bindAcceptedProgress({ ...durability, interruptSubagentTurns: () => true, subagentOwningParent: () => null,
    onSubagentRosterChange: (listener) => {
      accepted = () => listener("parent", 2, true);
      return () => { releases.push("accepted"); };
    } });
  service.observeWorkload({ onSubagentChange: (listener) => { workload = listener; return () => { releases.push("workload"); }; } });
  service.bindDelegatedTasks({ rosterEntries: () => [], liveRosterStatuses: () => [], coordinatorsWithUnfinishedTasks: () => [],
    stopForUser: async () => false, onRosterChanged: (listener) => { delegated = listener; return () => { releases.push("delegated"); }; } });
  service.observeCommittedEvents((listener) => { committed = listener; return () => { releases.push("committed"); }; });
  await service.release();
  const before = service.loadRoster({ owningParentThreadId: "parent" });
  workload("parent"); delegated("parent"); changed(); accepted();
  // A retained callback must return before touching the database, even for a turn event.
  committed([{ threadId: "parent", payload: { type: "turn.completed" } } as CanonicalAgentEventEnvelope]);
  expect(releases.sort()).toEqual(["accepted", "committed", "delegated", "workload"]);
  expect(service.loadRoster({ owningParentThreadId: "parent" })).toEqual(before);
});

it("finishes an acknowledged child stop on persistence when the roster releases", async () => {
  const { service, durability, db, scope } = await fixture();
  db.query(`INSERT INTO canonical_agent_threads (id, workspace_id, parent_thread_id, root_thread_id, owning_parent_thread_id, provider_id, activity_state, created_at, updated_at)
    VALUES ('child', 'workspace', 'parent', 'parent', 'parent', 'codex', 'Active', ?, ?)`).run(now, now);
  db.query(`INSERT INTO canonical_agent_turns (id, thread_id, execution_id, status, trigger_json, permission_mode, created_at, updated_at)
    VALUES ('turn', 'child', '00000000-0000-4000-8000-000000000001', 'Running', '{"kind":"user"}', 'full', ?, ?)`).run(now, now);
  const admitted = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const finish = durability.finishSubagentTurn;
  durability.finishSubagentTurn = async (input) => { admitted.resolve(); await resume.promise; return finish(input); };
  const pending = service.stop({ owningParentThreadId: "parent", childThreadId: "child" });
  await admitted.promise;
  await runBoundary(Scope.close(scope, Exit.void));
  const released = service.release();
  resume.resolve();
  await expect(pending).resolves.toEqual({ childThreadId: "child", status: "interrupted" });
  await released;
  expect(db.query("SELECT status FROM canonical_agent_turns WHERE id = 'turn'").get()).toEqual({ status: "Interrupted" });
});

it("interrupts a native child stop without waiting for the provider when persistence closes", async () => {
  const { service, nativeRegistry, durability, persistence } = await fixture();
  const entered = Promise.withResolvers<void>();
  const interrupted = Promise.withResolvers<void>();
  const finish = vi.spyOn(durability, "finishSubagentTurn");
  const provider = nativeRegistry.resolve("codex");
  vi.spyOn(nativeRegistry, "resolve").mockReturnValue({ ...provider,
    interruptChildTurn: () => Effect.sync(() => entered.resolve()).pipe(
      Effect.andThen(Effect.never), Effect.ensuring(Effect.sync(() => interrupted.resolve())),
    ),
  });
  const pending = service.stop({ owningParentThreadId: "parent", childThreadId: "child" });
  const outcome = pending.then(() => "resolved", () => "interrupted");
  await entered.promise;
  await persistence.close();
  await interrupted.promise;
  expect(await outcome).toBe("interrupted");
  expect(finish).not.toHaveBeenCalled();
});

it("keeps a discovery failure cause and maps it to the existing public result", async () => {
  const { resources, registry } = await fixture();
  const cause = new Error("Catalog unavailable");
  const models = { listModels: async () => { throw cause; } } as unknown as ModelCacheService;
  const settings = getDefaultSettings();
  settings.model.defaults.provider = "codex";
  const resolver = new DelegationTargetResolver(nativeProviderFixture(registry), models, { get: () => settings } as SettingsService, undefined, resources, runner);
  const failure = await runBoundary(Effect.result(resolver.discoverModelsEffect("codex")));
  expect(failure._tag).toBe("Failure");
  if (failure._tag !== "Failure") throw new Error("Expected discovery failure");
  expect(failure.failure).toBeInstanceOf(DelegationDiscoveryError);
  expect(failure.failure.cause).toBe(cause);
  await expect(resolver.resolve({})).resolves.toEqual({ status: "discovery_failed" });
  await expect(resolver.listTargets()).resolves.toEqual({ providers: [] });
  const missing = new Error("No provider registered for codex");
  models.listModels = async () => { throw missing; };
  await expect(resolver.resolve({})).resolves.toEqual({ status: "invalid_provider" });
});

it("interrupts in-flight discovery when its feature lifetime closes", async () => {
  await runBoundary(Effect.scoped(Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);
    const context = yield* Layer.buildWithScope(AgentFeatureResources.layer(), scope);
    const resources = Context.get(context, AgentFeatureResources);
    const clock = yield* Effect.context<TestClock.TestClock>();
    const finished: string[] = [];
    const models = { listModels: () => runBoundary(Effect.sleep(250).pipe(Effect.andThen(() => { finished.push("discovered"); return []; }), Effect.provide(clock))) } as unknown as ModelCacheService;
    const resolver = new DelegationTargetResolver(ProviderResources.make().nativeRegistry, models, {} as SettingsService, undefined, resources, runner);
    const pending = resources.run(runner, resolver.discoverModelsEffect("codex")).then(() => "resolved", () => "interrupted");
    yield* TestClock.adjust(249);
    expect(finished).toEqual([]);
    yield* Scope.close(scope, Exit.void);
    expect(yield* Effect.promise(() => pending)).toBe("interrupted");
    yield* TestClock.adjust(1);
    expect(finished).toEqual(["discovered"]);
  })).pipe(Effect.provide(TestClock.layer())));
});
