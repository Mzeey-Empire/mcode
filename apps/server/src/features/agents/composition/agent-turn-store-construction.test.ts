import type * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import type { ProviderId } from "@mcode/contracts/providers/interfaces";
import { runBoundary } from "@mcode/shared/effect";
import { Context, Exit, Layer, Scope } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServerRoot } from "../../../application/composition/server-root.js";
import { PersistenceScope } from "../../../runtime/persistence/persistence-scope.js";
import { StoreIdSchema } from "../../projects/diffs/snapshots/snapshot-store-identity.js";
import { ProviderResources } from "../../providers/composition/provider-resources.js";
import { PtyHostCleanupLedger } from "../../terminal/cleanup/terminal-cleanup-ledger.js";
import { PtyHostSupervisor } from "../../terminal/host/pty-host-supervisor.js";
import { nativeProviderFixture } from "../orchestration/__tests__/native-provider-fixture.js";
import { createAgentTurnStores } from "./register-agent-repositories.js";
import { AgentResources } from "./agent-resources.js";
import { AgentFeatureResources } from "./agent-feature-effects.js";
import { agentStorageTestWriter, closeAgentStorageTestDatabases, openAgentStorageTestDatabase } from "../__tests__/agent-storage-fixture.js";

function unavailable(): never {
  throw new Error("Turn store composition must not start external work");
}

function providerFixture(id: ProviderId) {
  const provider = {
    id, descriptor: { id, capabilities: [] }, subagentReporting: null,
    supportsCompletion: false, maxInputCharactersPerTurn: 16_000,
    sendTurn: unavailable, stopSession: unavailable, shutdown: async () => {},
    listModels: async () => [], on: () => {},
  };
  return nativeProviderFixture({
    resolve: () => provider, resolveAll: () => [provider], shutdown: async () => {},
  }).resolve(id);
}

vi.mock("@mcode/providers", async () => ({
  ...await vi.importActual<typeof import("@mcode/providers")>("@mcode/providers"),
  createClaudeProvider: () => providerFixture("claude"),
  createCodexProvider: () => providerFixture("codex"),
  createCopilotProvider: () => providerFixture("copilot"),
  createCursorProvider: () => providerFixture("cursor"),
  createDevinProvider: () => providerFixture("devin"),
  createOpenCodeProvider: () => providerFixture("opencode"),
}));

vi.mock("node:child_process", async () => ({
  ...await vi.importActual<typeof NodeChildProcess>("node:child_process"),
  spawn: unavailable, spawnSync: unavailable, exec: unavailable, execSync: unavailable,
  execFile: unavailable, execFileSync: unavailable, fork: unavailable,
}));

vi.mock("../../../runtime/process/process-start-worker-client.js", async () => ({
  ...await vi.importActual<typeof import("../../../runtime/process/process-start-worker-client.js")>(
    "../../../runtime/process/process-start-worker-client.js",
  ),
  sharedProcessStartWorkerClient: () => ({ run: unavailable, open: unavailable }),
}));

vi.mock("../execution/execution-worker-port.js", () => ({
  ExecutionThreadWorkerPort: class {
    onmessage = null;
    onerror = null;
    onclose = null;
    postMessage = unavailable;
    terminate() {}
  },
}));

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await closeAgentStorageTestDatabases();
});

describe("agent turn store construction", () => {
  it("shares the feature-owned stores across composition consumers", async () => {
    const db = openAgentStorageTestDatabase();
    const databaseWriter = agentStorageTestWriter(db);
    const persistenceScope = new PersistenceScope();
    const resourceScope = Scope.makeUnsafe();
    let root: Awaited<ReturnType<typeof createServerRoot>> | undefined;
    vi.stubGlobal("fetch", unavailable);
    vi.stubGlobal("Worker", unavailable);
    try {
      const resources = await runBoundary(Layer.buildWithScope(Layer.mergeAll(
        AgentResources.layer(null), AgentFeatureResources.layer(), ProviderResources.layer(),
      ), resourceScope));
      root = await createServerRoot(NodePath.dirname(db.filename), {
        hostRuntime: { platform: "linux", architecture: "x64", nodeAbi: "test" },
        ptyHost: new PtyHostSupervisor({
          scope: resourceScope, platform: "linux", spawnHost: unavailable,
          commands: {
            stopInputAdmission: unavailable, open: unavailable, inject: unavailable, exited: unavailable,
            remove: unavailable, dataChannel: unavailable, route: unavailable, unroute: unavailable,
            input: unavailable, resize: unavailable, close: unavailable,
            updateSettings: () => {}, subscribeTerminalData: () => () => {},
          },
          cleanupLedger: new PtyHostCleanupLedger(db, databaseWriter),
        }),
        agentResources: Context.get(resources, AgentResources),
        agentFeatureResources: Context.get(resources, AgentFeatureResources),
        providerResources: Context.get(resources, ProviderResources),
        database: { db, databaseWriter, persistenceScope, storeId: StoreIdSchema.parse("00000000-0000-4000-8000-000000000001") },
      }, { mcodeServer: unavailable, ciWatcher: unavailable, pullRequestLinks: unavailable, moves: unavailable });

      const stores = root.repositories.turns;
      const steers = vi.spyOn(stores.steers, "listHeld");
      expect(root.agents.steering.listHeldSteers()).toEqual([]);
      expect(steers.mock.contexts[0]).toBe(stores.steers);

      const diffs = vi.spyOn(stores.diffs, "latest");
      expect(root.agents.diffs.latest("missing")).toBeUndefined();
      expect(diffs.mock.contexts[0]).toBe(stores.diffs);

      const resumes = vi.spyOn(stores.resumes, "get");
      await root.resumeScheduler.unschedule("missing");
      expect(resumes).toHaveBeenCalledWith("missing");
      expect(resumes.mock.contexts[0]).toBe(stores.resumes);

      const workspace = await root.repositories.projects.workspaces.create("Store sharing", NodePath.dirname(db.filename), false);
      const thread = await root.repositories.threads.threads.create(workspace.id, "Store sharing", "direct", "main", false, "codex");
      const message = await root.repositories.agents.messages.create(thread.id, "assistant", "Earlier changes", 1);
      const revertId = NodeCrypto.randomUUID();
      db.query(`INSERT INTO turn_reverts
        (id, request_id, request_params, thread_id, target_message_id, kind, state, files)
        VALUES (?, ?, ?, ?, ?, 'file', 'committed', ?)`)
        .run(revertId, NodeCrypto.randomUUID(), JSON.stringify({
          request: "Revert earlier changes", cwd: NodePath.dirname(db.filename), snapshotIds: [], label: "Earlier changes",
        }), thread.id, message.id, JSON.stringify([{
          path: "src/reverted.ts", action: "delete", beforeBlob: null,
          pre: { kind: "absent", mode: 0, size: 0, sha256: null, linkTarget: null, rawBlob: null },
        }]));
      // CLI discovery is external; admission and the store reads remain real.
      vi.spyOn(root.providerRuntime.availability, "assertUsable").mockResolvedValue(undefined);
      // Stop at the worker boundary without starting a turn worker or provider.
      vi.spyOn(root.agents.workers.owner, "start").mockResolvedValue(undefined);
      const reverts = vi.spyOn(stores.reverts, "pendingAgentNotice");
      const admitted = await root.admission.admit({ threadId: thread.id, content: "Read revert notices", messageId: NodeCrypto.randomUUID(), model: "test" }, {
        reserve: () => ({ threadId: thread.id, turnExecutionId: NodeCrypto.randomUUID(), mutationReservationToken: NodeCrypto.randomUUID(), generation: 1 }),
        activate: () => {}, abort: async () => {}, release: () => {}, owns: () => true,
      });
      expect(admitted).toMatchObject({
        kind: "dispatch",
        parentStartInput: { revertNoticeIds: [revertId] },
        request: { message: expect.stringContaining(
          "Note from Mcode: the user reverted your earlier changes to: src/reverted.ts (restored to their state before that turn).\nRead revert notices",
        ) },
      });
      expect(reverts).toHaveBeenCalledWith(thread.id);
      expect(reverts.mock.contexts[0]).toBe(stores.reverts);
    } finally {
      try {
        try { await root?.agents.workers.close(); }
        finally { await root?.canonicalWriter.close(); }
      } finally {
        try { await root?.terminals.host.shutdown(); }
        finally {
          try { await root?.settingsService.dispose(); }
          finally {
            try { await runBoundary(Scope.close(resourceScope, Exit.void)); }
            finally { await persistenceScope.close(); }
          }
        }
      }
    }
  });

  it("queries turn storage without reading constructor metadata", async () => {
    const db = openAgentStorageTestDatabase();
    const writer = agentStorageTestWriter(db);
    vi.stubGlobal("Reflect", Object.assign(Object.create(Reflect), {
      getMetadata: () => { throw new Error("Metadata unavailable"); },
      getOwnMetadata: () => { throw new Error("Metadata unavailable"); },
    }));

    const stores = createAgentTurnStores({ db, writer });

    expect(stores.steers.find("missing")).toBeNull();
    expect(stores.steers.listHeld(10)).toEqual([]);
    expect(stores.diffs.findByMessage("missing", "missing")).toBeUndefined();
    expect(stores.reverts.pendingAgentNotice("missing")).toEqual({ revertIds: [], paths: [] });
    expect(stores.resumes.get("missing")).toBeNull();
    expect(stores.resumes.listAll()).toEqual([]);
    expect(await stores.steers.settle("00000000-0000-4000-8000-000000000001", { state: "delivered" })).toBe(false);
    await stores.resumes.delete("missing");
    expect(stores.resumes.listAll()).toEqual([]);
  });
});
