import "reflect-metadata";
import { nativeProviderFixture } from "./native-provider-fixture.js";
import { createTurnWorkingDirForTest } from "./turn-working-dir-test-helper.js";
import * as NodeFSPromises from "node:fs/promises";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { container } from "tsyringe";
import type { Database } from "bun:sqlite";
import type { Thread } from "@mcode/contracts/models/thread";
import type { ScriptedProviderRegistry } from "./scripted-provider.js";
import { openAgentStorageTestDatabase, agentStorageTestWriter, closeAgentStorageTestDatabases } from "../../__tests__/agent-storage-fixture.js";
import { ApplicationDatabaseWriter } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { MessageRepo } from "../../conversation/persistence/message-repo.js";
import { PlanQuestionAnswersRepo } from "../../planning/persistence/plan-question-answers-repo.js";
import { TurnSnapshotRepo } from "../../turns/persistence/turn-snapshot-repo.js";
import { createAgentServiceForTest, runtimeControllerForAgentServiceTest, waitForAgentServiceWorkersForTest } from "./agent-service-test-harness.js";
import { AgentRuntimeCommandPort, AgentTurnCommandPort } from "../agent-turn-command-port.js";
import { createCanonicalAgentBoundaryStub } from "../../canonical/__tests__/canonical-agent-boundary-stub.js";
import { NarrativeStore } from "../../conversation/narrative/narrative-store.js";
import { PlanQuestionService } from "../../planning/plan-question-service.js";
import { PlanTurnService } from "../../planning/plan-turn-service.js";
import { PlanRepo } from "../../planning/persistence/plan-repo.js";
import { ParentAssistantTextCheckpointService } from "../../turns/parent-assistant-text-checkpoint-service.js";
import { ProviderAvailabilityService } from "../../../providers/availability/provider-availability-service.js";
import type { GitService } from "../../../projects/index.js";
import type { AttachmentService } from "../../../attachments/storage/attachment-service.js";
import type { SnapshotService } from "../../../projects/diffs/snapshots/snapshot-service.js";
import type { MemoryPressureService } from "../../../../runtime/memory/memory-pressure-service.js";
import type { SettingsService } from "../../../settings/settings-service.js";
import type { ThreadService } from "../../../thread-control/index.js";
import * as NodeEvents from "node:events";
import { registerStartupFix } from "../../../startup-fix/composition/register-startup-fix.js";
import { StartupFixStore } from "../../../startup-fix/startup-fix-store.js";
import { ThreadStartupRepo } from "../../../thread-startup/persistence/thread-startup-repo.js";
import { ThreadStartupService } from "../../../thread-startup/thread-startup-service.js";
import { ThreadStartupFetchDecisions } from "../../../thread-startup/thread-startup-fetch-decisions.js";
import { WorkspaceEnvironmentService } from "../../../projects/environment/workspace-environment-service.js";
import { ProjectActionRunRepo } from "../../../projects/environment/persistence/project-action-run-repo.js";
import { CanonicalAgentStore } from "../../canonical/canonical-agent-store.js";

// Stub broadcast so we can assert push events without a real WebSocket server.
vi.mock("../../../../application/transport/push.js", () => ({ broadcast: vi.fn(), subscribedThreadIds: () => new Set<string>() }));
import { broadcast } from "../../../../application/transport/push.js";

/**
 * Build an AgentService against a real in-memory SQLite DB so the marker
 * transaction can be exercised end-to-end (FK enforcement + rollback).
 */
async function buildService(db: Database) {
  container.reset();
  container.registerInstance("Database", db);
  container.registerInstance(ApplicationDatabaseWriter, agentStorageTestWriter(db));

  const threadRepo = container.resolve(ThreadRepo);
  const workspaceRepo = container.resolve(WorkspaceRepo);
  const messageRepo = container.resolve(MessageRepo);
  const planQuestionAnswersRepo = container.resolve(PlanQuestionAnswersRepo);
  const turnSnapshotRepo = container.resolve(TurnSnapshotRepo);

  const gitService = {
    resolveWorkingDir: vi.fn(() => createTurnWorkingDirForTest(roots)),
    listWorktrees: vi.fn(() => []),
  } as unknown as GitService;

  const attachmentService = {
    persist: vi.fn(() => Promise.resolve({ stored: [], persisted: [] })),
  } as unknown as AttachmentService;

  // Provider stub: extends EventEmitter (matches real provider shape) and
  // resolves sendTurn immediately so the turn "completes" without I/O.
  const providerStub = Object.assign(new NodeEvents.EventEmitter(), {
    id: "claude" as const,
    supportsCompletion: true,

    maxInputCharactersPerTurn: 16_000,
    sendTurn: vi.fn(() => Promise.resolve()),
  });
  const providerRegistry = {
    resolve: vi.fn(() => providerStub),
    resolveAll: vi.fn(() => []),
    shutdown: vi.fn(),
  } as unknown as ScriptedProviderRegistry;

  const threadService = { create: vi.fn() } as unknown as ThreadService;

  const snapshotService = {
    captureRef: vi.fn(() => Promise.resolve("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")),
    getFilesChanged: vi.fn(() => Promise.resolve([])),
  } as unknown as SnapshotService;

  const memoryPressureService = {
    markActive: vi.fn(),
    markIdle: vi.fn(),
    onPressureChange: vi.fn(),
  } as unknown as MemoryPressureService;

  const settingsService = {
    get: vi.fn(() =>
      Promise.resolve({
        model: { defaults: { contextWindow: "auto", thinking: false } },
        provider: { enabled: {}, cli: {}, claude: { fastMode: false }, codex: { fastMode: false } },
      }),
    ),
    on: vi.fn(),
  } as unknown as SettingsService;

  const availability = {
    assertUsable: vi.fn(),
  } as unknown as ProviderAvailabilityService;

  const svc = createAgentServiceForTest(
    threadRepo,
    workspaceRepo,
    messageRepo,
    gitService,
    attachmentService,
    providerRegistry,
    threadService,
    turnSnapshotRepo,
    snapshotService,
    db,
    memoryPressureService,
    settingsService,
    availability,
      { issue: vi.fn(), tryConsume: vi.fn(() => false), clear: vi.fn(), hasActiveGrant: vi.fn(() => false) } as any,
      container.resolve(NarrativeStore),
      new ParentAssistantTextCheckpointService(db, agentStorageTestWriter(db)),
      undefined,
      undefined,
      undefined,
      createCanonicalAgentBoundaryStub(db),
  );
  await waitForAgentServiceWorkersForTest(svc);
  const runtime = runtimeControllerForAgentServiceTest(svc);
  const runtimeCommands = new AgentRuntimeCommandPort();
  runtimeCommands.bind({
    createAndSend: (command) => svc.createAndSend(command),
    sendMessage: (command) => runtime.sendMessage(command),
    runtimeSnapshots: () => svc.runtimeAccess().runtimeSnapshots(),
  });
  const plans = new PlanTurnService(
    threadRepo,
    nativeProviderFixture(providerRegistry),
    container.resolve(PlanQuestionService),
    new PlanRepo(db, agentStorageTestWriter(db)),
    new AgentTurnCommandPort(runtimeCommands),
  );
  (svc as unknown as { planTurns: PlanTurnService }).planTurns = plans;

  return { svc, runtime, plans, threadRepo, workspaceRepo, messageRepo, planQuestionAnswersRepo };
}

const roots: string[] = [];
const fixCleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const stop of fixCleanups.splice(0)) await stop();
  await closeAgentStorageTestDatabases();
  await Promise.all(roots.splice(0).map((root) => NodeFSPromises.rm(root, { recursive: true, force: true })));
});

describe("AgentService.sendMessage — plan-questions answered marker", () => {
  let db: Database;
  let thread: Thread;
  let assistantMessageId: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    db = openAgentStorageTestDatabase();
    const { workspaceRepo, threadRepo, messageRepo } = await buildService(db);
    const ws = await workspaceRepo.create("test-ws", process.cwd(), false);
    thread = await threadRepo.create(ws.id, "thread", "direct", "main");
    // Pre-existing assistant message that contains the plan-questions fence.
    const assistantMsg = await messageRepo.create(
      thread.id,
      "assistant",
      "```plan-questions\n[]\n```",
      1,
    );
    assistantMessageId = assistantMsg.id;
  });

  it("marks the plan-questions message answered when markPlanAnswerForMessageId is set", async () => {
    const { svc, planQuestionAnswersRepo } = await buildService(db);

    await svc.sendMessage({
      threadId: thread.id,
      content: "my answers",
      permissionMode: "default",
      model: "claude-sonnet-4-6",
      attachments: [],
      provider: "claude",
      markPlanAnswerForMessageId: assistantMessageId,
    });

    expect(planQuestionAnswersRepo.isAnswered(assistantMessageId)).toBe(true);
  });

  it("does not mark anything when markPlanAnswerForMessageId is unset (regression guard)", async () => {
    const { svc, planQuestionAnswersRepo } = await buildService(db);

    await svc.sendMessage({
      threadId: thread.id,
      content: "regular message",
      permissionMode: "default",
      model: "claude-sonnet-4-6",
      attachments: [],
      provider: "claude",
    });

    expect(planQuestionAnswersRepo.listAnsweredForThread(thread.id)).toEqual([]);
  });

  it("answerQuestions marks the latest plan-questions message answered", async () => {
    const { plans, planQuestionAnswersRepo } = await buildService(db);

    await plans.answerQuestions(thread.id, [
      { questionId: "q1", selectedOptionId: "opt1", freeText: null },
    ]);

    expect(planQuestionAnswersRepo.isAnswered(assistantMessageId)).toBe(true);
  });

  it.each(["plan answer", "provider continuation"] as const)("contains an action fix through registered runtime admission for a %s", async (entry) => {
    const h = await buildService(db);
    const writer = agentStorageTestWriter(db);
    const startups = new ThreadStartupService(new ThreadStartupRepo(db, writer), writer);
    const environment = new WorkspaceEnvironmentService({ threads: h.threadRepo, database: db, databaseWriter: writer });
    const runs = new ProjectActionRunRepo(db, writer);
    await h.threadRepo.updateWorktreePath(thread.id, "/fixture/worktree");
    await runs.replace({
      threadId: thread.id, workspaceId: thread.workspace_id, actionId: "web", actionName: "web", runId: "web-failed", revision: 1,
      trigger: "startup", port: null, terminalSessionId: null, status: "failed", exitCode: 1,
      snapshot: { platform: "linux", script: "bun run web", checkoutPath: "/fixture/worktree", terminal: null, environmentNames: [] },
      createdAt: "2026-12-08T10:00:00.000Z", startedAt: "2026-12-08T10:00:00.000Z", finishedAt: "2026-12-08T10:01:00.000Z",
    });
    const note = await h.messageRepo.createActionStop(thread.id, {
      actionId: "web", actionName: "web", runId: "web-failed", exitCode: 1,
      startedAt: "2026-12-08T10:00:00.000Z", stoppedAt: "2026-12-08T10:01:00.000Z", causeLine: "web exited", tail: "failed", dismissedAt: null,
    });
    let stopped!: () => void;
    const stopping = new Promise<void>((resolve) => { stopped = resolve; });
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let fixRunning = true;
    const registration = registerStartupFix({
      database: db, writer, runtime: h.runtime, agentService: h.svc, environment,
      deletion: { bindStartupFixStop: () => {} }, threads: { bindStartupFixStop: () => {} }, publish: () => {},
      owners: {
        threads: h.threadRepo, startups, environment, messages: h.messageRepo, canonical: new CanonicalAgentStore(db),
        actions: { get: ({ threadId, actionId }) => runs.get(threadId, actionId), restart: async () => { throw new Error("Stopped fixes must not restart actions"); } },
        runtimePhase: (id) => id === thread.id ? h.svc.runtimeAccess().runtimeSnapshots().find((snapshot) => snapshot.threadId === id)?.phase : fixRunning ? "finalizing" : undefined,
        commands: { createAndSend: async (command) => h.threadRepo.create(thread.workspace_id, command.title!, "worktree", "main", false, "claude") },
        cancellation: {
          threadStartupService: startups, threadStartupFetchDecisions: new ThreadStartupFetchDecisions(), workspaceEnvironmentService: environment,
          agentService: { stopSession: async () => { stopped(); await released; fixRunning = false; } },
        },
      },
    });
    fixCleanups.push(registration.stop);
    const fix = await registration.service.start({ threadId: thread.id, clientRequestId: crypto.randomUUID(), target: { kind: "action", messageId: note.id } });
    const admission = entry === "plan answer"
      ? h.plans.answerQuestions(thread.id, [{ questionId: "q1", selectedOptionId: "opt1", freeText: null }])
      : h.runtime.openProviderTurn({ threadId: thread.id, notice: "Background task finished" });
    try {
      await stopping;
      expect(new StartupFixStore(db, writer).get(fix.fixId)).toMatchObject({ state: "stopped", stopCause: "continued", followUp: null });
      expect(h.svc.runtimeAccess().runtimeSnapshots().filter((snapshot) => snapshot.threadId === thread.id)).toEqual([]);
      expect(h.planQuestionAnswersRepo.isAnswered(assistantMessageId)).toBe(false);
    } finally {
      release();
    }
    const result = await admission;
    expect(h.svc.runtimeAccess().runtimeSnapshots().find((snapshot) => snapshot.threadId === thread.id)?.phase).toBe("running");
    if (entry === "plan answer") expect(h.planQuestionAnswersRepo.isAnswered(assistantMessageId)).toBe(true);
    else expect(result).toMatchObject({ kind: "opened" });
  });

  it("answerQuestions still sends when no plan-questions message exists", async () => {
    // Fresh thread/workspace with NO plan-questions assistant message.
    const { plans, workspaceRepo, threadRepo, planQuestionAnswersRepo } =
      await buildService(db);
    const ws2 = await workspaceRepo.create("plain-ws", `${process.cwd()}#alt`, false);
    const plainThread = await threadRepo.create(ws2.id, "plain", "direct", "main");

    await expect(
      plans.answerQuestions(plainThread.id, [
        { questionId: "q1", selectedOptionId: null, freeText: "anything" },
      ]),
    ).resolves.toBeUndefined();

    expect(planQuestionAnswersRepo.listAnsweredForThread(plainThread.id)).toEqual([]);
  });

  it("broadcasts plan.answered after the marker tx commits", async () => {
    const { svc } = await buildService(db);

    await svc.sendMessage({
      threadId: thread.id,
      content: "my answers",
      permissionMode: "default",
      model: "claude-sonnet-4-6",
      attachments: [],
      provider: "claude",
      markPlanAnswerForMessageId: assistantMessageId,
    });

    expect(broadcast).toHaveBeenCalledWith("plan.answered", {
      threadId: thread.id,
      assistantMessageId,
    });
  });

  it("does not broadcast plan.answered when no marker was set", async () => {
    const { svc } = await buildService(db);

    await svc.sendMessage({
      threadId: thread.id,
      content: "regular message",
      permissionMode: "default",
      model: "claude-sonnet-4-6",
      attachments: [],
      provider: "claude",
    });

    const calls = (broadcast as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c) => c[0] === "plan.answered",
    );
    expect(calls).toEqual([]);
  });

  it("does not broadcast plan.answered when the marker tx rolls back", async () => {
    const { svc } = await buildService(db);

    await expect(
      svc.sendMessage({
        threadId: thread.id,
        content: "answers that should NOT persist",
        permissionMode: "default",
        model: "claude-sonnet-4-6",
        attachments: [],
        provider: "claude",
        markPlanAnswerForMessageId: "non-existent-message-id",
      }),
    ).rejects.toThrow();

    const calls = (broadcast as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c) => c[0] === "plan.answered",
    );
    expect(calls).toEqual([]);
  });

  it("dismissPlanQuestions marks the latest fence answered and broadcasts plan.dismissed", async () => {
    const { plans, planQuestionAnswersRepo } = await buildService(db);

    await plans.dismissQuestions(thread.id);

    expect(planQuestionAnswersRepo.isAnswered(assistantMessageId)).toBe(true);
    expect(broadcast).toHaveBeenCalledWith("plan.dismissed", {
      threadId: thread.id,
      assistantMessageId,
    });
    // Dismiss must NOT broadcast plan.answered — that channel is reserved
    // for submissions and triggers the AnsweredSummary echo on receivers.
    const answeredCalls = (broadcast as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c) => c[0] === "plan.answered",
    );
    expect(answeredCalls).toEqual([]);
  });

  it("dismissPlanQuestions is idempotent — repeat calls don't fail and re-broadcast", async () => {
    const { plans, planQuestionAnswersRepo } = await buildService(db);

    await plans.dismissQuestions(thread.id);
    await plans.dismissQuestions(thread.id);

    expect(planQuestionAnswersRepo.listAnsweredForThread(thread.id)).toEqual([
      assistantMessageId,
    ]);
  });

  it("dismissPlanQuestions is a no-op when the thread has no plan-questions fence", async () => {
    const { plans, workspaceRepo, threadRepo, planQuestionAnswersRepo } =
      await buildService(db);
    const ws2 = await workspaceRepo.create("dismiss-ws", `${process.cwd()}#dismiss`, false);
    const plainThread = await threadRepo.create(ws2.id, "plain", "direct", "main");

    await plans.dismissQuestions(plainThread.id);

    expect(planQuestionAnswersRepo.listAnsweredForThread(plainThread.id)).toEqual([]);
    const calls = (broadcast as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c) =>
        (c[0] === "plan.dismissed" || c[0] === "plan.answered") &&
        (c[1] as { threadId: string }).threadId === plainThread.id,
    );
    expect(calls).toEqual([]);
  });

  it("rolls back the user message when the marker insert fails (FK violation)", async () => {
    const { svc, messageRepo, planQuestionAnswersRepo } = await buildService(db);
    const beforeCount =
      messageRepo.listByThread(thread.id, 100).messages.length;

    // Pass an unknown message id so the FK rejects the marker insert.
    // The user-message INSERT must roll back as part of the same transaction.
    await expect(
      svc.sendMessage({
        threadId: thread.id,
        content: "answers that should NOT persist",
        permissionMode: "default",
        model: "claude-sonnet-4-6",
        attachments: [],
        provider: "claude",
        markPlanAnswerForMessageId: "non-existent-message-id",
      }),
    ).rejects.toThrow();

    const afterCount =
      messageRepo.listByThread(thread.id, 100).messages.length;
    expect(afterCount).toBe(beforeCount);
    expect(planQuestionAnswersRepo.listAnsweredForThread(thread.id)).toEqual([]);
  });
});

describe("AgentService.sendMessage completed-thread lifecycle", () => {
  let db: Database;
  let thread: Thread;

  beforeEach(async () => {
    vi.clearAllMocks();
    db = openAgentStorageTestDatabase();
    const { workspaceRepo, threadRepo } = await buildService(db);
    const workspace = await workspaceRepo.create("test-ws", process.cwd(), false);
    thread = await threadRepo.create(workspace.id, "completed thread", "direct", "main");
    await threadRepo.complete(
      thread.id,
      "2026-08-12T08:00:00.000Z",
      "2026-08-15T08:00:00.000Z",
    );
  });

  it("atomically reopens a completed thread when persisting a new user message", async () => {
    const { svc, threadRepo, messageRepo } = await buildService(db);

    await svc.sendMessage({
      threadId: thread.id,
      content: "continue",
      permissionMode: "default",
      model: "claude-sonnet-4-6",
      attachments: [],
      provider: "claude",
    });

    expect(threadRepo.findById(thread.id)?.user_completed_at).toBeNull();
    expect(threadRepo.findById(thread.id)?.scheduled_deletion_at).toBeNull();
    expect(messageRepo.listByThread(thread.id, 10).messages).toEqual([
      expect.objectContaining({ role: "user", content: "continue" }),
    ]);
    expect(broadcast).toHaveBeenCalledWith(
      "thread.lifecycleChanged",
      expect.objectContaining({
        thread: expect.objectContaining({ id: thread.id, user_completed_at: null }),
      }),
    );
  });

  it("keeps completion when user-message persistence fails", async () => {
    db.exec(`
      CREATE TRIGGER reject_completed_thread_message
      BEFORE INSERT ON messages
      BEGIN
        SELECT RAISE(ABORT, 'message persistence rejected');
      END
    `);
    const { svc, threadRepo } = await buildService(db);

    await expect(svc.sendMessage({
      threadId: thread.id,
      content: "continue",
      permissionMode: "default",
      model: "claude-sonnet-4-6",
      attachments: [],
      provider: "claude",
    })).rejects.toThrow("message persistence rejected");

    expect(threadRepo.findById(thread.id)?.user_completed_at).toBe(
      "2026-08-12T08:00:00.000Z",
    );
    expect(threadRepo.findById(thread.id)?.scheduled_deletion_at).toBe(
      "2026-08-15T08:00:00.000Z",
    );
  });
});
