import "reflect-metadata";
import { nativeProviderFixture } from "../../orchestration/__tests__/native-provider-fixture.js";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import type { GoalState } from "@mcode/contracts/models/goal";
import type { ScriptedGoalProvider, ScriptedProviderRegistry } from "../../orchestration/__tests__/scripted-provider.js";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { openAgentStorageTestDatabase, agentStorageTestWriter, closeAgentStorageTestDatabases, registerAgentStorageTestProducer } from "../../__tests__/agent-storage-fixture.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { PersistenceScope } from "../../../../runtime/persistence/persistence-scope.js";
import { AgentFeatureResources } from "../../composition/agent-feature-effects.js";
import { CanonicalAgentBoundary } from "../../canonical/canonical-agent-boundary.js";
import { CanonicalAgentWriterClient } from "../../canonical/canonical-agent-writer-client.js";
import { CanonicalAcceptedProgress } from "../../canonical/canonical-accepted-progress.js";
import { AgentRuntimeCommandPort } from "../../orchestration/agent-turn-command-port.js";
import { GoalCommand } from "../../commands/goal-command.js";
import { GoalOperationError } from "../goal-effects.js";
import { GoalLifecycleService } from "../goal-lifecycle-service.js";

afterEach(async () => {
  await closeAgentStorageTestDatabases();
  vi.restoreAllMocks();
});

async function fixture() {
  const db = openAgentStorageTestDatabase();
  const writer = agentStorageTestWriter(db);
  const threads = new ThreadRepo(db, writer);
  const workspace = await new WorkspaceRepo(db, writer).create("Goal resources", process.cwd());
  const thread = await threads.create(workspace.id, "Goal", "direct", "main", false, "claude");
  const persistence = new PersistenceScope();
  const scope = Scope.makeUnsafe();
  const context = await runBoundary(Layer.build(AgentFeatureResources.layer()).pipe(Scope.provide(scope)));
  const resources = Context.get(context, AgentFeatureResources);
  const runner = { run: runBoundary, start: startBoundary };
  const canonicalWriter = new CanonicalAgentWriterClient(writer, persistence);
  const canonical = new CanonicalAgentBoundary(db, writer, canonicalWriter, () => {});
  const progress = new CanonicalAcceptedProgress(canonical, canonicalWriter, undefined, undefined, undefined, undefined, persistence);
  const published: Record<string, unknown>[] = [];
  const publication = Promise.withResolvers<void>();
  canonical.bindAcceptedSynthesizedPublications((id, events) => {
    const accepted = progress.acceptSynthesizedPublications(id, events);
    published.push(...events);
    publication.resolve();
    return accepted;
  });
  const goal: GoalState = { threadId: thread.id, objective: "Say hello", status: "active", tokenBudget: null,
    tokensUsed: 0, timeUsedSeconds: 0, createdAt: Date.now(), updatedAt: Date.now(), providerId: "claude",
    source: "claude", controls: { canInspect: true, canClear: true } };
  const provider = {
    id: "claude", supportsCompletion: false, maxInputCharactersPerTurn: 16_000,
    sendTurn: vi.fn(), stopSession: vi.fn(), shutdown: vi.fn(), listModels: vi.fn().mockResolvedValue([]), on: vi.fn(),
    setGoal: vi.fn(() => goal), getGoal: vi.fn(() => goal), clearGoal: vi.fn<() => boolean | Promise<boolean>>(() => true),
    hasNativeGoalCommand: () => true, setNativeGoalMirror: () => goal, clearNativeGoalMirror: () => true,
    runNativeGoalCommand: vi.fn<() => Promise<{ kind: "empty" }>>(async () => ({ kind: "empty" })),
  } satisfies ScriptedGoalProvider & { hasNativeGoalCommand(): boolean; setNativeGoalMirror(): GoalState;
    clearNativeGoalMirror(): boolean; runNativeGoalCommand(): Promise<{ kind: "empty" }> };
  const registry: ScriptedProviderRegistry = { resolve: () => provider, resolveAll: () => [provider], shutdown: async () => {} };
  const runtime = new AgentRuntimeCommandPort();
  runtime.bind({ runtimeSnapshots: () => [], createAndSend: async () => { throw new Error("Unexpected turn"); }, sendMessage: async () => {} });
  const service = new GoalLifecycleService(threads, nativeProviderFixture(registry), writer, runtime, canonical, resources, runner, persistence);
  const close = () => runBoundary(Scope.close(scope, Exit.void));
  registerAgentStorageTestProducer(db, async () => {
    await close();
    await progress.close();
    await canonicalWriter.close();
    await persistence.close();
  });
  const complete = (mode: "native" | "direct") => {
    if (mode === "native") service.refreshAfterTurn(thread.id);
    else service.onAssistantMessage("claude", { type: "message", threadId: thread.id, content: "Hello!", tokens: null });
  };
  return { db, writer, threads, thread, goal, provider, canonical, progress, persistence, resources, service, close,
    published, publication: publication.promise, complete };
}

it.each(["native", "direct"] as const)("stops a held %s completion at disposal while an accepted publication still saves", async mode => {
  const f = await fixture();
  const writeEntered = Promise.withResolvers<void>();
  const writeRelease = Promise.withResolvers<void>();
  const sendCanonical = f.writer.sendCanonical.bind(f.writer);
  vi.spyOn(f.writer, "sendCanonical").mockImplementation(async (...args) => {
    writeEntered.resolve();
    await writeRelease.promise;
    return sendCanonical(...args);
  });
  const adapterEntered = Promise.withResolvers<void>();
  const adapterRelease = Promise.withResolvers<void>();
  try {
    f.complete(mode);
    await f.publication;
    await writeEntered.promise;
    expect(f.published.map(event => event.type)).toEqual(["goalUpdated", "goalCleared"]);
    const hold = async () => { adapterEntered.resolve(); await adapterRelease.promise; };
    if (mode === "native") f.provider.runNativeGoalCommand.mockImplementationOnce(async () => { await hold(); return { kind: "empty" }; });
    else f.provider.clearGoal.mockImplementationOnce(async () => { await hold(); return true; });
    // The prior completion has published; yield through its deduplication finalizer.
    await runBoundary(Effect.yieldNow);
    f.complete(mode);
    await adapterEntered.promise;
    await f.close();
    expect(f.persistence.isClosed).toBe(false);
    adapterRelease.resolve();
    await runBoundary(Effect.yieldNow);
    f.complete(mode);
    expect(f.published.map(event => event.type)).toEqual(["goalUpdated", "goalCleared"]);
  } finally {
    adapterRelease.resolve();
    writeRelease.resolve();
  }
  await f.progress.close();
  const rows = f.db.query<{ type: string }, []>("SELECT json_extract(envelope_json, '$.payload.event.type') AS type FROM canonical_agent_events WHERE json_extract(envelope_json, '$.payload.type') = 'publication.recorded' ORDER BY rowid").all();
  expect(rows.map(row => row.type)).toEqual(["goalUpdated", "goalCleared"]);
});

it("deduplicates concurrent native refreshes for one thread", async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.provider.runNativeGoalCommand.mockImplementationOnce(async () => { entered.resolve(); await release.promise; return { kind: "empty" }; });
  try {
    f.service.refreshAfterTurn(f.thread.id);
    await entered.promise;
    f.service.refreshAfterTurn(f.thread.id);
    f.service.refreshAfterTurn(f.thread.id);
    expect(f.provider.runNativeGoalCommand).toHaveBeenCalledTimes(1);
  } finally { release.resolve(); }
  await f.publication;
  expect(f.published.map(event => event.type)).toEqual(["goalUpdated", "goalCleared"]);
});

it("maps a typed goal write failure back to the original Promise cause", async () => {
  const f = await fixture();
  const cause = new Error("Goal write refused");
  vi.spyOn(f.writer, "execute").mockRejectedValue(cause);
  const command = new GoalCommand({ writer: f.writer, persistence: f.persistence }, () => {});
  const context = { threadId: f.thread.id, content: `/goal ${"x".repeat(4001)}`, provider: nativeProviderFixture({ resolve: () => f.provider, resolveAll: () => [f.provider], shutdown: async () => {} }).resolve("claude") };
  const failure = await runBoundary(command.handleEffect(context).pipe(Effect.match({ onSuccess: () => null, onFailure: error => error })));
  expect(failure).toBeInstanceOf(GoalOperationError);
  expect(failure?.cause).toBe(cause);
  await expect(f.service.routeCommand({ ...context, provider: f.provider })).rejects.toBe(cause);
  expect(f.db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM messages").get()).toEqual({ count: 0 });
  expect(f.published).toEqual([]);
});

it("releases a failed native goal refresh so the next completion can finish the goal", async () => {
  const f = await fixture();
  f.provider.runNativeGoalCommand.mockRejectedValueOnce(new Error("Native goal lookup refused"));
  const { logger } = await import("@mcode/shared");
  const failed = Promise.withResolvers<void>();
  vi.spyOn(logger, "warn").mockImplementation(() => { failed.resolve(); });
  f.service.refreshAfterTurn(f.thread.id);
  await failed.promise;
  expect(f.published).toEqual([]);
  f.service.refreshAfterTurn(f.thread.id);
  await f.publication;
  expect(f.published.map(event => event.type)).toEqual(["goalUpdated", "goalCleared"]);
  expect(f.published[0].goal).toMatchObject({ status: "complete", controls: { canClear: false } });
});
