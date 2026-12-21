import { nativeProviderFixture } from "../../orchestration/__tests__/native-provider-fixture.js";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeEvents from "node:events";
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import type { ScriptedProvider } from "../../orchestration/__tests__/scripted-provider.js";
import { closeAgentTestComposition, createAgentTestComposition } from "../../__tests__/agent-composition-fixture.js";
import { AgentResources } from "../agent-resources.js";

let directory: string | undefined;
let database: Database | undefined;
let composition: Awaited<ReturnType<typeof createAgentTestComposition>>;

afterEach(async () => {
  if (database) {
    await closeAgentTestComposition(composition);
    database = undefined;
  }
  if (directory) NodeFS.rmSync(directory, { recursive: true, force: true });
  directory = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function fixture(resources: typeof AgentResources.Service) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-admission-preparation-"));
  directory = root;
  vi.stubEnv("MCODE_DB_PATH", NodePath.join(root, "app.sqlite"));
  composition = await createAgentTestComposition(root, { agentResources: resources, effectRunner: { run: runBoundary, start: startBoundary } });
  database = composition.db;
  await composition.agents.workers.whenReady();
  const provider: ScriptedProvider = Object.assign(new NodeEvents.EventEmitter(), {
    id: "codex" as const, descriptor: { id: "codex" as const, capabilities: [] },
    supportsCompletion: false, maxInputCharactersPerTurn: 16_000,
    sendTurn: async () => {}, stopSession: async () => {},
    shutdown: () => {}, listModels: async () => [],
  });
  Object.assign(composition.providerResources.nativeRegistry, nativeProviderFixture({
    resolve: () => provider, resolveAll: () => [provider], shutdown: async () => {},
  }));
  const workspace = await composition.repositories.projects.workspaces.create("Setup", root);
  const threads = composition.repositories.threads.threads;
  const thread = await threads.create(workspace.id, "Setup", "worktree", "main", true, "codex");
  await threads.updateWorktreePath(thread.id, root);
  return {
    thread,
    admission: composition.admission,
    attachments: composition.attachments,
    messages: composition.repositories.agents.messages,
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

describe("automatic setup preparation owned by the agent layer", () => {
  it("never queues an initial turn when attachment preparation returns after disposal", async () => {
    const allowed = Promise.withResolvers<void>();
    await withResources((resources, scope) => Effect.gen(function* () {
      const { thread, admission, attachments, messages } = yield* Effect.promise(() => fixture(resources));
      const writing = Promise.withResolvers<void>();
      const returned = Promise.withResolvers<void>();
      vi.spyOn(attachments, "persist").mockImplementationOnce(async () => {
        writing.resolve();
        await allowed.promise;
        returned.resolve();
        return { stored: [], persisted: [] };
      });
      const pending = admission.admitInitialAutomaticTurn({ threadId: thread.id, content: "Start setup" })
        .then(() => "queued", () => "interrupted");
      yield* Effect.promise(() => writing.promise);
      yield* Scope.close(scope, Exit.void);
      expect(yield* Effect.promise(() => pending)).toBe("interrupted");
      allowed.resolve();
      yield* Effect.promise(() => returned.promise);
      yield* TestClock.adjust(30_000);
      expect(messages.getLatestSequenceIncludingInternal(thread.id)).toBe(0);
    }).pipe(Effect.ensuring(Effect.sync(() => allowed.resolve()))));
  });

  it("preserves the original initial setup storage error and admits the next attempt", async () => {
    await withResources((resources) => Effect.gen(function* () {
      const { thread, admission, attachments, messages } = yield* Effect.promise(() => fixture(resources));
      const failure = new Error("Setup attachments unavailable");
      vi.spyOn(attachments, "persist").mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
      const attempt = () => admission.admitInitialAutomaticTurn({ threadId: thread.id, content: "Start setup" })
        .then(() => undefined, (error: unknown) => error);
      expect(yield* Effect.promise(attempt)).toBe(failure);
      expect(yield* Effect.promise(attempt)).toBe(failure);
      expect(messages.getLatestSequenceIncludingInternal(thread.id)).toBe(0);
    }));
  });
});
