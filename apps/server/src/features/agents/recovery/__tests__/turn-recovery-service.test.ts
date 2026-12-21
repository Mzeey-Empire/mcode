import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { diag, parseDiagLine, threadRecordingFileId } from "@mcode/shared/diagnostics";
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_AGENT_EVENT_BATCH_MAX } from "@mcode/contracts/ws/channels";
import { agentStorageTestWriter, closeAgentStorageTestDatabases, openAgentStorageTestDatabase } from "../../__tests__/agent-storage-fixture.js";
import { MessageRepo } from "../../conversation/persistence/message-repo.js";
import { MessageStore } from "../../conversation/persistence/message-store.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import {
  CanonicalAgentStore,
  type CanonicalAgentEventPublisher,
} from "../../canonical/canonical-agent-store.js";
import { CanonicalAgentBoundary } from "../../canonical/canonical-agent-boundary.js";
import { CanonicalAgentWriterClient } from "../../canonical/canonical-agent-writer-client.js";
import { ParentAssistantTextCheckpointService } from "../../turns/parent-assistant-text-checkpoint-service.js";
import { NarrativeStore } from "../../conversation/narrative/narrative-store.js";
import { ToolCallRecordRepo } from "../../tools/persistence/tool-call-record-repo.js";
import { ThoughtSegmentRepo } from "../../conversation/narrative/persistence/thought-segment-repo.js";
import { HookExecutionRepo } from "../../events/persistence/hook-execution-repo.js";
import { TurnRecoveryService } from "../turn-recovery-service.js";
import { deriveTurnAssistantMessageId } from "../../turns/turn-assistant-message-id.js";
import { AttachmentService } from "../../../attachments/storage/attachment-service.js";
import type { SendMessageCommand } from "../../orchestration/agent-service.js";
import { ThreadStartupRepo } from "../../../thread-startup/persistence/thread-startup-repo.js";
import { turnRecoveryErrorCode } from "../turn-recovery-error.js";
import { HandoffStorage } from "../../../handoff/persistence/handoff-storage.js";
import { notifyCommittedCanonicalEvents } from "../../canonical/committed-canonical-events.js";
import { chooseResumePath, continuationPrompt } from "../turn-resume.js";
import type { CanonicalAgentEventEnvelope } from "@mcode/contracts/compat/agent-model";
import type { PreviewAnnotationBundle } from "@mcode/contracts/models/browser-preview";
import type { ProviderId } from "@mcode/contracts/models/settings";
import type { ThreadStartup } from "@mcode/contracts/thread-startup";

const NOW = "2026-08-10T09:00:00.000Z";
const RESUME_CONTINUATION_PROMPT = continuationPrompt(null);
const THREAD_ID = "00000000-0000-4000-8000-000000000021";
const TURN_ID = "turn-recovery";
const EXECUTION_ID = "00000000-0000-4000-8000-000000000015";
// What closes the fenced handoff before the wire's own text, as the provider switch delivers it.
const HANDOFF_FENCE_TAIL = "The user's new message follows.\n\n";

describe("TurnRecoveryService", () => {
  let db: Database;
  let sink: CanonicalAgentStore;
  let runtimeSink: CanonicalAgentBoundary;
  let threadRepo: ThreadRepo;
  let messageRepo: MessageStore;
  let defaultCheckpoints: ParentAssistantTextCheckpointService;
  let narrativeStore: NarrativeStore;
  let startupRepo: ThreadStartupRepo;
  let published: ReturnType<typeof vi.fn<CanonicalAgentEventPublisher>>;

  beforeEach(() => {
    db = openAgentStorageTestDatabase();
    const writer = agentStorageTestWriter(db);
    db.prepare(
      "INSERT INTO workspaces (id, name, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run("workspace-recovery", "Workspace", "C:/workspace", NOW, NOW);
    db.prepare(
      "INSERT INTO threads (id, workspace_id, title, branch, provider, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(THREAD_ID, "workspace-recovery", "Recovery", "main", "codex", "active", NOW, NOW);
    // Real commits publish here, so forwarding them reaches committed-event observers the way production does.
    published = vi.fn<CanonicalAgentEventPublisher>((events) => notifyCommittedCanonicalEvents(events));
    sink = new CanonicalAgentStore(db, published);
    runtimeSink = new CanonicalAgentBoundary(db, writer, new CanonicalAgentWriterClient(writer), published);
    threadRepo = new ThreadRepo(db, writer);
    startupRepo = new ThreadStartupRepo(db, writer);
    messageRepo = new MessageStore(db);
    defaultCheckpoints = new ParentAssistantTextCheckpointService(db, writer);
    narrativeStore = new NarrativeStore(
      new MessageRepo(db, writer),
      new ToolCallRecordRepo(db, writer),
      new ThoughtSegmentRepo(db, writer),
      new HookExecutionRepo(db, writer),
    );
    sink.startParentTurn({
      thread: {
        id: THREAD_ID,
        workspaceId: "workspace-recovery",
        providerId: "codex",
        createdAt: NOW,
      },
      turnId: TURN_ID,
      executionId: EXECUTION_ID,
      permissionMode: "supervised",
      providerIdentities: [{
        providerId: "codex",
        scope: "thread",
        value: "native-cursor-15",
        provenance: "native",
      }],
      projectUserMessage: () => messageRepo.create(THREAD_ID, "user", "repeat only when asked", 1),
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await closeAgentStorageTestDatabases();
  });

  describe("turn recovery actions", () => {
    let service: TurnRecoveryService;
    let attachments: AttachmentService;
    let handoffs: HandoffStorage;
    let handoffDir: string;
    // Codex's inline ceiling (14000) is tighter than this declared cap, so the ceiling is what bounds a seeded input.
    let inputCap = 100_000;
    let claudeInputCap = 100_000;

    beforeEach(() => {
      vi.stubEnv("MCODE_DATA_DIR", NodePath.dirname(db.filename));
      attachments = new AttachmentService();
      handoffDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "recovery-handoff-"));
      handoffs = HandoffStorage.forTesting({ mcodeDirFn: () => handoffDir });
      inputCap = 100_000;
      claudeInputCap = 100_000;
      service = new TurnRecoveryService(runtimeSink, threadRepo, attachments, defaultCheckpoints, startupRepo,
        messageRepo, providerRegistry(true), new ToolCallRecordRepo(db, agentStorageTestWriter(db)), handoffs);
    });

    afterEach(() => {
      NodeFS.rmSync(handoffDir, { recursive: true, force: true });
    });

    function providerRegistry(supportsSessionResume: boolean) {
      const provider = {
        id: "codex" as const,
        get maxInputCharactersPerTurn() { return inputCap; },
        descriptor: { capabilities: [
          { name: "session-resume", support: supportsSessionResume ? "supported" : "unsupported" },
        ] },
      };
      const claude = {
        id: "claude" as const,
        get maxInputCharactersPerTurn() { return claudeInputCap; },
        descriptor: provider.descriptor,
      };
      return {
        resolve: (id: ProviderId) => id === "claude" ? claude : provider,
        resolveAll: () => [provider, claude],
        shutdown: async () => {},
      };
    }

    function failTurn(turnId = TURN_ID): void {
      const turn = sink.loadTurn(turnId);
      if (!turn?.executionId) throw new Error("Test turn missing");
      sink.finishParentTurn({ threadId: THREAD_ID, turnId, executionId: turn.executionId,
        providerId: "codex", providerIdentities: [], outcome: "errored", error: "Invalid model",
        ending: { failure: { kind: "fatal", provider: "codex", message: "Invalid model" } },
        projectTurn: () => ({ message: null, narrative: [] }) });
    }

    it("records the persisted startup interruption incident and stays silent on a clean restart", async () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turn-recovered-"));
      diag.configure({ dir, enabled: true });
      try {
        expect(await service.reconcileOnStartup()).toEqual({ interrupted: [EXECUTION_ID] });
        expect(await service.reconcileOnStartup()).toEqual({ interrupted: [] });
        const incident = db.query<{ id: string }, [string]>(
          "SELECT recovery_incident_id AS id FROM canonical_agent_ingest_checkpoints WHERE execution_id = ?",
        ).get(EXECUTION_ID);
        expect(incident?.id).toEqual(expect.any(String));
        diag.flushSync();
        const rows = NodeFS.readFileSync(NodePath.join(dir, "t", `${threadRecordingFileId(THREAD_ID, diag.runId)}.jsonl`), "utf8").split("\n").map(parseDiagLine);
        expect(rows.filter((row) => row?.ch === "turn.recovered").map((row) => row?.d)).toEqual([{
          turn: TURN_ID, execution: EXECUTION_ID, incident: incident?.id, cause: "app_closed",
          reason: "The provider could not prove that this execution was still active after restart.",
        }]);
      } finally {
        diag.configure({ enabled: false });
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    });

    async function admit(command: SendMessageCommand): Promise<void> {
      if (!command.sourceTurnId) throw new Error("Retry must assign its returned turn identity");
      // Real admission runs the guard once the thread is reserved, before the turn commits.
      command.admissionGuard?.();
      const persisted = await attachments.persist(THREAD_ID, command.attachments ?? []);
      sink.startParentTurn({
        thread: { id: THREAD_ID, workspaceId: "workspace-recovery", providerId: "codex", createdAt: NOW },
        turnId: command.sourceTurnId, executionId: NodeCrypto.randomUUID(),
        permissionMode: "supervised", providerIdentities: [], retryOfExecutionId: command.retryOfExecutionId,
        projectUserMessage: () => {
          if (command.persistedUserMessage) {
            const existing = messageRepo.findByIdInThread(THREAD_ID, command.persistedUserMessage.id);
            if (!existing) throw new Error("Reused test message missing");
            return existing;
          }
          return new MessageStore(db).create(THREAD_ID, "user", command.content,
            messageRepo.listByThread(THREAD_ID, 100).messages.length + 1, persisted.stored,
            command.replyToMessageId, command.quotedText, undefined, command.internalUserMessage,
            command.mentions, command.previewAnnotations);
        },
      });
    }

    const rejectDispatch = async (): Promise<void> => { throw new Error("Rejected retry dispatched a turn"); };

    it.each([
      { threadId: "other-thread", turnId: TURN_ID },
      { threadId: THREAD_ID, turnId: "missing-turn" },
    ])("rejects a missing or foreign turn %j", async (input) => {
      await expect(service.retryErroredTurn(input, rejectDispatch)).rejects.toMatchObject({ code: "TURN_RECOVERY_NOT_FOUND" });
    });

    it.each(["completed", "cancelled", "interrupted"] as const)("rejects a %s turn", async (outcome) => {
      sink.finishParentTurn({ threadId: THREAD_ID, turnId: TURN_ID, executionId: EXECUTION_ID,
        providerId: "codex", providerIdentities: [], outcome, projectTurn: () => ({ message: null, narrative: [] }) });
      await expect(service.retryErroredTurn({ threadId: THREAD_ID, turnId: TURN_ID }, rejectDispatch))
        .rejects.toMatchObject({ code: "TURN_RECOVERY_NOT_ERRORED" });
    });

    it("rejects a thread with a running turn", async () => {
      await expect(service.retryErroredTurn({ threadId: THREAD_ID, turnId: TURN_ID }, rejectDispatch))
        .rejects.toMatchObject({ code: "TURN_RECOVERY_RUNNING" });
    });

    it("rejects a missing accepted user message without consuming the attempt", async () => {
      failTurn();
      db.prepare("DELETE FROM canonical_agent_items WHERE turn_id = ? AND kind = 'message'").run(TURN_ID);
      await expect(service.retryErroredTurn({ threadId: THREAD_ID, turnId: TURN_ID }, rejectDispatch))
        .rejects.toMatchObject({ code: "TURN_RECOVERY_INPUT_MISSING" });
      expect(sink.loadCheckpoint(EXECUTION_ID)?.phase).toBe("errored");
    });

    it("does not return an attempt identity when dispatch was handled without admission", async () => {
      failTurn();
      await expect(service.retryErroredTurn({ threadId: THREAD_ID, turnId: TURN_ID }, async () => {}))
        .rejects.toMatchObject({ code: "TURN_RECOVERY_NOT_ADMITTED" });
      expect(sink.loadCheckpoint(EXECUTION_ID)?.phase).toBe("errored");
    });

    async function addStartup(state: ThreadStartup["state"]): Promise<void> {
      await startupRepo.insert({ startupId: "00000000-0000-4000-8000-000000000020", failureSeenAt: null,
        workspaceId: "workspace-recovery", threadId: THREAD_ID, kind: "direct", state,
        phase: state === "completed" ? "agent" : "thread",
        steps: [
          { phase: "thread", state, ...(state !== "pending" ? { startedAt: NOW } : {}),
            ...(!["pending", "running"].includes(state) ? { endedAt: NOW } : {}) },
          { phase: "agent", state: state === "completed" ? "completed" : "pending",
            ...(state === "completed" ? { startedAt: NOW, endedAt: NOW } : {}) },
        ],
        ...(state === "blocked" ? { block: { code: "test-block", message: "Needs a decision", actions: ["retry"] } } : {}),
        ...(state === "failed" ? { error: { code: "test-failure", message: "Startup failed", retryable: true } } : {}),
        transcript: [], cancellation: state === "cancelled" ? "requested" : "none", revision: 1, createdAt: NOW, updatedAt: NOW });
    }

    it.each(["pending", "running", "blocked"] as const)("rejects a %s startup", async (state) => {
      failTurn();
      await addStartup(state);
      await expect(service.retryErroredTurn({ threadId: THREAD_ID, turnId: TURN_ID }, rejectDispatch))
        .rejects.toMatchObject({ code: "TURN_RECOVERY_STARTUP_ACTIVE" });
    });

    it.each(["completed", "failed", "cancelled", "interrupted"] as const)("allows a terminal %s startup", async (state) => {
      failTurn();
      await addStartup(state);
      const result = await service.retryErroredTurn({ threadId: THREAD_ID, turnId: TURN_ID }, admit);
      expect(sink.loadTurn(result.turnId)).toMatchObject({ status: "Running", attemptOf: TURN_ID });
    });

    it("attaches a retry to the turn's existing user row, with its attachments, when asked to reuse it", async () => {
      failTurn();
      const original = sink.loadUserMessage(TURN_ID);
      if (!original) throw new Error("Accepted test message missing");
      const storedDir = NodePath.join(NodePath.dirname(db.filename), "attachments", THREAD_ID);
      NodeFS.mkdirSync(storedDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(storedDir, "source-file.txt"), "original bytes");
      const stored = [{ id: "source-file", name: "input.txt", mimeType: "text/plain", sizeBytes: 14 }];
      db.prepare("UPDATE messages SET attachments = ? WHERE id = ?").run(JSON.stringify(stored), original.id);
      db.prepare("UPDATE canonical_agent_items SET payload_json = json_set(payload_json, '$.message', json(?)) WHERE turn_id = ? AND kind = 'message'")
        .run(JSON.stringify({ ...original, attachments: stored }), TURN_ID);
      let dispatched: SendMessageCommand | undefined;

      await service.retryErroredTurn({ threadId: THREAD_ID, turnId: TURN_ID }, async (command) => {
        dispatched = command;
        await admit(command);
      }, { reuseUserMessage: true });

      expect(dispatched?.persistedUserMessage).toMatchObject({
        id: original.id,
        sequence: original.sequence,
        attachments: stored,
        persistedAttachments: [expect.objectContaining({ id: "source-file", name: "input.txt" })],
      });
      expect(dispatched?.attachments).toEqual([]);
    });

    it("rejects an older attempt even after its timestamp is updated", async () => {
      failTurn();
      await admit({ threadId: THREAD_ID, sourceTurnId: "later-turn", content: "another request" });
      failTurn("later-turn");
      db.prepare("UPDATE canonical_agent_turns SET updated_at = ? WHERE id = ?")
        .run("2099-01-01T00:00:00.000Z", TURN_ID);
      await expect(service.retryErroredTurn({ threadId: THREAD_ID, turnId: TURN_ID }, rejectDispatch))
        .rejects.toMatchObject({ code: "TURN_RECOVERY_NOT_LATEST" });
    });

    it.each([undefined, "replacement-model"])("preserves accepted input and session while selecting model %s", async (model) => {
      const original = sink.loadUserMessage(TURN_ID);
      if (!original) throw new Error("Accepted test message missing");
      const storedDir = NodePath.join(NodePath.dirname(db.filename), "attachments", THREAD_ID);
      NodeFS.mkdirSync(storedDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(storedDir, "source-file.txt"), "original bytes");
      const annotation: PreviewAnnotationBundle = { schemaVersion: 1, annotations: [{
        kind: "diff", id: "00000000-0000-4000-8000-000000000022", displayNumber: 1,
        filePath: "file.ts", side: "right", line: 2, lineContent: "const value = 1;", note: "Fix this",
      }] };
      const mentions = [{ id: "mention-file", kind: "file", path: "file.ts", label: "file.ts", range: { start: 0, end: 7 } }];
      db.prepare("UPDATE messages SET attachments = ?, reply_to_message_id = ?, quoted_text = ?, mentions = ?, preview_annotations = ? WHERE id = ?")
        .run(JSON.stringify([{ id: "source-file", name: "input.txt", mimeType: "text/plain", sizeBytes: 14 }]),
          original.id, "quoted input", JSON.stringify(mentions), JSON.stringify(annotation), original.id);
      db.prepare("UPDATE canonical_agent_items SET payload_json = json_set(payload_json, '$.message', json(?)) WHERE turn_id = ? AND kind = 'message'")
        .run(JSON.stringify({ ...original,
          attachments: [{ id: "source-file", name: "input.txt", mimeType: "text/plain", sizeBytes: 14 }],
          reply_to_message_id: original.id, quoted_text: "quoted input", mentions, previewAnnotations: annotation,
        }), TURN_ID);
      db.prepare("UPDATE threads SET model = ?, sdk_session_id = ? WHERE id = ?").run("original-model", "existing-session", THREAD_ID);
      const partial = messageRepo.createAssistantIdempotent({ id: "partial-answer", threadId: THREAD_ID,
        content: "Work before failure", sequence: 2, isInternal: true });
      sink.finishParentTurn({ threadId: THREAD_ID, turnId: TURN_ID, executionId: EXECUTION_ID,
        providerId: "codex", providerIdentities: [], outcome: "errored", error: "Invalid model",
        ending: { failure: { kind: "fatal", provider: "codex", message: "Invalid model" } },
        projectTurn: () => ({ message: partial, narrative: [] }) });
      const failed = sink.loadTurn(TURN_ID);
      const accepted = sink.loadUserMessage(TURN_ID);
      const result = await service.retryErroredTurn({ threadId: THREAD_ID, turnId: TURN_ID, model }, async (command) => {
        expect(command.model).toBe(model ?? "original-model");
        expect(Object.hasOwn(command, "forceFreshSession")).toBe(false);
        expect(command.retryOfExecutionId).toBe(EXECUTION_ID);
        await admit(command);
      });
      const retryMessage = sink.loadUserMessage(result.turnId);
      expect(retryMessage).toMatchObject({ content: "repeat only when asked", reply_to_message_id: original.id,
        quoted_text: "quoted input", mentions, previewAnnotations: { schemaVersion: 2, pages: [], annotations: annotation.annotations } });
      expect(retryMessage?.attachments?.map(({ name, mimeType, sizeBytes }) => ({ name, mimeType, sizeBytes })))
        .toEqual([{ name: "input.txt", mimeType: "text/plain", sizeBytes: 14 }]);
      const retryFile = (await attachments.prepareRetryAttachments(THREAD_ID, retryMessage?.attachments ?? []))[0];
      if (!retryFile) throw new Error("Retry attachment missing");
      expect(NodeFS.readFileSync(retryFile.sourcePath, "utf8")).toBe("original bytes");
      expect(sink.loadTurn(result.turnId)).toMatchObject({ status: "Running", attemptOf: TURN_ID });
      const reloaded = new CanonicalAgentStore(db, published);
      expect(reloaded.loadTurn(TURN_ID)).toEqual(failed);
      expect(reloaded.loadUserMessage(TURN_ID)).toEqual(accepted);
      expect(reloaded.loadTerminalProjection(TURN_ID).message).toMatchObject({ id: "partial-answer", content: "Work before failure" });
      expect(reloaded.loadTurn(TURN_ID)?.ending).toEqual({ outcome: "errored",
        failure: { kind: "fatal", provider: "codex", message: "Invalid model" } });
      expect(threadRepo.findById(THREAD_ID)?.sdk_session_id).toBe("existing-session");
    });

    it("retries a failed turn that the live semantic writer finalized", async () => {
      failTurn();
      // A live provider ending checkpoints phase 'finalized' and keeps the outcome separately.
      db.prepare("UPDATE canonical_agent_ingest_checkpoints SET phase = 'finalized' WHERE execution_id = ?").run(EXECUTION_ID);

      const result = await service.retryErroredTurn({ threadId: THREAD_ID, turnId: TURN_ID }, admit);

      expect(sink.loadTurn(result.turnId)).toMatchObject({ status: "Running", attemptOf: TURN_ID });
      expect(sink.loadCheckpoint(EXECUTION_ID)?.phase).toBe("retried");
    });

    it("keeps retry chains flat and rejects a second retry of each consumed attempt", async () => {
      failTurn();
      const first = await service.retryErroredTurn({ threadId: THREAD_ID, turnId: TURN_ID }, admit);
      await expect(service.retryErroredTurn({ threadId: THREAD_ID, turnId: TURN_ID }, rejectDispatch))
        .rejects.toMatchObject({ code: "TURN_RECOVERY_CONFLICT" });
      failTurn(first.turnId);
      const second = await service.retryErroredTurn({ threadId: THREAD_ID, turnId: first.turnId }, admit);
      expect(sink.loadTurn(second.turnId)?.attemptOf).toBe("turn-recovery");
      expect(sink.loadTurn(first.turnId)).toMatchObject({ status: "Errored", attemptOf: "turn-recovery" });
      expect(sink.loadTurn(TURN_ID)).toMatchObject({ status: "Errored", attemptOf: null });
      await expect(service.retryErroredTurn({ threadId: THREAD_ID, turnId: first.turnId }, rejectDispatch))
        .rejects.toMatchObject({ code: "TURN_RECOVERY_CONFLICT" });
    });

    it("returns a conflict from the transactional consume when two retries pass the initial checks", async () => {
      failTurn();
      let arrivals = 0;
      let release!: () => void;
      const ready = new Promise<void>((resolve) => { release = resolve; });
      const dispatch = async (command: SendMessageCommand): Promise<void> => {
        arrivals += 1;
        if (arrivals === 2) release();
        await ready;
        await admit(command);
      };
      const results = await Promise.allSettled([
        service.retryErroredTurn({ threadId: THREAD_ID, turnId: TURN_ID }, dispatch),
        service.retryErroredTurn({ threadId: THREAD_ID, turnId: TURN_ID }, dispatch),
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const rejected = results.find((result) => result.status === "rejected");
      if (rejected?.status !== "rejected") throw new Error("Concurrent retry did not conflict");
      expect(turnRecoveryErrorCode(rejected.reason)).toBe("TURN_RECOVERY_CONFLICT");
      expect(messageRepo.listByThread(THREAD_ID, 100).messages).toHaveLength(2);
      expect(sink.loadTurn(TURN_ID)?.ending).toEqual({ outcome: "errored",
        failure: { kind: "fatal", provider: "codex", message: "Invalid model" } });
    });
    it("leaves history to the caller when a retry runs on a fresh session, so a switch's handoff is not doubled", async () => {
      failTurn();
      const commands: SendMessageCommand[] = [];
      await service.retryErroredTurn({ threadId: THREAD_ID, turnId: TURN_ID }, async (command) => {
        commands.push({ ...command, forceFreshSession: true });
        await admit(command);
      }, { reuseUserMessage: true });
      expect(commands).toHaveLength(1);
      expect(commands[0]).toMatchObject({ content: "repeat only when asked", forceFreshSession: true });
      expect(commands[0]!.providerWireOverride).toBeUndefined();
      expect(await handoffs.readLatestHandoffAudit(THREAD_ID)).toBeNull();
    });

    describe("resumeTurn", () => {
      const UNAVAILABLE = { kind: "fatal", provider: "codex", message: "Session gone", code: "session_resume_unavailable" } as const;

      function interruptTurn(turnId = TURN_ID): void {
        const turn = sink.loadTurn(turnId);
        if (!turn?.executionId) throw new Error("Test turn missing");
        sink.finishParentTurn({ threadId: THREAD_ID, turnId, executionId: turn.executionId,
          providerId: "codex", providerIdentities: [], outcome: "interrupted",
          projectTurn: () => ({ message: null, narrative: [] }) });
      }

      function errorAttempt(turnId: string, failure: { kind: "fatal"; provider: "codex"; message: string; code?: string }): void {
        const turn = sink.loadTurn(turnId);
        if (!turn?.executionId) throw new Error("Attempt missing");
        sink.finishParentTurn({ threadId: THREAD_ID, turnId, executionId: turn.executionId,
          providerId: "codex", providerIdentities: [], outcome: "errored", error: failure.message,
          ending: { failure }, projectTurn: () => ({ message: null, narrative: [] }) });
      }

      function providerStarted(turnId: string): CanonicalAgentEventEnvelope {
        const executionId = sink.loadTurn(turnId)?.executionId;
        if (!executionId) throw new Error("Attempt missing");
        return { eventId: `${executionId}:provider-started`, routing: { threadId: THREAD_ID, turnId, executionId },
          sourceProviderId: "codex", sourceIdentities: [], acceptedSequence: 1, durableRevision: 1,
          serverTimestamps: { acceptedAt: NOW }, payload: { type: "turn.provider-started", at: NOW } };
      }

      function sourceTurnId(command: SendMessageCommand): string {
        if (!command.sourceTurnId) throw new Error("Resume must assign its attempt identity");
        return command.sourceTurnId;
      }

      function withNativeSession(): void {
        db.prepare("UPDATE threads SET sdk_session_id = ? WHERE id = ?").run("native-session-1", THREAD_ID);
      }

      const resume = (dispatch: (command: SendMessageCommand) => Promise<void>) =>
        service.resumeTurn({ threadId: THREAD_ID, turnId: TURN_ID }, dispatch);

      it.each([false, true])("wakes a parent without retrying its execution (native %s)", async (native) => {
        interruptTurn();
        if (native) withNativeSession();
        const commands: SendMessageCommand[] = [];
        const result = await service.wakeParent({ threadId: THREAD_ID, anchorTurnId: TURN_ID }, async (command) => {
          commands.push(command);
          await admit(command);
          if (native) notifyCommittedCanonicalEvents([providerStarted(sourceTurnId(command))]);
        }, {});
        expect(commands).toHaveLength(1);
        expect(commands[0]).toMatchObject({ internalUserMessage: true,
          content: "Mcode restarted while you were working. Check where you left off, then continue. Anything you had running was stopped, including background subagents, background commands and dev servers, so start again whatever the task still needs." });
        expect(Object.hasOwn(commands[0]!, "retryOfExecutionId")).toBe(false);
        expect(sink.loadUserMessage(result.turnId)?.is_internal).toBe(true);
        expect(sink.loadCheckpoint(EXECUTION_ID)?.phase).toBe("interrupted");
      });

      it("seeds a woken parent with the reply its finished turn gave", async () => {
        const answer = messageRepo.createAssistantIdempotent({ id: "anchor-answer", threadId: THREAD_ID,
          content: "I started a reviewer in the background.", sequence: 2 });
        sink.finishParentTurn({ threadId: THREAD_ID, turnId: TURN_ID, executionId: EXECUTION_ID,
          providerId: "codex", providerIdentities: [], outcome: "completed", projectTurn: () => ({ message: answer, narrative: [] }) });
        const commands: SendMessageCommand[] = [];
        await service.wakeParent({ threadId: THREAD_ID, anchorTurnId: TURN_ID }, async (command) => {
          commands.push(command);
          await admit(command);
        }, {});
        expect(commands[0]?.providerWireOverride).toContain("repeat only when asked");
        expect(commands[0]?.providerWireOverride).toContain("I started a reviewer in the background.");
      });

      it("manually resumes app_closed with a hidden restart instruction", async () => {
        await service.reconcileOnStartup();
        const result = await resume(admit);
        expect(sink.loadUserMessage(result.turnId)).toMatchObject({
          is_internal: true,
          content: continuationPrompt({}),
        });
        expect(messageRepo.listByThread(THREAD_ID, 100).messages.filter((message) => message.role === "user" && !message.is_internal)
          .map((message) => message.content)).toEqual(["repeat only when asked"]);
      });

      it.each([
        { supportsSessionResume: true, sdkSessionId: "s", threadProvider: "codex", turnProvider: "codex", mode: "native-session" },
        { supportsSessionResume: false, sdkSessionId: "s", threadProvider: "codex", turnProvider: "codex", mode: "seeded-session" },
        { supportsSessionResume: true, sdkSessionId: null, threadProvider: "codex", turnProvider: "codex", mode: "seeded-session" },
        { supportsSessionResume: true, sdkSessionId: "", threadProvider: "codex", turnProvider: "codex", mode: "seeded-session" },
        { supportsSessionResume: true, sdkSessionId: "s", threadProvider: "claude", turnProvider: "codex", mode: "seeded-session" },
        { supportsSessionResume: true, sdkSessionId: "s", threadProvider: "codex", turnProvider: null, mode: "seeded-session" },
      ] as const)("chooses $mode for %j", ({ mode, ...input }) => {
        expect(chooseResumePath(input)).toBe(mode);
      });

      it("continues the native session with a hidden continuation and keeps the interrupted record", async () => {
        withNativeSession();
        interruptTurn();
        const interrupted = sink.loadTurn(TURN_ID);
        const accepted = sink.loadUserMessage(TURN_ID);
        const commands: SendMessageCommand[] = [];
        const result = await resume(async (command) => {
          commands.push(command);
          await admit(command);
          notifyCommittedCanonicalEvents([providerStarted(sourceTurnId(command))]);
        });
        expect(result.mode).toBe("native-session");
        expect(commands).toHaveLength(1);
        expect(commands[0]).toMatchObject({ content: RESUME_CONTINUATION_PROMPT, attachments: [], resumeRequired: true,
          internalUserMessage: true, retryOfExecutionId: EXECUTION_ID, sourceTurnId: result.turnId });
        expect(Object.hasOwn(commands[0]!, "forceFreshSession")).toBe(false);
        expect(sink.loadTurn(result.turnId)).toMatchObject({ status: "Running", attemptOf: TURN_ID });
        expect(sink.loadUserMessage(result.turnId)).toMatchObject({ content: RESUME_CONTINUATION_PROMPT, is_internal: true });
        expect(sink.loadTurn(TURN_ID)).toEqual(interrupted);
        expect(sink.loadUserMessage(TURN_ID)).toEqual(accepted);
        expect(sink.loadCheckpoint(EXECUTION_ID)?.phase).toBe("retried");
      });

      it("falls back to a seeded fresh session after the provider reports the native session gone", async () => {
        withNativeSession();
        interruptTurn();
        const commands: SendMessageCommand[] = [];
        const result = await resume(async (command) => {
          commands.push(command);
          await admit(command);
          if (commands.length > 1) return;
          errorAttempt(sourceTurnId(command), UNAVAILABLE);
          command.onRuntimeReleased?.();
        });
        expect(result.mode).toBe("seeded-session");
        expect(commands).toHaveLength(2);
        const [native, seeded] = commands;
        const nativeTurnId = sourceTurnId(native!);
        expect(result.turnId).toBe(seeded!.sourceTurnId);
        expect(seeded).toMatchObject({ content: RESUME_CONTINUATION_PROMPT, attachments: [], forceFreshSession: true,
          internalUserMessage: true, retryOfExecutionId: sink.loadTurn(nativeTurnId)?.executionId });
        expect(Object.hasOwn(seeded!, "resumeRequired")).toBe(false);
        expect(seeded!.providerWireOverride).toContain("repeat only when asked");
        expect(seeded!.providerWireOverride?.endsWith(`${HANDOFF_FENCE_TAIL}${RESUME_CONTINUATION_PROMPT}`)).toBe(true);
        expect(sink.loadTurn(nativeTurnId)).toMatchObject({ status: "Errored", attemptOf: TURN_ID });
        expect(sink.loadTurn(result.turnId)).toMatchObject({ status: "Running", attemptOf: TURN_ID });
        expect(sink.loadTurn(TURN_ID)?.status).toBe("Interrupted");
      });

      it("keeps the native attempt when it ends for any other reason", async () => {
        withNativeSession();
        interruptTurn();
        const commands: SendMessageCommand[] = [];
        const result = await resume(async (command) => {
          commands.push(command);
          await admit(command);
          errorAttempt(sourceTurnId(command), { kind: "fatal", provider: "codex", message: "Invalid model" });
          command.onRuntimeReleased?.();
        });
        expect(result).toEqual({ turnId: commands[0]!.sourceTurnId, mode: "native-session" });
        expect(commands).toHaveLength(1);
      });

      it("seeds a fresh session from the interrupted turn's input when no native session exists", async () => {
        messageRepo.createAssistantIdempotent({ id: "later-answer", threadId: THREAD_ID, content: "Partial work after the input", sequence: 2 });
        interruptTurn();
        const commands: SendMessageCommand[] = [];
        const result = await resume(async (command) => {
          commands.push(command);
          await admit(command);
        });
        expect(result.mode).toBe("seeded-session");
        expect(commands).toHaveLength(1);
        expect(commands[0]).toMatchObject({ forceFreshSession: true, retryOfExecutionId: EXECUTION_ID, internalUserMessage: true });
        expect(commands[0]!.providerWireOverride).toContain("repeat only when asked");
        expect(commands[0]!.providerWireOverride).not.toContain("Partial work after the input");
        expect(sink.loadTurn(result.turnId)).toMatchObject({ attemptOf: TURN_ID });
      });

      it("seeds when the thread switched providers since the interrupted turn", async () => {
        db.prepare("UPDATE threads SET provider = ?, sdk_session_id = ? WHERE id = ?").run("claude", "claude-session", THREAD_ID);
        interruptTurn();
        const commands: SendMessageCommand[] = [];
        const result = await resume(async (command) => {
          commands.push(command);
          await admit(command);
        });
        expect(result.mode).toBe("seeded-session");
        expect(commands[0]?.forceFreshSession).toBe(true);
      });

      it("fails instead of sending a fence that omits the interrupted turn's own request", async () => {
        db.prepare("UPDATE messages SET content = ? WHERE thread_id = ?").run("x".repeat(60_000), THREAD_ID);
        interruptTurn();
        const dispatch = vi.fn(rejectDispatch);
        await expect(resume(dispatch)).rejects.toMatchObject({ code: "handoff_budget_exhausted" });
        expect(dispatch).not.toHaveBeenCalled();
        expect(sink.loadTurn(TURN_ID)?.status).toBe("Interrupted");
        expect(await handoffs.readLatestHandoffAudit(THREAD_ID)).toBeNull();
      });

      it("fails a reseeded retry whose original request no longer fits", async () => {
        interruptTurn();
        const first = await resume(admit);
        errorAttempt(first.turnId, { kind: "fatal", provider: "codex", message: "Rate limited" });
        db.prepare("UPDATE messages SET content = ? WHERE thread_id = ? AND is_internal = 0").run("x".repeat(60_000), THREAD_ID);
        const dispatch = vi.fn(rejectDispatch);
        await expect(service.retryErroredTurn({ threadId: THREAD_ID, turnId: first.turnId }, dispatch))
          .rejects.toMatchObject({ code: "handoff_budget_exhausted" });
        expect(dispatch).not.toHaveBeenCalled();
      });

      it("trims history to Codex's inline ceiling even when the provider declares a larger cap", async () => {
        // Small enough for the declared 100000-character cap and the 16000-byte history budget, so only the
        // 14000-character ceiling forces it out.
        const turnId = interruptedSecondTurn("x".repeat(14_000));
        const wire = await resumeSeeded(turnId);
        expect(wire.length).toBeLessThanOrEqual(14_000);
        expect(wire).toContain("now rename the helper");
        expect(wire).toContain("Omitted message sequences: [2]");
      });

      it.each([
        { name: "rejects the command", dispatch: async () => { throw new Error("provider unavailable"); } },
        { name: "returns without admitting a turn", dispatch: async () => {} },
      ])("writes no recovery record when dispatch $name", async ({ dispatch }) => {
        const turnId = interruptedSecondTurn("first answer");
        await expect(service.resumeTurn({ threadId: THREAD_ID, turnId }, dispatch)).rejects.toThrow();
        expect(await handoffs.readLatestHandoffAudit(THREAD_ID)).toBeNull();
      });

      /** A completed first turn, then an interrupted second turn, so the thread has history to replay. */
      function interruptedSecondTurn(firstAnswer: string): string {
        const answer = messageRepo.createAssistantIdempotent({ id: "first-answer", threadId: THREAD_ID, content: firstAnswer, sequence: 2 });
        sink.finishParentTurn({ threadId: THREAD_ID, turnId: TURN_ID, executionId: EXECUTION_ID,
          providerId: "codex", providerIdentities: [], outcome: "completed", projectTurn: () => ({ message: answer, narrative: [] }) });
        const secondTurnId = "turn-second";
        sink.startParentTurn({
          thread: { id: THREAD_ID, workspaceId: "workspace-recovery", providerId: "codex", createdAt: NOW },
          turnId: secondTurnId, executionId: NodeCrypto.randomUUID(), permissionMode: "supervised", providerIdentities: [],
          projectUserMessage: () => messageRepo.create(THREAD_ID, "user", "now rename the helper", 3),
        });
        interruptTurn(secondTurnId);
        return secondTurnId;
      }

      async function resumeSeeded(turnId: string): Promise<string> {
        const commands: SendMessageCommand[] = [];
        await service.resumeTurn({ threadId: THREAD_ID, turnId }, async (command) => {
          commands.push(command);
          await admit(command);
        });
        return commands[0]?.providerWireOverride ?? "";
      }

      it("seeds the selected history inline within the target's input cap and names what it left out", async () => {
        const turnId = interruptedSecondTurn("big answer ".repeat(500));
        inputCap = 2_000;
        const wire = await resumeSeeded(turnId);
        expect(wire).toMatch(/^\[mcode-handoff:begin boundary=[0-9a-f]+\]\n/);
        expect(wire).toContain("repeat only when asked");
        expect(wire).toContain("now rename the helper");
        expect(wire).not.toContain("big answer");
        expect(wire).toContain("Omitted message sequences: [2]");
        expect(wire.endsWith(`${HANDOFF_FENCE_TAIL}${RESUME_CONTINUATION_PROMPT}`)).toBe(true);
        expect(wire.length).toBeLessThanOrEqual(inputCap);
      });

      it("fails with handoff_budget_exhausted instead of sending a truncated message when the preamble cannot fit", async () => {
        const turnId = interruptedSecondTurn("first answer");
        // A window this small leaves no history budget after the response reserve.
        db.prepare("UPDATE threads SET context_window = ? WHERE id = ?").run(10_000, THREAD_ID);
        const dispatch = vi.fn(rejectDispatch);
        await expect(service.resumeTurn({ threadId: THREAD_ID, turnId }, dispatch))
          .rejects.toMatchObject({ code: "handoff_budget_exhausted" });
        expect(dispatch).not.toHaveBeenCalled();
        expect(sink.loadTurn(turnId)?.status).toBe("Interrupted");
        expect(sink.loadCheckpoint(sink.loadTurn(turnId)!.executionId!)?.phase).not.toBe("retried");
        expect(await handoffs.readLatestHandoffAudit(THREAD_ID)).toBeNull();
      });

      it("records a recovery handoff listing the covered and omitted sequences", async () => {
        const turnId = interruptedSecondTurn("big answer ".repeat(500));
        inputCap = 2_000;
        const wire = await resumeSeeded(turnId);
        const record = await handoffs.readLatestHandoffAudit(THREAD_ID);
        expect(record).toContain("schemaVersion: 2");
        expect(record).toContain("kind: recovery");
        expect(record).toContain('fromProvider: "codex"');
        expect(record).toContain("coveredSequences: [1,3]");
        expect(record).toContain("omittedSequences: [2]");
        // The record holds the history exactly as the target received it.
        expect(wire).toContain(record!.slice(record!.indexOf("Handoff history")).trimEnd());
      });

      it("does not write a recovery record when the native session continues", async () => {
        withNativeSession();
        interruptTurn();
        await resume(async (command) => {
          await admit(command);
          notifyCommittedCanonicalEvents([providerStarted(sourceTurnId(command))]);
        });
        expect(await handoffs.readLatestHandoffAudit(THREAD_ID)).toBeNull();
      });

      it("answers native-session when the provider neither starts nor ends within the wait bound", async () => {
        withNativeSession();
        interruptTurn();
        let attemptId = "";
        const pending = resume(async (command) => {
          await admit(command);
          attemptId = sourceTurnId(command);
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        });
        try {
          await vi.waitFor(() => expect(attemptId).not.toBe(""));
          await vi.advanceTimersByTimeAsync(15_000);
          await expect(pending).resolves.toEqual({ turnId: attemptId, mode: "native-session" });
        } finally {
          vi.useRealTimers();
        }
      });

      it("reports a seeded fallback that fails after the wait bound already answered native-session", async () => {
        withNativeSession();
        interruptTurn();
        const commands: SendMessageCommand[] = [];
        const lateFailures: unknown[] = [];
        let admitted = false;
        const pending = service.resumeTurn({ threadId: THREAD_ID, turnId: TURN_ID }, async (command) => {
          commands.push(command);
          if (commands.length > 1) throw new Error("provider unavailable");
          await admit(command);
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          admitted = true;
        }, { onLateFailure: (error) => { lateFailures.push(error); } });
        try {
          await vi.waitFor(() => expect(admitted).toBe(true));
          await vi.advanceTimersByTimeAsync(15_000);
          await expect(pending).resolves.toMatchObject({ mode: "native-session" });
        } finally {
          vi.useRealTimers();
        }
        const [native] = commands;
        if (!native) throw new Error("Native attempt missing");
        errorAttempt(sourceTurnId(native), UNAVAILABLE);
        native.onRuntimeReleased?.();
        await vi.waitFor(() => expect(commands).toHaveLength(2));
        await vi.waitFor(() => expect(lateFailures).toEqual([expect.objectContaining({ message: "provider unavailable" })]));
      });

      it.each([
        { name: "an errored turn", prepare: () => failTurn(), code: "TURN_RECOVERY_NOT_INTERRUPTED" },
        { name: "a running turn", prepare: () => {}, code: "TURN_RECOVERY_RUNNING" },
      ])("rejects $name", async ({ prepare, code }) => {
        prepare();
        await expect(resume(rejectDispatch)).rejects.toMatchObject({ code });
      });

      it("retries a failed native attempt by requiring the native session again", async () => {
        withNativeSession();
        interruptTurn();
        const first = await resume(async (command) => {
          await admit(command);
          errorAttempt(sourceTurnId(command), { kind: "fatal", provider: "codex", message: "Rate limited" });
          command.onRuntimeReleased?.();
        });
        const commands: SendMessageCommand[] = [];
        const retried = await service.retryErroredTurn({ threadId: THREAD_ID, turnId: first.turnId }, async (command) => {
          commands.push(command);
          await admit(command);
          notifyCommittedCanonicalEvents([providerStarted(sourceTurnId(command))]);
        });
        expect(commands).toHaveLength(1);
        expect(commands[0]).toMatchObject({ content: RESUME_CONTINUATION_PROMPT, resumeRequired: true,
          internalUserMessage: true, retryOfExecutionId: sink.loadTurn(first.turnId)?.executionId });
        expect(sink.loadTurn(retried.turnId)).toMatchObject({ attemptOf: TURN_ID });
      });

      it("retries a failed seeded attempt by reseeding a fresh session", async () => {
        interruptTurn();
        const first = await resume(admit);
        expect(first.mode).toBe("seeded-session");
        errorAttempt(first.turnId, { kind: "fatal", provider: "codex", message: "Rate limited" });
        const commands: SendMessageCommand[] = [];
        await service.retryErroredTurn({ threadId: THREAD_ID, turnId: first.turnId, model: "gpt-5.5" }, async (command) => {
          commands.push(command);
          await admit(command);
        });
        expect(commands).toHaveLength(1);
        expect(commands[0]).toMatchObject({ forceFreshSession: true, internalUserMessage: true, model: "gpt-5.5" });
        expect(commands[0]!.providerWireOverride).toContain("repeat only when asked");
      });

      function limitTurn(output: "none" | "partial-answer"): void {
        const message = output === "none" ? null : messageRepo.createAssistantIdempotent({
          id: "limited-answer", threadId: THREAD_ID, content: "Partial answer", sequence: 2 });
        sink.finishParentTurn({ threadId: THREAD_ID, turnId: TURN_ID, executionId: EXECUTION_ID,
          providerId: "codex", providerIdentities: [], outcome: "interrupted", error: "Usage limit reached",
          ending: { cause: "usage_limit", usageLimit: { resetsAt: "2026-08-10T14:00:00.000Z", limitType: "five_hour" } },
          projectTurn: () => ({ message, narrative: [] }) });
      }

      it("resumes on the requested model", async () => {
        interruptTurn();
        const commands: SendMessageCommand[] = [];
        const result = await service.resumeTurn({ threadId: THREAD_ID, turnId: TURN_ID, model: "gpt-5.5" }, async (command) => {
          commands.push(command);
          await admit(command);
        });
        expect(result.mode).toBe("seeded-session");
        expect(commands[0]).toMatchObject({ model: "gpt-5.5", content: RESUME_CONTINUATION_PROMPT });
      });

      it("resumes on another provider through the switch path", async () => {
        interruptTurn();
        const commands: SendMessageCommand[] = [];
        const result = await service.resumeTurn(
          { threadId: THREAD_ID, turnId: TURN_ID, provider: "claude", model: "claude-opus-4-6" },
          async (command) => {
            commands.push(command);
            await admit(command);
          },
        );
        expect(result.mode).toBe("seeded-session");
        expect(commands).toHaveLength(1);
        expect(commands[0]).toMatchObject({ provider: "claude", model: "claude-opus-4-6", content: RESUME_CONTINUATION_PROMPT,
          internalUserMessage: true, forceFreshSession: true, retryOfExecutionId: EXECUTION_ID });
        expect(commands[0]!.providerWireOverride).toBeUndefined();
        expect(commands[0]!.resumeRequired).toBeUndefined();
        expect(await handoffs.readLatestHandoffAudit(THREAD_ID)).toBeNull();
      });

      it("rejects a switch before dispatch when the interrupted request does not fit the target", async () => {
        claudeInputCap = 1_000;
        db.prepare("UPDATE messages SET content = ? WHERE thread_id = ?").run("x".repeat(2_000), THREAD_ID);
        limitTurn("partial-answer");
        const dispatch = vi.fn(admit);

        await expect(service.resumeTurn({ threadId: THREAD_ID, turnId: TURN_ID, provider: "claude" }, dispatch))
          .rejects.toMatchObject({
            name: "TurnRecoveryError",
            code: "handoff_budget_exhausted",
            message: expect.stringContaining("claude"),
          });
        expect(dispatch).not.toHaveBeenCalled();
        expect(sink.loadCheckpoint(EXECUTION_ID)?.phase).toBe("interrupted");
      });

      it("switches a turn limited before output by resending its request and attachment from the original row", async () => {
        const original = sink.loadUserMessage(TURN_ID);
        if (!original) throw new Error("Accepted test message missing");
        const storedDir = NodePath.join(NodePath.dirname(db.filename), "attachments", THREAD_ID);
        NodeFS.mkdirSync(storedDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(storedDir, "source-file.txt"), "original bytes");
        const stored = [{ id: "source-file", name: "input.txt", mimeType: "text/plain", sizeBytes: 14 }];
        db.prepare("UPDATE messages SET attachments = ? WHERE id = ?").run(JSON.stringify(stored), original.id);
        db.prepare("UPDATE canonical_agent_items SET payload_json = json_set(payload_json, '$.message', json(?)) WHERE turn_id = ? AND kind = 'message'")
          .run(JSON.stringify({ ...original, attachments: stored }), TURN_ID);
        limitTurn("none");
        const commands: SendMessageCommand[] = [];

        const result = await service.resumeTurn(
          { threadId: THREAD_ID, turnId: TURN_ID, provider: "claude", model: "claude-opus-4-6" },
          async (command) => {
            commands.push(command);
            await admit(command);
          },
        );

        expect(commands).toHaveLength(1);
        expect(commands[0]).toMatchObject({
          provider: "claude", model: "claude-opus-4-6", content: "repeat only when asked",
          forceFreshSession: true, retryOfExecutionId: EXECUTION_ID, attachments: [],
          persistedUserMessage: {
            id: original.id, sequence: original.sequence, attachments: stored,
            persistedAttachments: [{ id: "source-file", name: "input.txt", mimeType: "text/plain" }],
          },
        });
        const attachment = commands[0]?.persistedUserMessage?.persistedAttachments[0];
        if (!attachment) throw new Error("Dispatched attachment missing");
        expect(NodeFS.readFileSync(attachment.sourcePath, "utf8")).toBe("original bytes");
        expect(sink.loadTurn(result.turnId)).toMatchObject({ status: "Running", attemptOf: TURN_ID });
        expect(messageRepo.listByThread(THREAD_ID, 100).messages.map((message) => message.id)).toEqual([original.id]);
      });

      it("keeps the same-provider resume when the requested provider is the thread's", async () => {
        interruptTurn();
        const commands: SendMessageCommand[] = [];
        const result = await service.resumeTurn({ threadId: THREAD_ID, turnId: TURN_ID, provider: "codex" }, async (command) => {
          commands.push(command);
          await admit(command);
        });
        expect(result.mode).toBe("seeded-session");
        expect(commands).toHaveLength(1);
        expect(commands[0]).toMatchObject({ provider: "codex", forceFreshSession: true });
        expect(commands[0]!.providerWireOverride?.endsWith(RESUME_CONTINUATION_PROMPT)).toBe(true);
      });

      it("re-sends the original prompt when a usage limit stopped the turn before any output", async () => {
        withNativeSession();
        limitTurn("none");
        const commands: SendMessageCommand[] = [];
        const result = await service.resumeTurn({ threadId: THREAD_ID, turnId: TURN_ID, model: "gpt-5.5" }, async (command) => {
          commands.push(command);
          await admit(command);
          notifyCommittedCanonicalEvents([providerStarted(sourceTurnId(command))]);
        });
        expect(result.mode).toBe("native-session");
        expect(commands).toHaveLength(1);
        expect(commands[0]).toMatchObject({ content: "repeat only when asked", resumeRequired: true, model: "gpt-5.5",
          retryOfExecutionId: EXECUTION_ID });
        expect(commands[0]!.internalUserMessage).toBeUndefined();
        expect(sink.loadTurn(result.turnId)).toMatchObject({ attemptOf: TURN_ID });
      });

      it("continues a usage-limited turn that already answered with the hidden continuation", async () => {
        withNativeSession();
        limitTurn("partial-answer");
        const commands: SendMessageCommand[] = [];
        await resume(async (command) => {
          commands.push(command);
          await admit(command);
          notifyCommittedCanonicalEvents([providerStarted(sourceTurnId(command))]);
        });
        expect(commands[0]).toMatchObject({ content: RESUME_CONTINUATION_PROMPT, internalUserMessage: true, resumeRequired: true });
      });

      it("accepts only a usage-limited interruption as a scheduled resume target", () => {
        const input = { threadId: THREAD_ID, turnId: TURN_ID };
        limitTurn("none");
        expect(service.requireResumableUsageLimitTurn(input)).toMatchObject({ turnId: TURN_ID, executionId: EXECUTION_ID,
          ending: { outcome: "interrupted", cause: "usage_limit" } });
      });

      it.each([
        { name: "an interruption with another cause", prepare: () => interruptTurn(), code: "TURN_RECOVERY_NOT_USAGE_LIMITED" },
        { name: "an errored turn", prepare: () => failTurn(), code: "TURN_RECOVERY_NOT_INTERRUPTED" },
      ])("refuses $name as a scheduled resume target", ({ prepare, code }) => {
        prepare();
        expect(() => service.requireResumableUsageLimitTurn({ threadId: THREAD_ID, turnId: TURN_ID }))
          .toThrow(expect.objectContaining({ code }));
      });

      it("rejects a second resume of the same interrupted attempt", async () => {
        interruptTurn();
        await resume(admit);
        await expect(resume(rejectDispatch)).rejects.toMatchObject({ code: "TURN_RECOVERY_CONFLICT" });
      });
    });

  });

  function startUnfinishedTurn(input: {
    workspaceId: string;
    workspaceName: string;
    threadId: string;
    threadTitle: string;
    turnId: string;
    executionId: string;
  }): void {
    db.prepare(
      "INSERT INTO workspaces (id, name, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run(input.workspaceId, input.workspaceName, `C:/${input.workspaceId}`, NOW, NOW);
    db.prepare(
      "INSERT INTO threads (id, workspace_id, title, branch, provider, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(input.threadId, input.workspaceId, input.threadTitle, "main", "codex", "active", NOW, NOW);
    sink.startParentTurn({
      thread: {
        id: input.threadId,
        workspaceId: input.workspaceId,
        providerId: "codex",
        createdAt: NOW,
      },
      turnId: input.turnId,
      executionId: input.executionId,
      permissionMode: "supervised",
      providerIdentities: [],
      projectUserMessage: () => messageRepo.create(input.threadId, "user", "recover this turn", 1),
    });
  }

  it("interrupts every execution that lacks exact provider proof at startup as app_closed", async () => {
    const service = new TurnRecoveryService(
      runtimeSink,
      threadRepo,
      new AttachmentService(),
      defaultCheckpoints,
      startupRepo,
    );

    const result = await service.reconcileOnStartup();

    expect(result).toEqual({ interrupted: [EXECUTION_ID] });
    expect(sink.loadTurn(TURN_ID)?.status).toBe("Interrupted");
    expect(sink.loadTurn(TURN_ID)?.ending).toEqual({ outcome: "interrupted", cause: "app_closed" });
    expect(sink.loadCheckpoint(EXECUTION_ID)).toMatchObject({
      phase: "interrupted",
      terminalOutcome: "interrupted",
    });
    expect(threadRepo.findById(THREAD_ID)?.status).toBe("interrupted");
  });

  it("marks an existing assistant projection interrupted with its original execution identity", async () => {
    const assistant = messageRepo.createAssistantIdempotent({
      id: "assistant-recovery",
      threadId: THREAD_ID,
      content: "A full-looking response",
      sequence: 2,
      isInternal: true,
    });
    const thread = sink.loadThread(THREAD_ID);
    if (!thread) throw new Error("Recovery test thread was not persisted canonically");

    sink.commit({
      threadId: THREAD_ID,
      turnId: TURN_ID,
      executionId: EXECUTION_ID,
      phase: "running",
      events: [{
        eventId: `${EXECUTION_ID}:partial-assistant`,
        routing: {
          threadId: THREAD_ID,
          turnId: TURN_ID,
          executionId: EXECUTION_ID,
          itemId: `message:${assistant.id}`,
        },
        sourceProviderId: thread.providerId,
        sourceIdentities: thread.providerIdentities,
        payload: {
          type: "item.recorded",
          item: {
            id: `message:${assistant.id}`,
            threadId: THREAD_ID,
            turnId: TURN_ID,
            kind: "message",
            providerIdentities: thread.providerIdentities,
            payload: { projection: "message", message: assistant },
            createdAt: assistant.timestamp,
            updatedAt: assistant.timestamp,
          },
        },
      }],
    });
    await defaultCheckpoints.appendChunk([{
      executionId: EXECUTION_ID,
      threadId: THREAD_ID,
      turnId: TURN_ID,
      sequence: 1,
      text: "stale checkpoint must not replace canonical text",
    }]);

    const service = new TurnRecoveryService(
      runtimeSink,
      threadRepo,
      new AttachmentService(),
      defaultCheckpoints,
      startupRepo,
    );
    await service.reconcileOnStartup();

    expect(messageRepo.findById(assistant.id)).toMatchObject({
      outcome: "interrupted",
      outcomeExecutionId: EXECUTION_ID,
      is_internal: false,
    });
    expect(sink.loadTerminalProjection(TURN_ID).message).toMatchObject({
      id: assistant.id,
      content: "A full-looking response",
      is_internal: false,
      outcome: "interrupted",
      outcomeExecutionId: EXECUTION_ID,
    });
    expect(defaultCheckpoints.restore(EXECUTION_ID)).toBe("");
  });

  it("restores exact checkpoint text in order, interrupts it, and retires the checkpoint", async () => {
    const checkpoints = new ParentAssistantTextCheckpointService(db, agentStorageTestWriter(db));
    await checkpoints.appendChunk([{
      executionId: EXECUTION_ID,
      threadId: THREAD_ID,
      turnId: TURN_ID,
      sequence: 1,
      text: "First durable ",
    }]);
    await checkpoints.appendChunk([
      {
        executionId: EXECUTION_ID,
        threadId: THREAD_ID,
        turnId: TURN_ID,
        sequence: 2,
        text: "second durable ",
      },
      {
        executionId: EXECUTION_ID,
        threadId: THREAD_ID,
        turnId: TURN_ID,
        sequence: 3,
        text: "third durable.",
      },
    ]);
    const service = new TurnRecoveryService(
      runtimeSink,
      threadRepo,
      new AttachmentService(),
      checkpoints,
      startupRepo,
    );

    expect(await service.reconcileOnStartup()).toEqual({ interrupted: [EXECUTION_ID] });
    expect(messageRepo.listByThread(THREAD_ID, 10).messages).toEqual([
      expect.objectContaining({ role: "user", content: "repeat only when asked" }),
      expect.objectContaining({
        role: "assistant",
        content: "First durable second durable third durable.",
        is_internal: false,
        outcome: "interrupted",
        outcomeExecutionId: EXECUTION_ID,
      }),
    ]);
    expect(sink.loadTerminalProjection(TURN_ID).message).toMatchObject({
      content: "First durable second durable third durable.",
      outcome: "interrupted",
      outcomeExecutionId: EXECUTION_ID,
    });
    expect(checkpoints.restore(EXECUTION_ID)).toBe("");

    expect(await service.reconcileOnStartup()).toEqual({ interrupted: [] });
    expect(messageRepo.listByThread(THREAD_ID, 10).messages).toHaveLength(2);
  });

  it("imports a fsynced recovery journal before it restores the interrupted assistant text", async () => {
    const journalDirectory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-recovery-journal-"));
    const checkpoints = new ParentAssistantTextCheckpointService(db, agentStorageTestWriter(db), { directory: journalDirectory });
    checkpoints.recoveryJournal.append([{
      executionId: EXECUTION_ID,
      threadId: THREAD_ID,
      turnId: TURN_ID,
      sequence: 1,
      text: "Journal text survives the SQLite outage.",
    }]);
    const service = new TurnRecoveryService(
      runtimeSink,
      threadRepo,
      new AttachmentService(),
      checkpoints,
      startupRepo,
    );

    try {
      expect(await service.reconcileOnStartup()).toEqual({ interrupted: [EXECUTION_ID] });
      expect(sink.loadTerminalProjection(TURN_ID).message).toMatchObject({
        content: "Journal text survives the SQLite outage.",
        outcome: "interrupted",
        outcomeExecutionId: EXECUTION_ID,
      });
    } finally {
      NodeFS.rmSync(journalDirectory, { recursive: true, force: true });
    }
  });

  it("leaves a background call and its steps running through startup interruption so the orphan sweep can stop them", async () => {
    narrativeStore.beginTurn(THREAD_ID);
    narrativeStore.resetTurnCounters(THREAD_ID);
    narrativeStore.bufferToolCall(THREAD_ID, { toolCallId: "background", toolName: "Agent", toolInput: { description: "long" } });
    narrativeStore.markToolCallBackground(THREAD_ID, "background");
    narrativeStore.bufferToolCall(THREAD_ID, { toolCallId: "background-step", toolName: "Bash", toolInput: { command: "ls" },
      parentToolCallId: "background" });
    narrativeStore.bufferToolCall(THREAD_ID, { toolCallId: "foreground", toolName: "Agent", toolInput: { description: "short" } });
    sink.recordParentNarrativeRecovery({ executionId: EXECUTION_ID, items: narrativeStore.recoverySnapshot(THREAD_ID) });
    const service = new TurnRecoveryService(runtimeSink, threadRepo, new AttachmentService(), defaultCheckpoints);

    expect(await service.reconcileOnStartup()).toEqual({ interrupted: [EXECUTION_ID] });
    expect(db.prepare("SELECT id, status, completed_at IS NULL AS open FROM tool_call_records ORDER BY id").all()).toEqual([
      { id: "background", status: "running", open: 1 },
      { id: "background-step", status: "running", open: 1 },
      { id: "foreground", status: "failed", open: 0 },
    ]);
    expect(sink.listHeldBackgroundToolCalls()).toEqual([{ threadId: THREAD_ID, executionId: EXECUTION_ID, toolCallId: "background" }]);
  });

  it("restores ordered narration, interrupted tools, completed hooks, and explicit parallel parents", async () => {
    narrativeStore.beginTurn(THREAD_ID);
    narrativeStore.resetTurnCounters(THREAD_ID);
    narrativeStore.openOrExtendThought(THREAD_ID, "I will inspect both children.");
    narrativeStore.closeOpenThought(THREAD_ID);
    narrativeStore.bufferToolCall(THREAD_ID, {
      toolCallId: "agent-a",
      toolName: "Agent",
      toolInput: { description: "first" },
    });
    narrativeStore.bufferToolCall(THREAD_ID, {
      toolCallId: "agent-b",
      toolName: "Agent",
      toolInput: { description: "second" },
    });
    narrativeStore.bufferToolCall(THREAD_ID, {
      toolCallId: "read-a",
      toolName: "Read",
      toolInput: { path: "a.ts" },
      parentToolCallId: "agent-a",
    });
    narrativeStore.updateBufferedToolCallOutput(THREAD_ID, "read-a", "contents", false);
    narrativeStore.bufferToolCall(THREAD_ID, {
      toolCallId: "agent-a-child",
      toolName: "Agent",
      toolInput: { description: "nested" },
      parentToolCallId: "agent-a",
    });
    const hookId = narrativeStore.openHook(THREAD_ID, {
      hookName: "PreToolUse",
      toolName: "Read",
      phase: "preToolUse",
      payload: "{\"hookType\":\"preToolUse\"}",
      sortOrder: narrativeStore.nextSortOrder(THREAD_ID),
    });
    narrativeStore.pushClosedHook(THREAD_ID, {
      id: hookId,
      messageId: "",
      hookName: "PreToolUse",
      toolName: "Read",
      phase: "preToolUse",
      payload: "{\"hookType\":\"preToolUse\"}",
      durationMs: 12,
      didBlock: false,
      startedAt: NOW,
      endedAt: NOW,
      sortOrder: 5,
    });
    narrativeStore.removeOpenHook(THREAD_ID, "PreToolUse");
    narrativeStore.openHook(THREAD_ID, {
      hookName: "PostToolUse",
      toolName: "Read",
      phase: "postToolUse",
      payload: "{\"hookType\":\"postToolUse\"}",
      sortOrder: narrativeStore.nextSortOrder(THREAD_ID),
    });

    sink.recordParentNarrativeRecovery({
      executionId: EXECUTION_ID,
      items: narrativeStore.recoverySnapshot(THREAD_ID),
    });
    const service = new TurnRecoveryService(
      runtimeSink,
      threadRepo,
      new AttachmentService(),
      defaultCheckpoints,
      startupRepo,
    );

    expect(await service.reconcileOnStartup()).toEqual({ interrupted: [EXECUTION_ID] });
    const assistant = messageRepo.listByThread(THREAD_ID, 10).messages.at(-1)!;
    expect(assistant).toMatchObject({ role: "assistant", content: "", outcome: "interrupted" });
    const recovered = narrativeStore.loadForMessages([assistant]);
    expect(recovered.map((entry) => entry.kind)).toEqual([
      "narrationSegment",
      "toolCall",
      "toolCall",
      "toolCall",
      "toolCall",
      "hook",
      "hook",
      "assistantMessage",
    ]);
    const recoveredRead = recovered.find((entry) => entry.kind === "toolCall" && entry.record.id === "read-a");
    expect(recoveredRead).toMatchObject({
      record: {
        parent_tool_call_id: "agent-a",
        status: "completed",
        output_summary: "contents",
      },
    });
    expect(recovered.find((entry) => entry.kind === "toolCall" && entry.record.id === "agent-a"))
      .toMatchObject({ record: { status: "failed", completed_at: expect.any(String) } });
    expect(recovered.find((entry) => entry.kind === "toolCall" && entry.record.id === "agent-a-child"))
      .toMatchObject({ record: { parent_tool_call_id: "agent-a", status: "failed" } });
    expect(recovered.find((entry) => entry.kind === "hook")).toMatchObject({
      record: { hook_name: "PreToolUse", duration_ms: 12, ended_at: NOW },
    });
    expect(recovered.find((entry) => entry.kind === "hook" && entry.record.hook_name === "PostToolUse"))
      .toMatchObject({ record: { phase: "postToolUse", ended_at: expect.any(String) } });
    const canonicalPayload = db.prepare(`
      SELECT payload_json FROM canonical_agent_items
      WHERE id = 'toolCall:read-a'
    `).get() as { payload_json: string };
    expect(canonicalPayload.payload_json).not.toContain("toolInput");
    expect(canonicalPayload.payload_json).toContain('"projection":"toolCall"');
    expect(sink.loadParentNarrativeRecovery(TURN_ID)).toEqual([]);
  });

  it("repairs a terminal checkpoint whose assistant projection was not materialized before process loss", async () => {
    narrativeStore.beginTurn(THREAD_ID);
    narrativeStore.resetTurnCounters(THREAD_ID);
    narrativeStore.openOrExtendThought(THREAD_ID, "I will run the command.");
    narrativeStore.closeOpenThought(THREAD_ID);
    narrativeStore.bufferToolCall(THREAD_ID, {
      toolCallId: "shell-live-1523",
      toolName: "Bash",
      toolInput: { command: "git status --short" },
    });
    narrativeStore.updateBufferedToolCallOutput(THREAD_ID, "shell-live-1523", "clean", false);
    sink.recordParentNarrativeRecovery({
      executionId: EXECUTION_ID,
      items: narrativeStore.recoverySnapshot(THREAD_ID),
    });
    await defaultCheckpoints.appendChunk([{
      executionId: EXECUTION_ID,
      threadId: THREAD_ID,
      turnId: TURN_ID,
      sequence: 1,
      text: "LIVE-NARRATION-1523 final answer",
    }]);
    db.prepare(`
      UPDATE canonical_agent_turns
      SET status = 'Completed', ended_at = ?
      WHERE id = ?
    `).run(NOW, TURN_ID);
    db.prepare(`
      UPDATE canonical_agent_ingest_checkpoints
      SET phase = 'completed', terminal_outcome = 'completed'
      WHERE execution_id = ?
    `).run(EXECUTION_ID);
    const service = new TurnRecoveryService(
      runtimeSink,
      threadRepo,
      new AttachmentService(),
      defaultCheckpoints,
      startupRepo,
    );

    expect(await service.reconcileOnStartup()).toEqual({ interrupted: [EXECUTION_ID] });
    const projection = sink.loadConversationProjection(THREAD_ID, 10);
    expect(projection.messages).toEqual([
      expect.objectContaining({ role: "user", content: "repeat only when asked" }),
      expect.objectContaining({
        role: "assistant",
        content: "LIVE-NARRATION-1523 final answer",
        outcome: "interrupted",
        outcomeExecutionId: EXECUTION_ID,
      }),
    ]);
    const assistant = projection.messages.at(-1)!;
    expect(projection.narrativeByMessage[assistant.id]).toMatchObject({
      thoughts: [expect.objectContaining({ text: "I will run the command." })],
      tools: [expect.objectContaining({ id: "shell-live-1523", status: "completed" })],
    });
    expect(defaultCheckpoints.restore(EXECUTION_ID)).toBe("");
  });

  it("removes a stale checkpoint when a completed canonical message already exists", async () => {
    const checkpoints = defaultCheckpoints;
    await checkpoints.appendChunk([{
      executionId: EXECUTION_ID,
      threadId: THREAD_ID,
      turnId: TURN_ID,
      sequence: 1,
      text: "stale checkpoint text",
    }]);
    checkpoints.recoveryJournal.append([{
      executionId: EXECUTION_ID, threadId: THREAD_ID, turnId: TURN_ID,
      sequence: 1, text: "stale checkpoint text",
    }]);
    const journalPath = NodePath.join(
      NodePath.dirname(db.filename),
      NodePath.basename(db.filename) + ".recovery",
      "parent-assistant-text",
      EXECUTION_ID + ".journal",
    );
    expect(NodeFS.existsSync(journalPath)).toBe(true);
    const completed = messageRepo.createAssistantIdempotent({
      id: "completed-canonical-message",
      threadId: THREAD_ID,
      content: "canonical completed text",
      sequence: 2,
    });
    sink.finishParentTurn({
      threadId: THREAD_ID,
      turnId: TURN_ID,
      executionId: EXECUTION_ID,
      providerId: "codex",
      providerIdentities: [],
      outcome: "completed",
      projectTurn: () => ({
        message: {
          ...completed,
          outcome: "completed",
          outcomeExecutionId: EXECUTION_ID,
        },
        narrative: [],
      }),
    });
    const service = new TurnRecoveryService(
      runtimeSink,
      threadRepo,
      new AttachmentService(),
      checkpoints,
      startupRepo,
    );

    expect(await service.reconcileOnStartup()).toEqual({ interrupted: [] });
    expect(messageRepo.listByThread(THREAD_ID, 10).messages).toEqual([
      expect.objectContaining({ role: "user", content: "repeat only when asked" }),
      expect.objectContaining({
        id: "completed-canonical-message",
        content: "canonical completed text",
      }),
    ]);
    expect(sink.loadTerminalProjection(TURN_ID).message).toMatchObject({
      id: "completed-canonical-message",
      content: "canonical completed text",
      outcome: "completed",
    });
    expect(checkpoints.restore(EXECUTION_ID)).toBe("");
    expect(NodeFS.existsSync(journalPath)).toBe(false);
  });

  it("marks an unresolved child delivery unknown before interrupting its parent execution", async () => {
    // Regression: restart must not classify a dispatched child as rejected or make
    // its uncertain identity eligible for reuse.
    const delegation = sink.startCodexChildDelegation({
      parentThreadId: THREAD_ID,
      parentTurnId: TURN_ID,
      parentExecutionId: EXECUTION_ID,
      parentItemId: "toolCall:recovery-child",
      receiverThreadIds: ["native-recovery-child"],
      providerIdentities: [],
    });
    published.mockClear();
    const service = new TurnRecoveryService(
      runtimeSink,
      threadRepo,
      new AttachmentService(),
      defaultCheckpoints,
      startupRepo,
    );

    await service.reconcileOnStartup();

    expect(sink.loadCollaborationAction(delegation.collaborationAction.id)).toMatchObject({
      status: "Dispatched",
      deliveryUnknown: true,
    });
    expect(sink.loadThread(delegation.childThread.id)?.activityState).toBe("Unavailable");
    expect(published).toHaveBeenCalledTimes(3);
    expect(published.mock.calls[1]![0].every((event: { routing: { threadId: string } }) => (
      event.routing.threadId === delegation.childThread.id
    ))).toBe(true);
    expect(sink.loadThread(delegation.childThread.id)?.conversationRevision).toBe(1);
    expect(sink.recoverThread(delegation.childThread.id, {
      conversationRevision: 0,
      rosterRevision: 0,
    }).mode).toBe("snapshot");
  });

  it("stamps only the turns interrupted by the current restart with one incident id", async () => {
    const other = {
      workspaceId: "workspace-other",
      workspaceName: "Other workspace",
      threadId: "thread-other",
      threadTitle: "Other recovery",
      turnId: "turn-other",
      executionId: "00000000-0000-4000-8000-000000000016",
    };
    const completed = {
      workspaceId: "workspace-completed",
      workspaceName: "Completed workspace",
      threadId: "thread-completed",
      threadTitle: "Completed recovery",
      turnId: "turn-completed",
      executionId: "00000000-0000-4000-8000-000000000017",
    };
    const historic = {
      workspaceId: "workspace-historic",
      workspaceName: "Historic workspace",
      threadId: "thread-historic",
      threadTitle: "Historic error",
      turnId: "turn-historic",
      executionId: "00000000-0000-4000-8000-000000000018",
    };
    startUnfinishedTurn(other);
    startUnfinishedTurn(completed);
    startUnfinishedTurn(historic);
    sink.finishParentTurn({
      threadId: historic.threadId,
      turnId: historic.turnId,
      executionId: historic.executionId,
      providerId: "codex",
      providerIdentities: [],
      outcome: "errored",
      error: "historic provider failure",
      projectTurn: () => ({ message: null, narrative: [] }),
    });
    db.prepare("UPDATE threads SET user_completed_at = ? WHERE id = ?").run(NOW, completed.threadId);
    const incidentOf = (executionId: string) => db.prepare(
      "SELECT recovery_incident_id AS id FROM canonical_agent_ingest_checkpoints WHERE execution_id = ?",
    ).get(executionId) as { id: string | null } | undefined;
    const service = new TurnRecoveryService(
      runtimeSink,
      threadRepo,
      new AttachmentService(),
      defaultCheckpoints,
      startupRepo,
    );

    expect(await service.reconcileOnStartup()).toEqual({
      interrupted: [EXECUTION_ID, other.executionId, completed.executionId],
    });
    const incidentId = incidentOf(EXECUTION_ID)?.id;
    expect(incidentId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(incidentOf(other.executionId)?.id).toBe(incidentId);
    expect(incidentOf(completed.executionId)?.id).toBe(incidentId);
    expect(incidentOf(historic.executionId)?.id ?? null).toBeNull();

    const cleanRestart = new TurnRecoveryService(
      runtimeSink,
      threadRepo,
      new AttachmentService(),
      defaultCheckpoints,
      startupRepo,
    );
    expect(await cleanRestart.reconcileOnStartup()).toEqual({ interrupted: [] });
    expect(incidentOf(EXECUTION_ID)?.id).toBe(incidentId);
  });

  it("rolls back the attempt link and retry consumption when starting fails", () => {
    sink.finishParentTurn({ threadId: THREAD_ID, turnId: TURN_ID, executionId: EXECUTION_ID, providerId: "codex", providerIdentities: [],
      outcome: "errored", error: "failed", projectTurn: () => ({ message: null, narrative: [] }) });
    expect(() => sink.startParentTurn({ thread: { id: THREAD_ID, workspaceId: "workspace-recovery", providerId: "codex", createdAt: NOW },
      turnId: "failed-start", executionId: "00000000-0000-4000-8000-000000000018", permissionMode: "supervised", providerIdentities: [],
      retryOfExecutionId: EXECUTION_ID, projectUserMessage: () => { throw new Error("Projection failed"); },
    })).toThrow();
    expect(sink.loadCheckpoint(EXECUTION_ID)?.phase).toBe("errored");
    expect(sink.loadTurn("failed-start")).toBeNull();
    expect(sink.loadCheckpoint("00000000-0000-4000-8000-000000000018")).toBeNull();
  });

  it("interrupts an execution whose recovered narrative exceeds one semantic batch", async () => {
    // Regression: a single interruption commit must never overflow the canonical
    // event batch cap; recovered narrative materializes in bounded commits first.
    narrativeStore.beginTurn(THREAD_ID);
    narrativeStore.resetTurnCounters(THREAD_ID);
    for (let index = 0; index < CANONICAL_AGENT_EVENT_BATCH_MAX; index += 1) {
      narrativeStore.bufferToolCall(THREAD_ID, {
        toolCallId: `recovered-tool-${index}`,
        toolName: "Read",
        toolInput: { path: `file-${index}.ts` },
      });
    }
    sink.recordParentNarrativeRecovery({
      executionId: EXECUTION_ID,
      items: narrativeStore.recoverySnapshot(THREAD_ID),
    });
    const service = new TurnRecoveryService(
      runtimeSink,
      threadRepo,
      new AttachmentService(),
      defaultCheckpoints,
      startupRepo,
    );

    expect(await service.reconcileOnStartup()).toEqual({ interrupted: [EXECUTION_ID] });
    expect(sink.loadTurn(TURN_ID)?.status).toBe("Interrupted");
    expect(sink.loadCheckpoint(EXECUTION_ID)).toMatchObject({
      phase: "interrupted",
      terminalOutcome: "interrupted",
    });
    expect(sink.loadParentNarrativeRecovery(TURN_ID)).toEqual([]);
    const materialized = db.prepare(`
      SELECT COUNT(*) AS count
      FROM canonical_agent_items
      WHERE turn_id = ?
        AND json_extract(payload_json, '$.projection') = 'toolCall'
    `).get(TURN_ID) as { count: number };
    expect(materialized.count).toBe(CANONICAL_AGENT_EVENT_BATCH_MAX);
    expect(await service.reconcileOnStartup()).toEqual({ interrupted: [] });
  });

  it("recovers an execution whose earlier interruption overflowed the canonical batch", async () => {
    // Regression: the first post-crash boot left a durable ingest-overflow record,
    // a staged internal assistant row, and retired text chunks. The next boot must
    // reopen the checkpoint and finish the interruption without crashing.
    narrativeStore.beginTurn(THREAD_ID);
    narrativeStore.resetTurnCounters(THREAD_ID);
    for (let index = 0; index < 8; index += 1) {
      narrativeStore.bufferToolCall(THREAD_ID, {
        toolCallId: `overflow-tool-${index}`,
        toolName: "Read",
        toolInput: { path: `overflow-${index}.ts` },
      });
    }
    sink.recordParentNarrativeRecovery({
      executionId: EXECUTION_ID,
      items: narrativeStore.recoverySnapshot(THREAD_ID),
    });
    messageRepo.createAssistantIdempotent({
      id: deriveTurnAssistantMessageId(THREAD_ID, `recovery:${EXECUTION_ID}`),
      threadId: THREAD_ID,
      content: "Text recovered before the first restart overflowed.",
      sequence: 2,
      isInternal: true,
    });
    const thread = sink.loadThread(THREAD_ID);
    if (!thread) throw new Error("Recovery test thread was not persisted canonically");
    const overflow = sink.commit({
      threadId: THREAD_ID,
      turnId: TURN_ID,
      executionId: EXECUTION_ID,
      phase: "running",
      events: Array.from(
        { length: CANONICAL_AGENT_EVENT_BATCH_MAX + 1 },
        (_, index) => ({
          eventId: `${EXECUTION_ID}:saturated-${index}`,
          routing: { threadId: THREAD_ID, executionId: EXECUTION_ID },
          sourceProviderId: thread.providerId,
          sourceIdentities: thread.providerIdentities,
          payload: {
            type: "thread.recorded" as const,
            thread: { ...thread, updatedAt: NOW },
          },
        }),
      ),
    });
    expect(overflow.outcome).toBe("ingest-overflow");
    const service = new TurnRecoveryService(
      runtimeSink,
      threadRepo,
      new AttachmentService(),
      defaultCheckpoints,
      startupRepo,
    );

    expect(await service.reconcileOnStartup()).toEqual({ interrupted: [EXECUTION_ID] });
    expect(sink.loadCheckpoint(EXECUTION_ID)).toMatchObject({
      phase: "interrupted",
      terminalOutcome: "interrupted",
    });
    expect(sink.loadTerminalProjection(TURN_ID).message).toMatchObject({
      content: "Text recovered before the first restart overflowed.",
      outcome: "interrupted",
      outcomeExecutionId: EXECUTION_ID,
    });
    expect(sink.loadParentNarrativeRecovery(TURN_ID)).toEqual([]);
    expect(await service.reconcileOnStartup()).toEqual({ interrupted: [] });
  });

  it("treats a repeated structural overflow as a duplicate of the durable record", async () => {
    // Regression: re-recording an overflow for a reopened execution must dedupe
    // against the durable ingest-overflow event instead of throwing an identity conflict.
    const thread = sink.loadThread(THREAD_ID);
    if (!thread) throw new Error("Recovery test thread was not persisted canonically");
    const saturatedBatch = (prefix: string) => Array.from(
      { length: CANONICAL_AGENT_EVENT_BATCH_MAX + 1 },
      (_, index) => ({
        eventId: `${EXECUTION_ID}:${prefix}-${index}`,
        routing: { threadId: THREAD_ID, executionId: EXECUTION_ID },
        sourceProviderId: thread.providerId,
        sourceIdentities: thread.providerIdentities,
        payload: {
          type: "thread.recorded" as const,
          thread: { ...thread, updatedAt: NOW },
        },
      }),
    );
    const first = sink.commit({
      threadId: THREAD_ID,
      turnId: TURN_ID,
      executionId: EXECUTION_ID,
      phase: "running",
      events: saturatedBatch("first"),
    });
    expect(first.outcome).toBe("ingest-overflow");

    expect(sink.reopenUnmaterializedTerminalCheckpoint(EXECUTION_ID)).toBe(true);
    const second = sink.commit({
      threadId: THREAD_ID,
      turnId: TURN_ID,
      executionId: EXECUTION_ID,
      phase: "running",
      events: saturatedBatch("second"),
    });
    expect(second.outcome).toBe("ingest-overflow");
    const overflowEvents = db.prepare(`
      SELECT COUNT(*) AS count
      FROM canonical_agent_events
      WHERE event_id = ?
    `).get(`${EXECUTION_ID}:ingest-overflow`) as { count: number };
    expect(overflowEvents.count).toBe(1);
  });
});
