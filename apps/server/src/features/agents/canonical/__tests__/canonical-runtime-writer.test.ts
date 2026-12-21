import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodeEvents from "node:events";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import type { CanonicalAgentEventEnvelope } from "@mcode/contracts/compat/agent-model";
import type { NarrativeEntry } from "@mcode/contracts/models/narrative-entry";
import { ApplicationDatabaseWriter, DATABASE_WRITER_MAX_PENDING, DatabaseWriterAdmissionFull } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { openDatabase } from "../../../../runtime/persistence/sqlite/database.js";
import { openReadOnlyDatabase } from "../../../../runtime/persistence/sqlite/read-only-database.js";
import { CanonicalAgentBoundary } from "../canonical-agent-boundary.js";
import { CanonicalAgentStore } from "../canonical-agent-store.js";
import { CanonicalParentTurnWrite } from "../canonical-parent-turn-write.js";
import { CanonicalAgentWriterClient } from "../canonical-agent-writer-client.js";
import { MessageRepo } from "../../conversation/persistence/message-repo.js";
import { ParentAssistantTextCheckpointService } from "../../turns/parent-assistant-text-checkpoint-service.js";
import { LegacyConversationMigration } from "../../conversation/migrations/legacy-conversation-migration.js";
import { ConversationDisplayMaterializer } from "../../conversation/migrations/conversation-display-materializer.js";
import { TurnSteerRepo } from "../../steering/persistence/turn-steer-repo.js";
import { asTurnSteerError } from "../../steering/turn-steer.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { routeMessage, type RouterDeps } from "../../../../application/transport/ws-router.js";
import { addClient, broadcast, removeClient, subscribeClientToThread } from "../../../../application/transport/push.js";
import { PARENT_ASSISTANT_TEXT_RECOVERY_JOURNAL_MAX_BYTES } from "../../turns/parent-assistant-text-recovery-journal-record.js";

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
}));

const NOW = "2026-10-01T10:00:00.000Z";
const executionId = "00000000-0000-4000-8000-000000000001";
const threadId = "thread-1";
const turnId = "turn-1";
const start = { thread: { id: threadId, workspaceId: "workspace-1", providerId: "codex", createdAt: NOW },
  turnId, executionId, permissionMode: "supervised" as const, providerIdentities: [],
  userMessage: { kind: "create" as const, messageId: "user-1", content: "Question", sequence: 1 } };

describe("canonical runtime persistence", () => {
  let directory: string;
  let path: string;
  let reader: Database;
  let startDatabase: Database;
  let parents: CanonicalParentTurnWrite;
  let writer: ApplicationDatabaseWriter;
  let canonical: CanonicalAgentBoundary;
  let text: ParentAssistantTextCheckpointService;
  let published: CanonicalAgentEventEnvelope[][];

  beforeEach(() => {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-canonical-runtime-"));
    path = NodePath.join(directory, "app.sqlite");
    const setup = openDatabase({ dbPath: path });
    setup.run("INSERT INTO workspaces (id,name,path) VALUES (?,?,?)", ["workspace-1", "Fixture", directory]);
    setup.run("INSERT INTO threads (id,workspace_id,title,branch,provider) VALUES (?,?,?,?,?)",
      [threadId, "workspace-1", "Fixture", "main", "codex"]);
    setup.close(true);
    reader = openReadOnlyDatabase(path);
    writer = new ApplicationDatabaseWriter(path);
    published = [];
    canonical = new CanonicalAgentBoundary(reader, writer, new CanonicalAgentWriterClient(writer),
      (events) => published.push([...events]));
    startDatabase = new Database(path);
    parents = new CanonicalParentTurnWrite(startDatabase, (events) => published.push([...events]));
    text = new ParentAssistantTextCheckpointService(reader, writer);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await writer.close();
    startDatabase.close(true);
    reader.close(true);
    NodeFS.rmSync(directory, { recursive: true, force: true });
  });

  it("commits starts atomically and continues following a rejected user-message projection", async () => {
    expect(() => parents.start({ ...start, userMessage: { kind: "existing", messageId: "missing" } }))
      .toThrow("Queued user message not found");
    expect(canonical.loadTurn(turnId)).toBeNull();
    expect(parents.start(start)).toMatchObject({ outcome: "committed" });
    expect(canonical.loadCheckpoint(executionId)).toMatchObject({ phase: "running" });
    expect(new MessageRepo(reader, writer).findByIdInThread(threadId, "user-1")).toMatchObject({ content: "Question" });
    expect(() => reader.run("DELETE FROM messages")).toThrow(/readonly/);
    await new MessageRepo(reader, writer).create(threadId, "user", "Later prompt", 2);
    expect(canonical.loadParentTurnUserMessage(executionId)).toMatchObject({ id: "user-1", content: "Question" });
    expect(canonical.loadParentTurnUserMessage("unknown-execution")).toBeNull();
  });

  it("admits a Send again resend once and closes another window's copy before its user message", async () => {
    const steerId = "00000000-0000-4000-8000-0000000000a1";
    const replacementId = "00000000-0000-4000-8000-0000000000a2";
    const steers = new TurnSteerRepo(reader, writer);
    await steers.insertPending({ messageId: steerId, threadId, turnExecutionId: executionId, inputsHash: "hash",
      payload: { content: "Use staging" } });
    await steers.settle(steerId, { state: "delivery_unknown" });
    await steers.requeue(steerId, replacementId);
    const resend = async (turn: string, execution: string) => parents.start({ ...start, turnId: turn,
      executionId: execution, resendOfSteerId: steerId,
      userMessage: { kind: "create", messageId: replacementId, content: "Use staging", sequence: 1 } });

    await expect(resend("turn-resend-1", "00000000-0000-4000-8000-0000000000b1")).resolves.toMatchObject({ outcome: "committed" });
    const second = await resend("turn-resend-2", "00000000-0000-4000-8000-0000000000b2").then(() => null, (error: unknown) => error);

    expect(asTurnSteerError(second)?.code).toBe("steer_resend_closed");
    expect(canonical.loadTurn("turn-resend-2")).toBeNull();
    expect(steers.find(steerId)).toMatchObject({ state: "closed" });
  });

  it("resumes a partially committed terminal projection and preserves a single durable revision", async () => {
    parents.start(start);
    const messages = new MessageRepo(reader, writer);
    const message = await messages.create(threadId, "assistant", "Answer", 2);
    const narrative: NarrativeEntry[] = Array.from({ length: 100 }, (_, index) => ({
      kind: "narrationSegment", sequence: 2, sortOrder: index, record: { id: `thought-${index}`, message_id: message.id,
        text: `Thought ${index}`, started_at: NOW, ended_at: NOW, sort_order: index },
    }));
    const input = { threadId, turnId, executionId, providerId: "codex", providerIdentities: [],
      outcome: "completed" as const, projectTurn: () => ({ message, narrative }) };
    let failPublication = true;
    const storeDb = new Database(path);
    try {
      const store = new CanonicalAgentStore(storeDb, (events) => {
        published.push([...events]);
        if (failPublication) { failPublication = false; throw new Error("Publication failed after commit"); }
      });
      await expect(store.finishParentTurnBatched(input)).rejects.toThrow("Publication failed after commit");
      const partial = canonical.loadCheckpoint(executionId);
      expect(partial?.lastDurableSequence).toBeGreaterThan(4);
      expect(partial?.terminalOutcome).toBeNull();
      const result = await store.finishParentTurnBatched(input);
      expect(result.outcome).toBe("committed");
      expect(result.writeBatches.batches).toBeGreaterThan(1);
      expect(canonical.loadCheckpoint(executionId)?.terminalOutcome).toBe("completed");
      expect(reader.query("SELECT DISTINCT durable_revision FROM canonical_agent_events WHERE accepted_sequence > 4").all())
        .toEqual([{ durable_revision: 2 }]);
      expect(await store.finishParentTurnBatched(input)).toMatchObject({ outcome: "terminal-outcome-confirmed" });
    } finally {
      storeDb.close(true);
    }
  });

  it("keeps a fsynced recovery journal through imports until its canonical terminal projection commits", async () => {
    parents.start(start);
    text.recoveryJournal.append([{ executionId, threadId, turnId, sequence: 1, text: "Recover me" }]);
    const journalPath = NodePath.join(directory, "app.sqlite.recovery", "parent-assistant-text", executionId + ".journal");
    await writer.setQueryOnlyForReliability(true);
    await expect(text.importRecoveryJournals()).rejects.toThrow(/readonly/);
    expect(NodeFS.existsSync(journalPath)).toBe(true);
    await writer.setQueryOnlyForReliability(false);
    expect(await text.importRecoveryJournals()).toEqual([executionId]);
    expect(text.restore(executionId)).toBe("Recover me");
    expect(NodeFS.existsSync(journalPath)).toBe(true);
    expect(await text.retire(executionId)).toBe(false);
    await canonical.interruptUnfinishedExecution({ threadId, turnId, executionId,
      reason: "Process lost", cause: "app_closed", recoveryIncidentId: "incident-1", endedAt: NOW });
    expect(canonical.loadTerminalProjection(turnId).message).toMatchObject({ content: "Recover me", outcome: "interrupted" });
    expect(NodeFS.existsSync(journalPath)).toBe(true);
    expect(await text.retire(executionId)).toBe(true);
    expect(NodeFS.existsSync(journalPath)).toBe(false);
  });

  it("keeps worker-imported journals until the interruption projection commits and its text retires", () => {
    parents.start(start);
    text.recoveryJournal.append([{ executionId, threadId, turnId, sequence: 1, text: "Worker recovery" }]);
    const journalPath = NodePath.join(directory, "app.sqlite.recovery", "parent-assistant-text", executionId + ".journal");
    parents.importRecoveryJournals();
    expect(NodeFS.existsSync(journalPath)).toBe(true);

    startDatabase.transaction(() => parents.interruptLostExecution({ threadId, turnId, executionId,
      reason: "Worker lost", cause: "app_closed", recoveryIncidentId: "worker-incident", endedAt: NOW }))();
    expect(canonical.loadTerminalProjection(turnId).message).toMatchObject({ content: "Worker recovery", outcome: "interrupted" });
    expect(NodeFS.existsSync(journalPath)).toBe(true);
    parents.retireInterruptedText(executionId);
    expect(NodeFS.existsSync(journalPath)).toBe(false);
  });

  describe("serving-side recovery journal operations", () => {
    const secondExecutionId = "00000000-0000-4000-8000-000000000002";
    const journalDirectory = () => NodePath.join(directory, "app.sqlite.recovery", "parent-assistant-text");
    const journalFile = (id: string) => NodePath.join(journalDirectory(), id + ".journal");
    const plant = (id: string, sequence: number, body: string) =>
      text.recoveryJournal.append([{ executionId: id, threadId, turnId: id === executionId ? turnId : "turn-2", sequence, text: body }]);

    it("removes a journal only after the writer commits the reset, retry reset or retirement that covers it", async () => {
      parents.start(start);
      plant(executionId, 1, "Journal only");

      expect(await text.reset(executionId)).toBe(false);
      expect(await text.retire(executionId)).toBe(false);
      expect(NodeFS.existsSync(journalFile(executionId))).toBe(true);

      expect(await text.resetForRetry(executionId)).toBe(true);
      expect(NodeFS.existsSync(journalFile(executionId))).toBe(false);

      await text.appendChunk([{ executionId, threadId, turnId, sequence: 1, text: "Committed" }]);
      plant(executionId, 2, " and journaled");
      expect(await text.reset(executionId)).toBe(true);
      expect(NodeFS.existsSync(journalFile(executionId))).toBe(false);

      plant(executionId, 1, "Terminal tail");
      startDatabase.run("UPDATE canonical_agent_ingest_checkpoints SET terminal_outcome = 'completed' WHERE execution_id = ?", [executionId]);
      expect(await text.retire(executionId)).toBe(true);
      expect(NodeFS.existsSync(journalFile(executionId))).toBe(false);
    });

    it("never deletes outside its directory for an unsafe execution identity", async () => {
      plant(executionId, 1, "Keep me");
      const outside = NodePath.join(directory, "app.sqlite.recovery", "victim.journal");
      NodeFS.writeFileSync(outside, "outside");

      await text.discardRecoveryJournal("../victim");

      expect(NodeFS.readFileSync(outside, "utf8")).toBe("outside");
      expect(NodeFS.existsSync(journalFile(executionId))).toBe(true);
    });

    it("imports every safely named journal and ignores other files", async () => {
      parents.start(start);
      parents.start({ ...start, turnId: "turn-2", executionId: secondExecutionId,
        userMessage: { kind: "create", messageId: "user-2", content: "Second", sequence: 2 } });
      plant(executionId, 1, "First execution");
      plant(secondExecutionId, 1, "Second execution");
      NodeFS.writeFileSync(NodePath.join(journalDirectory(), "notes.txt"), "keep");
      NodeFS.writeFileSync(NodePath.join(journalDirectory(), "not-an-execution.journal"), "keep");

      expect((await text.importRecoveryJournals()).sort()).toEqual([executionId, secondExecutionId]);

      expect(text.restore(executionId)).toBe("First execution");
      expect(text.restore(secondExecutionId)).toBe("Second execution");
      expect(NodeFS.readdirSync(journalDirectory()).sort()).toEqual([
        executionId + ".journal", secondExecutionId + ".journal", "not-an-execution.journal", "notes.txt",
      ]);
    });

    it("recovers a committed prefix exactly once after SQLite fails on the next import and the writer restarts", async () => {
      parents.start(start);
      plant(executionId, 1, "First ");
      plant(executionId, 2, "second.");
      startDatabase.run(`CREATE TRIGGER fail_second_import BEFORE INSERT ON parent_assistant_text_checkpoint_chunks
        WHEN NEW.first_sequence = 2 BEGIN SELECT RAISE(FAIL, 'injected import failure'); END`);

      await expect(text.importRecoveryJournals()).rejects.toThrow("injected import failure");
      expect(text.restore(executionId)).toBe("First ");
      expect(NodeFS.existsSync(journalFile(executionId))).toBe(true);
      await writer.close();
      writer = new ApplicationDatabaseWriter(path);
      text = new ParentAssistantTextCheckpointService(reader, writer);
      await expect(text.importRecoveryJournals()).rejects.toThrow("injected import failure");
      expect(text.restoreChunks(executionId)).toEqual([
        { firstSequence: 1, lastSequence: 1, text: "First ", byteLength: 6 },
      ]);
      expect(NodeFS.existsSync(journalFile(executionId))).toBe(true);
      startDatabase.run("DROP TRIGGER fail_second_import");

      expect(await text.importRecoveryJournals()).toEqual([executionId]);
      expect(text.restoreChunks(executionId)).toEqual([
        { firstSequence: 1, lastSequence: 1, text: "First ", byteLength: 6 },
        { firstSequence: 2, lastSequence: 2, text: "second.", byteLength: 7 },
      ]);
      expect(text.restore(executionId)).toBe("First second.");
      expect(NodeFS.existsSync(journalFile(executionId))).toBe(true);
    });

    it.each(["reset", "resetForRetry"] as const)("fences %s and fresh text behind a pending journal read", async (reset) => {
      parents.start(start);
      plant(executionId, 1, "Earlier attempt");
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const open = NodeFSPromises.open;
      vi.spyOn(NodeFSPromises, "open").mockImplementationOnce(async (...args) => {
        entered.resolve();
        await release.promise;
        return open(...args);
      });
      const importing = text.importRecoveryJournals();
      let resetting: Promise<boolean> | undefined;
      let appending: ReturnType<ParentAssistantTextCheckpointService["appendChunk"]> | undefined;
      try {
        expect(await Promise.race([entered.promise.then(() => "pending read"), importing.then(() => "finished import")]))
          .toBe("pending read");
        resetting = text[reset](executionId);
        appending = text.appendChunk([{ executionId, threadId, turnId, sequence: 1, text: "Fresh attempt" }]);
        release.resolve();
        await importing;
        expect(await resetting).toBe(true);
        await appending;
        expect(text.restore(executionId)).toBe("Fresh attempt");
        expect(NodeFS.existsSync(journalFile(executionId))).toBe(false);
      } finally {
        release.resolve();
        await Promise.allSettled([importing, resetting, appending]);
      }
    });

    it("serves another Thread's RPC and scoped push before a blocked journal read is released", async () => {
      parents.start(start);
      startDatabase.run("INSERT INTO threads (id,workspace_id,title,branch,provider) VALUES (?,?,?,?,?)",
        ["thread-2", "workspace-1", "Unrelated", "main", "codex"]);
      plant(executionId, 1, "Held journal");
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const open = NodeFSPromises.open;
      vi.spyOn(NodeFSPromises, "open").mockImplementationOnce(async (...args) => {
        entered.resolve();
        await release.promise;
        return open(...args);
      });
      const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await NodeEvents.once(server, "listening");
      const address = server.address();
      if (typeof address === "string" || !address) throw new Error("WebSocket fixture did not bind");
      const connection = NodeEvents.once(server, "connection");
      const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
      const [[socket]] = await Promise.all([connection, NodeEvents.once(client, "open")]);
      addClient(socket);
      subscribeClientToThread(socket, "thread-2");
      const importing = text.importRecoveryJournals();
      let finished = false;
      const completion = importing.then(() => { finished = true; });
      try {
        expect(await Promise.race([entered.promise.then(() => "pending read"), completion.then(() => "finished import")]))
          .toBe("pending read");
        const response = await routeMessage(JSON.stringify({ id: "unrelated", method: "thread.listAll", params: {} }),
          { threadRepo: new ThreadRepo(reader, writer) } as RouterDeps);
        expect(response).toMatchObject({ id: "unrelated", result: expect.arrayContaining([
          expect.objectContaining({ id: "thread-2", title: "Unrelated" }),
        ]) });
        await new MessageRepo(reader, writer).create("thread-2", "user", "Still responsive", 1);
        const pushed = NodeEvents.once(client, "message");
        broadcast("subagents.changed", { threadId: "thread-2", epoch: "journal-test", revision: 1 });
        const [frame] = await pushed;
        expect(JSON.parse(frame.toString())).toEqual({ type: "push", channel: "subagents.changed",
          data: { threadId: "thread-2", epoch: "journal-test", revision: 1 } });
        expect(finished).toBe(false);
        expect(text.restore(executionId)).toBe("");
      } finally {
        release.resolve();
        await completion;
        removeClient(socket);
        client.terminate();
        socket.terminate();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      expect(text.restore(executionId)).toBe("Held journal");
    });

    it("bounds operations waiting behind a journal read and admits work again after they drain", async () => {
      parents.start(start);
      plant(executionId, 1, "Prefix");
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const open = NodeFSPromises.open;
      vi.spyOn(NodeFSPromises, "open").mockImplementationOnce(async (...args) => {
        entered.resolve();
        await release.promise;
        return open(...args);
      });
      const importing = text.importRecoveryJournals();
      const pending: Promise<unknown>[] = [importing];
      try {
        await entered.promise;
        for (let index = 1; index < DATABASE_WRITER_MAX_PENDING; index += 1) {
          pending.push(text.appendChunk([{ executionId, threadId, turnId, sequence: index + 1, text: "." }]));
        }
        const rejected = text.resetForRetry(executionId).then(() => "accepted", (error: unknown) => error);
        const unrelated = new MessageRepo(reader, writer).create(threadId, "user", "Admission probe", 2);
        expect(await Promise.race([rejected, unrelated.then(() => "still pending")])).toBeInstanceOf(DatabaseWriterAdmissionFull);
        release.resolve();
        await Promise.all(pending);
        expect(text.restore(executionId)).toBe("Prefix" + ".".repeat(DATABASE_WRITER_MAX_PENDING - 1));
        expect(await text.resetForRetry(executionId)).toBe(true);
        expect(text.restore(executionId)).toBe("");
      } finally {
        release.resolve();
        await Promise.allSettled(pending);
      }
    });

    it("preserves journals through disk read and deletion failures for the next service instance", async () => {
      parents.start(start);
      plant(executionId, 1, "Disk survivor");
      const original = NodeFS.readFileSync(journalFile(executionId), "utf8");
      vi.spyOn(NodeFSPromises, "open").mockRejectedValueOnce(Object.assign(new Error("disk read failed"), { code: "EIO" }));
      await expect(text.importRecoveryJournals()).rejects.toMatchObject({ code: "EIO" });
      expect(NodeFS.readFileSync(journalFile(executionId), "utf8")).toBe(original);
      text = new ParentAssistantTextCheckpointService(reader, writer);
      await text.importRecoveryJournals();
      await canonical.interruptUnfinishedExecution({ threadId, turnId, executionId,
        reason: "Process lost", cause: "app_closed", recoveryIncidentId: "incident-disk", endedAt: NOW });
      vi.spyOn(NodeFSPromises, "unlink").mockRejectedValueOnce(Object.assign(new Error("disk delete failed"), { code: "EACCES" }));
      await expect(text.retire(executionId)).rejects.toMatchObject({ code: "EACCES" });
      expect(NodeFS.readFileSync(journalFile(executionId), "utf8")).toBe(original);
      expect(canonical.loadTerminalProjection(turnId).message).toMatchObject({ content: "Disk survivor", outcome: "interrupted" });
      text = new ParentAssistantTextCheckpointService(reader, writer);
      await text.retireTerminalCheckpoints();
      expect(NodeFS.existsSync(journalFile(executionId))).toBe(false);
      expect(canonical.loadTerminalProjection(turnId).message).toMatchObject({ content: "Disk survivor", outcome: "interrupted" });
    });

    it("refuses oversized journals without importing or deleting their text", async () => {
      parents.start(start);
      plant(executionId, 1, "Bounded");
      NodeFS.truncateSync(journalFile(executionId), PARENT_ASSISTANT_TEXT_RECOVERY_JOURNAL_MAX_BYTES + 1);
      await expect(text.importRecoveryJournals()).rejects.toThrow(/bound/);
      expect(text.restore(executionId)).toBe("");
      expect(NodeFS.statSync(journalFile(executionId)).size).toBe(PARENT_ASSISTANT_TEXT_RECOVERY_JOURNAL_MAX_BYTES + 1);
    });

    it("refuses a journal that grows after stat and recovers its complete records on the next read", async () => {
      parents.start(start);
      plant(executionId, 1, "Before ");
      const open = NodeFSPromises.open;
      vi.spyOn(NodeFSPromises, "open").mockImplementationOnce(async (...args) => {
        const file = await open(...args);
        const stat = file.stat.bind(file);
        vi.spyOn(file, "stat").mockImplementationOnce(async () => {
          const result = await stat();
          plant(executionId, 2, "after.");
          return result;
        });
        return file;
      });

      await expect(text.importRecoveryJournals()).rejects.toThrow(/grew/);
      expect(text.restore(executionId)).toBe("");
      expect(NodeFS.existsSync(journalFile(executionId))).toBe(true);
      await text.importRecoveryJournals();
      expect(text.restore(executionId)).toBe("Before after.");
      expect(NodeFS.existsSync(journalFile(executionId))).toBe(true);
    });

    it("propagates a failed directory scan and recovers the untouched journal on the next scan", async () => {
      parents.start(start);
      plant(executionId, 1, "Scan survivor");
      vi.spyOn(NodeFSPromises, "readdir").mockRejectedValueOnce(Object.assign(new Error("disk scan failed"), { code: "EIO" }));
      await expect(text.importRecoveryJournals()).rejects.toMatchObject({ code: "EIO" });
      expect(text.restore(executionId)).toBe("");
      expect(NodeFS.existsSync(journalFile(executionId))).toBe(true);
      await text.importRecoveryJournals();
      expect(text.restore(executionId)).toBe("Scan survivor");
    });

    it("keeps the journal and imports its committed prefix once when a later record is rejected", async () => {
      parents.start(start);
      plant(executionId, 1, "first");
      plant(executionId, 3, "after a gap");

      await expect(text.importRecoveryJournals()).rejects.toThrow("expected 2, received 3");
      await expect(text.importRecoveryJournals()).rejects.toThrow("expected 2, received 3");

      expect(text.restore(executionId)).toBe("first");
      expect(text.restoreChunks(executionId)).toHaveLength(1);
      expect(NodeFS.existsSync(journalFile(executionId))).toBe(true);
    });

    it("imports nothing from a journal whose final record is incomplete", async () => {
      parents.start(start);
      plant(executionId, 1, "complete");
      NodeFS.appendFileSync(journalFile(executionId), "{\"version\":1");

      await expect(text.importRecoveryJournals()).rejects.toThrow("incomplete final record");

      expect(text.restore(executionId)).toBe("");
      expect(NodeFS.existsSync(journalFile(executionId))).toBe(true);
    });
  });

  it("materializes existing conversation rows through writer checkpoints and groups child publications", async () => {
    const messages = new MessageRepo(reader, writer);
    await messages.create(threadId, "user", "Legacy question", 1);
    await messages.create(threadId, "assistant", "Legacy answer", 2);
    expect((await new LegacyConversationMigration(writer).runToCompletion()).completed).toBe(true);
    await new ConversationDisplayMaterializer(writer).runToCompletion();
    expect(canonical.loadConversationProjection(threadId, 10).messages.map((message) => message.content))
      .toEqual(["Legacy question", "Legacy answer"]);
    parents.start({ ...start, userMessage: { kind: "create", content: "New question", sequence: 3 } });
    published = [];
    await canonical.startCodexChildDelegation({ parentThreadId: threadId, parentTurnId: turnId,
      parentExecutionId: executionId, parentItemId: "toolCall:spawn", receiverThreadIds: ["native-child"], providerIdentities: [] });
    await canonical.bindCodexChildIdentity({ parentThreadId: threadId, parentTurnId: turnId,
      parentExecutionId: executionId, parentItemId: "toolCall:spawn", nativeThreadId: "native-child" });
    await canonical.startCodexChildTurn({ parentThreadId: threadId, parentTurnId: turnId,
      parentExecutionId: executionId, parentItemId: "toolCall:spawn", nativeThreadId: "native-child", nativeTurnId: "native-turn" });
    expect(published.flat().some((event) => event.routing.threadId !== threadId)).toBe(true);
    for (const group of published) {
      expect(new Set(group.map((event) => event.routing.threadId)).size).toBe(1);
      expect(group.length).toBeLessThanOrEqual(64);
    }
  });
});
