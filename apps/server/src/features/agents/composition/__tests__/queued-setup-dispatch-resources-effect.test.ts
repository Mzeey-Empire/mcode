import { nativeProviderFixture } from "../../orchestration/__tests__/native-provider-fixture.js";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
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

describe("queued setup dispatch owned by the agent layer", () => {
  it("never dispatches when its startup commit returns after disposal", async () => {
    const allowed = Promise.withResolvers<void>();
    await runBoundary(Effect.scoped(Effect.gen(function* () {
      const scope = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
      const context = yield* Layer.buildWithScope(AgentResources.layer(null), scope);
      const resources = yield* Effect.provide(AgentResources, context);
      yield* Effect.promise(async () => {
        directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-queued-setup-dispatch-"));
        vi.stubEnv("MCODE_DB_PATH", NodePath.join(directory, "app.sqlite"));
        composition = await createAgentTestComposition(directory, { agentResources: resources, effectRunner: { run: runBoundary, start: startBoundary } });
        database = composition.db;
        await composition.agents.workers.whenReady();
      });
      const sendTurn = vi.fn(async () => {});
      const provider: ScriptedProvider = Object.assign(new NodeEvents.EventEmitter(), {
        id: "codex" as const, descriptor: { id: "codex" as const, capabilities: [] },
        supportsCompletion: false, maxInputCharactersPerTurn: 16_000,
        sendTurn, stopSession: async () => {}, shutdown: () => {}, listModels: async () => [],
      });
      Object.assign(composition.providerResources.nativeRegistry, nativeProviderFixture({
        resolve: () => provider, resolveAll: () => [provider], shutdown: async () => {},
      }));
      const thread = yield* Effect.promise(async () => {
        const workspace = await composition.repositories.projects.workspaces.create("Queued setup", directory ?? "");
        const created = await composition.repositories.threads.threads.create(workspace.id, "Queued setup", "worktree", "main", true, "codex");
        const startups = composition.startups.service;
        const startupId = "075771b9-5137-47c0-8cec-d95ab54bb2dd";
        await startups.start({ startupId, workspaceId: workspace.id, kind: "managed-worktree" });
        await startups.advance(startupId, "thread");
        await startups.bindThread(startupId, created.id);
        await startups.advance(startupId, "worktree");
        await startups.advance(startupId, "setup");
        return created;
      });
      const controller = composition.runtime;
      const writer = composition.databaseWriter;
      const execute = writer.execute.bind(writer);
      const writing = Promise.withResolvers<void>();
      const returned = Promise.withResolvers<void>();
      vi.spyOn(writer, "execute").mockImplementationOnce(async (...args) => {
        writing.resolve();
        await allowed.promise;
        try { return await execute(...args); } finally { returned.resolve(); }
      });
      let settled = false;
      const dispatch = controller.dispatchQueuedAutomaticTurn({
        threadId: thread.id, messageId: "queued-setup-message", content: "Continue after setup",
        displayContent: "Continue after setup", model: "", permissionMode: "default", provider: "codex",
        attachments: [], persistedAttachments: [], mentions: [],
      }).then(() => "dispatched", () => "interrupted").finally(() => { settled = true; });
      yield* Effect.promise(() => writing.promise);
      yield* TestClock.adjust(999);
      expect(settled).toBe(false);
      yield* Scope.close(scope, Exit.void);
      expect(yield* Effect.promise(() => dispatch)).toBe("interrupted");
      allowed.resolve();
      yield* Effect.promise(() => returned.promise);
      yield* TestClock.adjust(30_000);
      expect(sendTurn.mock.calls).toEqual([]);
      expect(composition.repositories.agents.messages.getLatestSequenceIncludingInternal(thread.id)).toBe(0);
      expect(controller.runtimeAccess().activeThreadIds()).toEqual([]);
    })).pipe(Effect.ensuring(Effect.sync(() => allowed.resolve())), Effect.provide(TestClock.layer())));
  });
});
