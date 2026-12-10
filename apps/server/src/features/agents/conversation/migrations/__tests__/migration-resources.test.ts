import "reflect-metadata";
import * as NodeFS from "node:fs";
import { Context, Effect, Exit, Layer, Result, Scope } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { openAgentStorageTestDatabase, agentStorageTestWriter, closeAgentStorageTestDatabases, registerAgentStorageTestProducer } from "../../../__tests__/agent-storage-fixture.js";
import { AgentFeatureResources } from "../../../composition/agent-feature-effects.js";
import { LegacyConversationMigration } from "../legacy-conversation-migration.js";
import { ConversationDisplayMaterializer } from "../conversation-display-materializer.js";

afterEach(async () => {
  vi.restoreAllMocks();
  await closeAgentStorageTestDatabases();
});

async function fixture() {
  const db = openAgentStorageTestDatabase();
  const writer = agentStorageTestWriter(db);
  db.exec(NodeFS.readFileSync(new URL("./fixtures/legacy-conversations/v1-parent-pair.sql", import.meta.url), "utf8"));
  const scope = Scope.makeUnsafe();
  const context = await runBoundary(Layer.build(AgentFeatureResources.layer()).pipe(Scope.provide(scope)));
  const resources = Context.get(context, AgentFeatureResources);
  const runner = { run: runBoundary, start: startBoundary };
  const close = () => runBoundary(Scope.close(scope, Exit.void));
  registerAgentStorageTestProducer(db, close);
  return { db, writer, resources, runner, close };
}

it("keeps the first legacy checkpoint on interruption and resumes without duplicate identities or counters", async () => {
  const f = await fixture();
  const service = new LegacyConversationMigration(f.writer, f.resources, f.runner);
  const runBatch = service.runBatch.bind(service);
  let closing = Promise.resolve();
  const batches = vi.spyOn(service, "runBatch").mockImplementationOnce(async () => {
    const result = await runBatch();
    expect(result).toEqual({ processedMessages: 2, migratedMessages: 2, ambiguousMessages: 0, completed: false });
    closing = f.close();
    return result;
  });

  await expect(service.runToCompletion()).rejects.toThrow();
  await closing;
  expect(batches).toHaveBeenCalledTimes(1);
  expect(f.db.prepare("SELECT status, migrated_messages, ambiguous_messages FROM canonical_legacy_migration_checkpoints WHERE version = 1").get())
    .toEqual({ status: "running", migrated_messages: 2, ambiguous_messages: 0 });
  const identities = f.db.prepare("SELECT id, execution_id, provider_identities_json FROM canonical_agent_turns ORDER BY id").all();
  expect(identities).toHaveLength(1);
  await expect(service.runToCompletion()).rejects.toThrow();
  expect(batches).toHaveBeenCalledTimes(1);

  const resumed = new LegacyConversationMigration(f.writer);
  await expect(resumed.runToCompletion()).resolves.toEqual({ processedMessages: 0, migratedMessages: 2, ambiguousMessages: 0, completed: true });
  await resumed.runToCompletion();
  expect(f.db.prepare("SELECT id, content FROM messages ORDER BY sequence").all())
    .toEqual([{ id: "user-v1", content: "Question" }, { id: "assistant-v1", content: "Answer" }]);
  expect(f.db.prepare("SELECT id, execution_id, provider_identities_json FROM canonical_agent_turns ORDER BY id").all()).toEqual(identities);
  expect(f.db.prepare("SELECT COUNT(*) AS count FROM canonical_legacy_message_provenance").get()).toEqual({ count: 2 });
  expect(f.db.prepare("SELECT status, migrated_messages, ambiguous_messages FROM canonical_legacy_migration_checkpoints WHERE version = 1").get())
    .toEqual({ status: "completed", migrated_messages: 2, ambiguous_messages: 0 });
});

it("keeps a display checkpoint on interruption and resumes without duplicate messages or mappings", async () => {
  const f = await fixture();
  await new LegacyConversationMigration(f.writer).runToCompletion();
  const service = new ConversationDisplayMaterializer(f.writer, f.resources, f.runner);
  const runBatch = service.runBatch.bind(service);
  let closing = Promise.resolve();
  const batches = vi.spyOn(service, "runBatch").mockImplementationOnce(async () => {
    expect(await runBatch()).toBe(false);
    closing = f.close();
    return false;
  });

  await expect(service.runToCompletion()).rejects.toThrow();
  await closing;
  expect(batches).toHaveBeenCalledTimes(1);
  const mappings = f.db.prepare("SELECT * FROM canonical_conversation_display_mappings ORDER BY source_item_id").all();
  expect(mappings).toHaveLength(3);
  const checkpoint = f.db.prepare("SELECT completed FROM conversation_display_materialization_state").get();
  expect(checkpoint).toEqual({ completed: 0 });
  await expect(service.runToCompletion()).rejects.toThrow();
  expect(batches).toHaveBeenCalledTimes(1);

  const resumed = new ConversationDisplayMaterializer(f.writer);
  await resumed.runToCompletion();
  await resumed.runToCompletion();
  expect(f.db.prepare("SELECT id, content FROM messages ORDER BY sequence").all())
    .toEqual([{ id: "user-v1", content: "Question" }, { id: "assistant-v1", content: "Answer" }]);
  expect(f.db.prepare("SELECT * FROM canonical_conversation_display_mappings ORDER BY source_item_id").all()).toEqual(mappings);
  expect(f.db.prepare("SELECT completed FROM conversation_display_materialization_state").get())
    .toEqual({ completed: 2 });
});

it.each(["legacy", "display"] as const)("preserves the original writer cause through the typed %s batch failure and Promise facade", async (kind) => {
  const f = await fixture();
  const service = kind === "legacy"
    ? new LegacyConversationMigration(f.writer, f.resources, f.runner)
    : new ConversationDisplayMaterializer(f.writer, f.resources, f.runner);
  await f.writer.setQueryOnlyForReliability(true);
  let originalCause: unknown;
  const execute = f.writer.execute.bind(f.writer);
  vi.spyOn(f.writer, "execute").mockImplementation(async (operation, input) => {
    try { return await execute(operation, input); }
    catch (cause) { originalCause = cause; throw cause; }
  });

  const result = await runBoundary(Effect.result(service.runToCompletionEffect().pipe(Effect.asVoid)));
  expect(Result.isFailure(result)).toBe(true);
  if (!Result.isFailure(result)) throw new Error("The read-only writer accepted a migration write");
  expect(result.failure).toMatchObject({ _tag: "PersistenceOperationError", phase: "acknowledgement" });
  expect(result.failure.cause).toBe(originalCause);
  const outcome = service.runToCompletion().catch((cause: unknown) => cause);
  expect(await outcome).toBe(originalCause);
  await f.writer.setQueryOnlyForReliability(false);
});
