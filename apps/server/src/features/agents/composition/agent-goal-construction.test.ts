import { createAgentGoals } from "./agent-goal-services.js";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { afterEach, expect, it, vi } from "vitest";
import { PersistenceScope } from "../../../runtime/persistence/persistence-scope.js";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { agentStorageTestWriter, closeAgentStorageTestDatabases, openAgentStorageTestDatabase, registerAgentStorageTestProducer } from "../__tests__/agent-storage-fixture.js";
import { CanonicalAgentBoundary } from "../canonical/canonical-agent-boundary.js";
import { CanonicalAgentWriterClient } from "../canonical/canonical-agent-writer-client.js";
import { nativeProviderFixture } from "../orchestration/__tests__/native-provider-fixture.js";
import type { ScriptedGoalProvider } from "../orchestration/__tests__/scripted-provider.js";
import { AgentRuntimeCommandPort } from "../orchestration/agent-turn-command-port.js";
import { AgentFeatureResources } from "./agent-feature-effects.js";

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await closeAgentStorageTestDatabases();
});

it("shares goal receipts without metadata at first use and rejects new commands after feature disposal", async () => {
  await runBoundary(Effect.scoped(Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    const context = yield* Layer.build(AgentFeatureResources.layer()).pipe(Scope.provide(scope));
    const db = openAgentStorageTestDatabase();
    const writer = agentStorageTestWriter(db);
    const persistence = new PersistenceScope();
    const canonicalWriter = new CanonicalAgentWriterClient(writer, persistence);
    registerAgentStorageTestProducer(db, async () => {
      await canonicalWriter.close();
      await persistence.close();
    });
    const reads: string[] = [];
    const provider = {
      id: "codex", descriptor: { id: "codex", capabilities: [] }, subagentReporting: null,
      supportsCompletion: false, maxInputCharactersPerTurn: 16_000,
      sendTurn: vi.fn(), stopSession: vi.fn(), shutdown: vi.fn(), listModels: vi.fn().mockResolvedValue([]), on: vi.fn(),
      setGoal: () => { throw new Error("Goal dispatch is not expected during preparation"); },
      getGoal: () => undefined, clearGoal: () => true,
    } satisfies ScriptedGoalProvider;
    const providers = nativeProviderFixture({
      resolve: (id) => {
        reads.push(id);
        return provider;
      },
      resolveAll: () => [provider], shutdown: async () => {},
    });
    vi.stubGlobal("Reflect", Object.assign(Object.create(Reflect), {
      getMetadata: () => { throw new Error("Metadata unavailable"); },
      getOwnMetadata: () => { throw new Error("Metadata unavailable"); },
    }));
    const goals = createAgentGoals(
      new ThreadRepo(db, writer), providers,
      writer, new AgentRuntimeCommandPort(), new CanonicalAgentBoundary(db, writer, canonicalWriter, () => {}),
      Context.get(context, AgentFeatureResources), { run: runBoundary, start: startBoundary }, persistence,
    );

    const command = { threadId: "thread", content: "/goal finish", provider: { id: "codex" as const } };
    const outcome = yield* Effect.promise(() => goals.routeCommand(command, "finish"));
    if (outcome.kind !== "rewrite" || !("commandEffect" in outcome)) throw new Error("Expected goal receipt");
    goals.reserveCommandEffect(outcome.commandEffect);
    expect(goals.commandEffectState(outcome.commandEffect)).toBe("reserved");
    goals.completeCommandEffect(outcome.commandEffect);
    expect(goals.pendingCommandEffectCount()).toBe(0);
    yield* Scope.close(scope, Exit.void);
    yield* Effect.promise(() => expect(goals.routeCommand(command, "later")).rejects.toThrow());
    expect(reads).toEqual(["codex"]);
    expect(persistence.isClosed).toBe(false);
  })));
});
