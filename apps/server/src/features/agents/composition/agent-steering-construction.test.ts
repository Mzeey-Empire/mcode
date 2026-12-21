import { createAgentSteering } from "./agent-steering-services.js";
import { Deferred, Effect } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import type { TurnSteerOutcome } from "@mcode/contracts/providers/interfaces";
import { PersistenceScope } from "../../../runtime/persistence/persistence-scope.js";
import { SessionOccupancyRegistry } from "../../session-occupancy/session-occupancy-registry.js";
import { agentStorageTestWriter, closeAgentStorageTestDatabases, openAgentStorageTestDatabase } from "../__tests__/agent-storage-fixture.js";
import { TurnSteerRepo } from "../steering/persistence/turn-steer-repo.js";
import { TurnSteerRuntimePort } from "../steering/turn-steer-runtime-port.js";
import type { MentionFiles } from "../turns/message-mentions.js";
import { AgentResources } from "./agent-resources.js";

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await closeAgentStorageTestDatabases();
});

it("constructs steering without metadata at first use and shares pending sends across callers", async () => {
  const db = openAgentStorageTestDatabase();
  const writer = agentStorageTestWriter(db);
  await writer.whenReady();
  const now = "2026-12-10T12:00:00.000Z";
  db.prepare("INSERT INTO workspaces (id, name, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .run("workspace", "Steering", ".", now, now);
  db.prepare("INSERT INTO threads (id, workspace_id, title, branch, provider, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run("thread", "workspace", "Steering", "main", "codex", now, now);
  const repo = new TurnSteerRepo(db, writer);
  const persistence = new PersistenceScope();
  const started = Deferred.makeUnsafe<void>();
  const outcome = Deferred.makeUnsafe<TurnSteerOutcome>();
  let sends = 0;
  const runtime = new TurnSteerRuntimePort();
  runtime.bind({
    runningTurn: () => ({ turnExecutionId: "execution", workspaceId: "workspace", providerId: "codex",
      holdsDelegationLease: false, steer: () => Effect.gen(function* () {
        sends++;
        yield* Deferred.succeed(started, undefined);
        return yield* Deferred.await(outcome);
      }) }),
    recordDelivered: async () => { throw new Error("A rejected steer cannot be saved as delivered"); },
  });
  const files: MentionFiles = {
    validateMentionPath: () => { throw new Error("No mentions in this fixture"); },
    read: async () => { throw new Error("No mentions in this fixture"); },
  };
  vi.stubGlobal("Reflect", Object.assign(Object.create(Reflect), {
    getMetadata: () => { throw new Error("Metadata unavailable"); },
    getOwnMetadata: () => { throw new Error("Metadata unavailable"); },
  }));
  const service = createAgentSteering(
    repo, runtime, files, new SessionOccupancyRegistry({ now: () => 0 }),
    AgentResources.make(), { run: runBoundary, start: startBoundary }, persistence,
  );
  const params = { threadId: "thread", turnExecutionId: "execution",
    messageId: "6f1c2b8e-3d4a-4c5b-9e7f-0a1b2c3d4e5f", content: "Use staging." };
  try {
    const first = service.steer(params, { sentBy: "user" });
    await runBoundary(Deferred.await(started));
    const duplicate = service.steer(params, { sentBy: "user" });
    await runBoundary(Deferred.succeed(outcome, { outcome: "rejected", reason: "provider", detail: "Provider is busy" }));
    await expect(first).rejects.toMatchObject({ code: "steer_rejected" });
    await expect(duplicate).rejects.toMatchObject({ code: "steer_rejected" });
    expect(sends).toBe(1);
    expect(repo.find(params.messageId)?.state).toBe("rejected");
  } finally {
    await runBoundary(Deferred.succeed(outcome, { outcome: "rejected", reason: "provider", detail: "Provider is busy" }));
    await persistence.close();
  }
});
