import "reflect-metadata";
import { nativeProviderFixture } from "./native-provider-fixture.js";
import { createTurnWorkingDirForTest } from "./turn-working-dir-test-helper.js";
import * as NodeFSPromises from "node:fs/promises";

import { CanonicalAgentProgressFrameSchema } from "@mcode/contracts/models/canonical-agent-progress";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { container } from "tsyringe";
import type { Thread } from "@mcode/contracts/models/thread";
import type { ScriptedProvider, ScriptedProviderRegistry } from "./scripted-provider.js";
import type { GoalState, GoalLookupResult } from "@mcode/contracts/models/goal";
import type { AgentEvent } from "@mcode/contracts/events/agent-event";
import { AgentEventType } from "@mcode/contracts/events/agent-event";
import { createOwnedTestDatabase, type OwnedTestDatabase } from "../../../projects/testing/owned-test-database.js";
import { ApplicationDatabaseWriter } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { MessageRepo } from "../../conversation/persistence/message-repo.js";
import { TurnSnapshotRepo } from "../../turns/persistence/turn-snapshot-repo.js";
import { AgentEventPublicationRegistry } from "../agent-event-publication-registry.js";
import type { AgentService } from "../agent-service.js";
import { createAgentServiceForTest, drainAgentServicePersistenceForTest, goalLifecycleForAgentServiceTest, startAgentServiceIngressForTest, waitForAgentServiceIngressForTest, startProviderTurnForTest, wrapProviderEmitterForRuntimeEvents, waitForAgentServiceWorkersForTest } from "./agent-service-test-harness.js";
import { createCanonicalAgentBoundaryStub } from "../../canonical/__tests__/canonical-agent-boundary-stub.js";
import { NarrativeStore } from "../../conversation/narrative/narrative-store.js";
import { GoalLifecycleService } from "../../goals/goal-lifecycle-service.js";
import { ParentAssistantTextCheckpointService } from "../../turns/parent-assistant-text-checkpoint-service.js";
import { ProviderAvailabilityService } from "../../../providers/availability/provider-availability-service.js";
import type { GitService } from "../../../projects/index.js";
import type { AttachmentService } from "../../../attachments/storage/attachment-service.js";
import type { SnapshotService } from "../../../projects/diffs/snapshots/snapshot-service.js";
import type { MemoryPressureService } from "../../../../runtime/memory/memory-pressure-service.js";
import type { SettingsService } from "../../../settings/settings-service.js";
import type { ThreadService } from "../../../thread-control/index.js";
import * as NodeEvents from "node:events";

vi.mock("../../../../application/transport/push.js", () => ({ broadcast: vi.fn(), subscribedThreadIds: () => new Set<string>() }));
import { broadcast } from "../../../../application/transport/push.js";
function publishedEvents() {
  return vi.mocked(broadcast).mock.calls.flatMap(([topic, payload]) => {
    if (topic !== "agent.canonical") return [];
    const frame = CanonicalAgentProgressFrameSchema().parse(payload);
    if (frame.phase !== "accepted") return [];
    return frame.events.flatMap((envelope) => envelope.payload.type === "publication.recorded" ? [envelope.payload.event] : []);
  });
}


const createdServices: AgentService[] = [];
const roots: string[] = [];

/**
 * Build an AgentService with a Claude-shaped provider stub that records
 * setGoal/clearGoal/sendTurn so we can assert which path the /goal
 * intercept took (control short-circuit vs SET fall-through).
 */
async function buildService(database: OwnedTestDatabase) {
  const { db, writer } = database;
  container.reset();
  container.registerInstance("Database", db);
  container.registerInstance(ApplicationDatabaseWriter, writer);

  const threadRepo = container.resolve(ThreadRepo);
  const workspaceRepo = container.resolve(WorkspaceRepo);
  const messageRepo = container.resolve(MessageRepo);
  const turnSnapshotRepo = container.resolve(TurnSnapshotRepo);

  const gitService = {
    resolveWorkingDir: vi.fn(() => createTurnWorkingDirForTest(roots)),
    listWorktrees: vi.fn(() => []),
  } as unknown as GitService;

  const attachmentService = {
    persist: vi.fn(() => Promise.resolve({ stored: [], persisted: [] })),
  } as unknown as AttachmentService;

  const makeGoal = (condition: string): GoalState => ({
    threadId: "test-thread",
    objective: condition,
    status: "active",
    tokenBudget: null,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    createdAt: 1,
    updatedAt: 1,
    providerId: "claude",
    source: "claude",
    controls: { canInspect: true, canClear: true },
  });

  const providerStub = wrapProviderEmitterForRuntimeEvents(Object.assign(new NodeEvents.EventEmitter(), {
    id: "claude" as const,
    descriptor: { id: "claude" as const, capabilities: [] },

    stopSession: vi.fn(),
    shutdown: vi.fn(),
    listModels: async () => [],
    supportsCompletion: true,

    maxInputCharactersPerTurn: 16_000,
    sendTurn: vi.fn<ScriptedProvider["sendTurn"]>(
      () => Promise.resolve(),
    ),
    setGoal: vi.fn<(sid: string, condition: string) => GoalState>((_, condition) => makeGoal(condition)),
    clearGoal: vi.fn<(sid: string) => boolean>(() => true),
    getGoal: vi.fn<(sid: string) => GoalState | undefined>(() => undefined),
    getGoalLookup: vi.fn<(_sid: string) => GoalLookupResult>(() => ({
      goal: null,
      authoritative: false,
      source: "claude-wrapper" as const,
      reason: "missing" as const,
    })),
    hasNativeGoalCommand: vi.fn<(sid: string) => boolean>(() => false),
    setNativeGoalMirror: vi.fn<(sid: string, condition: string) => GoalState>((_, condition) => makeGoal(condition)),
    clearNativeGoalMirror: vi.fn<(sid: string) => boolean>(() => true),
    runNativeGoalCommand: vi.fn<() => Promise<{ kind: "active"; objective: string } | { kind: "cleared"; objective: string } | { kind: "empty" } | { kind: "unavailable" } | null>>(
      () => Promise.resolve(null),
    ),
  }));
  // A provider lacking the goal capability (no setGoal/clearGoal/getGoal).
  // `/goal` must pass through to this provider as plain text.
  const nonGoalStub = wrapProviderEmitterForRuntimeEvents(Object.assign(new NodeEvents.EventEmitter(), {
    id: "cursor" as const,
    supportsCompletion: true,

    maxInputCharactersPerTurn: 16_000,
    sendTurn: vi.fn<(params: { message: string; [k: string]: unknown }) => Promise<void>>(
      () => Promise.resolve(),
    ),
  }));
  const providerRegistry = {
    resolve: vi.fn((id: string) => (id === "claude" ? providerStub : nonGoalStub)),
    resolveAll: vi.fn(() => [providerStub]),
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

  const eventPublication = new AgentEventPublicationRegistry();
  const canonicalStub = createCanonicalAgentBoundaryStub(db, writer);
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
      new ParentAssistantTextCheckpointService(db, writer),
      undefined,
      undefined,
      undefined,
      canonicalStub,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      eventPublication,
    undefined,
    writer,
  );
  await waitForAgentServiceWorkersForTest(svc);
  eventPublication.bind(() => undefined);
  eventPublication.start();
  startAgentServiceIngressForTest(svc);
  createdServices.push(svc);
  const goals = new GoalLifecycleService(
    threadRepo,
    nativeProviderFixture(providerRegistry),
    writer,
    svc.runtimeAccess() as never,
    canonicalStub,
  );

  // Provider adapters always stamp turn-scoped events with the active execution
  // identity. Keep direct event fixtures on that same boundary, including the
  // post-turn receipt and auto-resume cases covered below.
  return { svc, goals, threadRepo, workspaceRepo, messageRepo, providerStub, nonGoalStub };
}

describe("AgentService.sendMessage — /goal command", () => {
  let database: OwnedTestDatabase;
  let thread: Thread;

  beforeEach(async () => {
    vi.clearAllMocks();
    database = createOwnedTestDatabase();
    const workspaceRepo = new WorkspaceRepo(database.db, database.writer);
    const threadRepo = new ThreadRepo(database.db, database.writer);
    const ws = await workspaceRepo.create("test-ws", process.cwd(), false);
    thread = await threadRepo.create(ws.id, "thread", "direct", "main");
  });

  afterEach(async () => {
    try {
      await Promise.all(createdServices.splice(0).map((service) => drainAgentServicePersistenceForTest(service)));
    } finally {
      try {
        await database.close();
      } finally {
        await Promise.all(roots.splice(0).map((root) => NodeFSPromises.rm(root, { recursive: true, force: true })));
      }
    }
  });

  it("/goal <condition> installs the goal AND invokes the provider with a directive payload", async () => {
    const { svc, providerStub, messageRepo } = await buildService(database);

    await svc.sendMessage({
      threadId: thread.id,
      content: "/goal analyse this branch",
      permissionMode: "default",
      model: "claude-sonnet-4-6",
      attachments: [],
      provider: "claude",
    });

    // Goal installed on the matching session id used by ClaudeProvider.
    expect(providerStub.setGoal).toHaveBeenCalledWith(
      `mcode-${thread.id}`,
      "analyse this branch",
    );

    // Provider was actually called — this is the regression the user hit
    // where /goal <condition> set the hook but never started the agent.
    expect(providerStub.sendTurn).toHaveBeenCalledTimes(1);
    const sentMessage = providerStub.sendTurn.mock.calls[0][0].message;
    expect(sentMessage).toContain("analyse this branch");
    expect(sentMessage.toLowerCase()).toContain("directive");

    // Persisted user row should keep the original "/goal …" text so the
    // transcript reflects what the user typed, not the directive prompt.
    const { messages } = messageRepo.listByThread(thread.id, 100);
    const userMsg = messages.find((m) => m.role === "user");
    expect(userMsg?.content).toBe("/goal analyse this branch");
  });

  it("tracks goal command effects through prepared, reserved, dispatched, and completed", async () => {
    const { goals, providerStub } = await buildService(database);
    const outcome = await goals.routeCommand({
      threadId: thread.id,
      content: "/goal effect states",
      provider: providerStub,
    });
    if (outcome.kind !== "rewrite" || !("commandEffect" in outcome)) {
      throw new Error("Expected a typed goal command effect");
    }

    expect(goals.commandEffectState(outcome.commandEffect)).toBe("prepared");
    goals.reserveCommandEffect(outcome.commandEffect);
    expect(goals.commandEffectState(outcome.commandEffect)).toBe("reserved");
    await goals.dispatchCommandEffect(outcome.commandEffect);
    expect(goals.commandEffectState(outcome.commandEffect)).toBe("dispatched");
    goals.completeCommandEffect(outcome.commandEffect);
    expect(goals.commandEffectState(outcome.commandEffect)).toBeNull();
    expect(providerStub.setGoal).toHaveBeenCalledWith(`mcode-${thread.id}`, "effect states");
  });

  it("allocates a user sequence after a staged internal assistant", async () => {
    const { svc, messageRepo } = await buildService(database);
    await messageRepo.create(thread.id, "user", "prior question", 1);
    await messageRepo.createAssistantIdempotent({
      id: "staged-assistant",
      threadId: thread.id,
      content: "staged answer",
      sequence: 2,
      isInternal: true,
    });

    await svc.sendMessage({
      threadId: thread.id,
      content: "follow-up question",
      permissionMode: "default",
      model: "claude-sonnet-4-6",
      attachments: [],
      provider: "claude",
    });

    const { messages } = messageRepo.listByThread(thread.id, 100);
    expect(messages.find((message) => message.content === "follow-up question")?.sequence).toBe(3);
  });

  it("installs a typed composer goal without persisting slash-command text", async () => {
    const { svc, providerStub, messageRepo } = await buildService(database);

    await svc.sendMessage({
      threadId: thread.id,
      content: "Analyse this branch",
      permissionMode: "default",
      model: "claude-sonnet-4-6",
      attachments: [],
      provider: "claude",
      mentions: [],
      goalObjective: "Analyse this branch",
    });

    expect(providerStub.setGoal).toHaveBeenCalledWith(
      `mcode-${thread.id}`,
      "Analyse this branch",
    );
    expect(providerStub.sendTurn.mock.calls[0][0].message).toContain("directive");
    const { messages } = messageRepo.listByThread(thread.id, 100);
    expect(messages.find((message) => message.role === "user")?.content).toBe(
      "Analyse this branch",
    );
  });

  it("native Claude /goal sends exact slash-command wire text", async () => {
    const { svc, goals: _goals, providerStub } = await buildService(database);
    providerStub.hasNativeGoalCommand.mockReturnValue(true);

    await svc.sendMessage({
      threadId: thread.id,
      content: "/goal analyse this branch",
      permissionMode: "default",
      model: "claude-sonnet-4-6",
      attachments: [],
      provider: "claude",
    });

    expect(providerStub.setGoal).not.toHaveBeenCalled();
    expect(providerStub.setNativeGoalMirror).toHaveBeenCalledWith(
      `mcode-${thread.id}`,
      "analyse this branch",
    );
    expect(providerStub.sendTurn.mock.calls[0][0].message).toBe("/goal analyse this branch");
  });

  it("completes a direct say-goal when the assistant says the requested text", async () => {
    const { svc, svc: _svc, goals: _goals, providerStub } = await buildService(database);
    const activeGoal: GoalState = {
      threadId: thread.id,
      objective: "say hi",
      status: "active",
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: 3,
      createdAt: Date.now() - 3_000,
      updatedAt: Date.now() - 3_000,
      providerId: "claude",
      source: "claude",
      controls: { canInspect: true, canClear: true },
    };
    providerStub.getGoal
      .mockReturnValueOnce(activeGoal)
      .mockReturnValue(undefined);

    await startProviderTurnForTest(svc, thread.id);
    providerStub.emit("event", {
      type: AgentEventType.Message,
      threadId: thread.id,
      content: "hi",
      tokens: null,
    } satisfies AgentEvent);

    await waitForAgentServiceIngressForTest(svc, thread.id);
    for (let i = 0; i < 20 && providerStub.clearGoal.mock.calls.length === 0; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    expect(providerStub.clearGoal).toHaveBeenCalledWith(`mcode-${thread.id}`);
    expect(publishedEvents()).toContainEqual(expect.objectContaining({
      type: AgentEventType.GoalUpdated,
      threadId: thread.id,
      goal: expect.objectContaining({ objective: "say hi", status: "complete", providerId: "claude" }),
    }));
    expect(publishedEvents()).toContainEqual(expect.objectContaining({
      type: AgentEventType.GoalCleared,
      threadId: thread.id,
      providerId: "claude",
      reason: "completed",
    }));
  });

  it("does not complete broad goals from an arbitrary assistant answer", async () => {
    const { svc, goals: _goals, providerStub } = await buildService(database);
    providerStub.getGoal.mockReturnValueOnce({
      threadId: thread.id,
      objective: "fix the bug",
      status: "active",
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      providerId: "claude",
      source: "claude",
      controls: { canInspect: true, canClear: true },
    } satisfies GoalState);

    await startProviderTurnForTest(svc, thread.id);
    providerStub.emit("event", {
      type: AgentEventType.Message,
      threadId: thread.id,
      content: "done",
      tokens: null,
    } satisfies AgentEvent);

    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(providerStub.clearGoal).not.toHaveBeenCalled();
  });

  it("does not emit direct-response completion events when provider clear returns false", async () => {
    const { svc, svc: _svc, goals: _goals, providerStub } = await buildService(database);
    const events: AgentEvent[] = [];
    providerStub.clearGoal.mockResolvedValueOnce(false);
    providerStub.getGoal
      .mockReturnValueOnce({
        threadId: thread.id,
        objective: "say hi",
        status: "active",
        tokenBudget: null,
        tokensUsed: 0,
        timeUsedSeconds: 3,
        createdAt: Date.now() - 3_000,
        updatedAt: Date.now() - 3_000,
        providerId: "claude",
        source: "claude",
        controls: { canInspect: true, canClear: true },
      } satisfies GoalState)
      .mockReturnValue(undefined);
    providerStub.on("event", (event: AgentEvent) => events.push(event));

    await startProviderTurnForTest(svc, thread.id);
    providerStub.emit("event", {
      type: AgentEventType.Message,
      threadId: thread.id,
      content: "hi",
      tokens: null,
    } satisfies AgentEvent);

    await waitForAgentServiceIngressForTest(svc, thread.id);
    for (let i = 0; i < 20 && providerStub.clearGoal.mock.calls.length === 0; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(providerStub.clearGoal).toHaveBeenCalledWith(`mcode-${thread.id}`);
    expect(events.some((event) => event.type === AgentEventType.GoalUpdated)).toBe(false);
    expect(events.some((event) => event.type === AgentEventType.GoalCleared)).toBe(false);
  });

  ;

  it("keeps the native goal mirror when a native control send fails", async () => {
    const { svc, providerStub } = await buildService(database);
    providerStub.hasNativeGoalCommand.mockReturnValue(true);
    providerStub.sendTurn.mockRejectedValueOnce(new Error("provider boom"));

    await svc.sendMessage({
      threadId: thread.id,
      content: "/goal clear",
      permissionMode: "default",
      model: "claude-sonnet-4-6",
      attachments: [],
      provider: "claude",
    });

    expect(providerStub.sendTurn.mock.calls[0][0].message).toBe("/goal off");
    expect(providerStub.clearNativeGoalMirror).not.toHaveBeenCalled();
  });

  it("/goal clear short-circuits — clears the goal, does NOT invoke the provider, broadcasts a Message pill without Ended", async () => {
    const { svc, providerStub, messageRepo } = await buildService(database);

    await svc.sendMessage({
      threadId: thread.id,
      content: "/goal clear",
      permissionMode: "default",
      model: "claude-sonnet-4-6",
      attachments: [],
      provider: "claude",
    });

    expect(providerStub.clearGoal).toHaveBeenCalledWith(`mcode-${thread.id}`);
    expect(providerStub.sendTurn).not.toHaveBeenCalled();

    // Confirmation pill persisted as an assistant message.
    const { messages } = messageRepo.listByThread(thread.id, 100);
    const assistantMsg = messages.find((m) => m.role === "assistant");
    expect(assistantMsg?.content).toMatch(/Goal cleared/);

    // The confirmation renders via a Message event. No Ended (#583): a control
    // command never starts a turn, so emitting Ended would clear the running
    // state of a real turn in flight and break queue coordination. The client
    // mirrors this by never marking the thread running for control commands.
    const events = publishedEvents();
    const messageEvents = events.filter((event) => event.type === AgentEventType.Message);
    const endedEvents = events.filter((event) => event.type === AgentEventType.Ended);
    expect(messageEvents.length).toBeGreaterThanOrEqual(1);
    expect(endedEvents.length).toBe(0);
  });

  it("/goal (no args) reports active goal without invoking the provider", async () => {
    const { svc, providerStub, messageRepo } = await buildService(database);
    providerStub.getGoal.mockReturnValueOnce({
      threadId: thread.id,
      objective: "ship the feature",
      status: "active",
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: 0,
      createdAt: 1,
      updatedAt: 1,
      providerId: "claude",
      source: "claude",
      controls: { canInspect: true, canClear: true },
    } satisfies GoalState);

    await svc.sendMessage({
      threadId: thread.id,
      content: "/goal",
      permissionMode: "default",
      model: "claude-sonnet-4-6",
      attachments: [],
      provider: "claude",
    });

    expect(providerStub.sendTurn).not.toHaveBeenCalled();
    expect(providerStub.setGoal).not.toHaveBeenCalled();

    const { messages } = messageRepo.listByThread(thread.id, 100);
    const assistantMsg = messages.find((m) => m.role === "assistant");
    expect(assistantMsg?.content).toContain("ship the feature");
  });

  it("providers without the goal capability pass /goal through as plain text", async () => {
    const { svc, providerStub, nonGoalStub } = await buildService(database);

    await svc.sendMessage({
      threadId: thread.id,
      content: "/goal something",
      permissionMode: "default",
      model: "claude-sonnet-4-6",
      attachments: [],
      provider: "cursor",
    });

    // No goal install on the capable provider, and the non-capable provider
    // received the raw text (no rewrite).
    expect(providerStub.setGoal).not.toHaveBeenCalled();
    expect(nonGoalStub.sendTurn).toHaveBeenCalledTimes(1);
    expect(nonGoalStub.sendTurn.mock.calls[0][0].message).toBe("/goal something");
  });

  ;

  it("rejects a normal send while the thread already has an active turn", async () => {
    const { svc, providerStub, messageRepo } = await buildService(database);

    await svc.sendMessage({
      threadId: thread.id,
      content: "first turn",
      permissionMode: "default",
      model: "claude-sonnet-4-6",
      attachments: [],
      provider: "claude",
    });
    const beforeMessages = messageRepo.listByThread(thread.id, 100).messages;
    providerStub.sendTurn.mockClear();

    await expect(
      svc.sendMessage({
        threadId: thread.id,
        content: "duplicate turn",
        permissionMode: "default",
        model: "claude-sonnet-4-6",
        attachments: [],
        provider: "claude",
      }),
    ).rejects.toThrow("already has an active agent session");

    expect(providerStub.sendTurn).not.toHaveBeenCalled();
    expect(messageRepo.listByThread(thread.id, 100).messages).toEqual(beforeMessages);
  });

  it("rolls back a prepared goal effect when runtime reservation fails", async () => {
    const { svc, providerStub, messageRepo } = await buildService(database);
    await svc.sendMessage({
      threadId: thread.id,
      content: "first turn",
      permissionMode: "default",
      model: "claude-sonnet-4-6",
      attachments: [],
      provider: "claude",
    });
    providerStub.sendTurn.mockClear();

    await expect(svc.sendMessage({
      threadId: thread.id,
      content: "/goal reserve failure",
      permissionMode: "default",
      model: "claude-sonnet-4-6",
      attachments: [],
      provider: "claude",
    })).rejects.toThrow("already has an active agent session");

    expect(goalLifecycleForAgentServiceTest(svc).pendingCommandEffectCount()).toBe(0);
    expect(providerStub.setGoal).not.toHaveBeenCalled();
    expect(providerStub.clearGoal).not.toHaveBeenCalled();
    expect(providerStub.sendTurn).not.toHaveBeenCalled();
    expect(messageRepo.listByThread(thread.id, 100).messages.map((message) => message.content)).toEqual(["first turn"]);
  });

  it("rejects concurrent normal sends before either can persist a duplicate row", async () => {
    const { svc, providerStub, messageRepo } = await buildService(database);

    const first = svc.sendMessage({
      threadId: thread.id,
      content: "first turn",
      permissionMode: "default",
      model: "claude-sonnet-4-6",
      attachments: [],
      provider: "claude",
    });
    const second = svc.sendMessage({
      threadId: thread.id,
      content: "duplicate turn",
      permissionMode: "default",
      model: "claude-sonnet-4-6",
      attachments: [],
      provider: "claude",
    });

    await expect(second).rejects.toThrow("already has an active agent session");
    await first;

    expect(providerStub.sendTurn).toHaveBeenCalledTimes(1);
    const contents = messageRepo.listByThread(thread.id, 100).messages.map((m) => m.content);
    expect(contents).toEqual(["first turn"]);
  });

  it("still handles /goal clear while the thread already has an active turn", async () => {
    const { svc, providerStub, messageRepo } = await buildService(database);

    await svc.sendMessage({
      threadId: thread.id,
      content: "first turn",
      permissionMode: "default",
      model: "claude-sonnet-4-6",
      attachments: [],
      provider: "claude",
    });
    providerStub.sendTurn.mockClear();

    await svc.sendMessage({
      threadId: thread.id,
      content: "/goal clear",
      permissionMode: "default",
      model: "claude-sonnet-4-6",
      attachments: [],
      provider: "claude",
    });

    expect(providerStub.clearGoal).toHaveBeenCalledWith(`mcode-${thread.id}`);
    expect(providerStub.sendTurn).not.toHaveBeenCalled();
    const contents = messageRepo.listByThread(thread.id, 100).messages.map((m) => m.content);
    expect(contents).toContain("/goal clear");
    expect(contents.some((content) => content.includes("Goal cleared"))).toBe(true);
  });

  it("thread.goal.clear during an active native Claude turn returns busy cache and keeps mirror", async () => {
    const { svc, goals, providerStub } = await buildService(database);
    const activeGoal: GoalState = {
      threadId: thread.id,
      objective: "wait",
      status: "active",
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: 0,
      createdAt: 1,
      updatedAt: 1,
      providerId: "claude",
      source: "claude",
      controls: { canInspect: true, canClear: true },
    };
    providerStub.hasNativeGoalCommand.mockReturnValue(true);
    providerStub.getGoalLookup.mockReturnValue({
      goal: activeGoal,
      authoritative: false,
      source: "claude-cache",
    });

    await svc.sendMessage({
      threadId: thread.id,
      content: "first turn",
      permissionMode: "default",
      model: "claude-sonnet-4-6",
      attachments: [],
      provider: "claude",
    });

    await expect(goals.clear(thread.id)).resolves.toEqual({
      goal: activeGoal,
      authoritative: false,
      source: "claude-cache",
      reason: "busy",
    });
    expect(providerStub.runNativeGoalCommand).not.toHaveBeenCalled();
    expect(providerStub.clearGoal).not.toHaveBeenCalled();
  });

  it("does not re-enter native Claude goal refresh while its own /goal read is in flight", async () => {
    const { svc, svc: _svc, goals, providerStub } = await buildService(database);
    const activeGoal: GoalState = {
      threadId: thread.id,
      objective: "wait",
      status: "active",
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: 0,
      createdAt: 1,
      updatedAt: 1,
      providerId: "claude",
      source: "claude",
      controls: { canInspect: true, canClear: true },
    };
    let resolveNativeRead!: (value: { kind: "active"; objective: string }) => void;
    providerStub.hasNativeGoalCommand.mockReturnValue(true);
    providerStub.getGoal.mockReturnValue(activeGoal);
    providerStub.runNativeGoalCommand.mockReturnValue(new Promise((resolve) => {
      resolveNativeRead = resolve;
    }));
    goals.refreshAfterTurn(thread.id);

    await waitForAgentServiceIngressForTest(svc, thread.id);
    for (let i = 0; i < 20 && providerStub.runNativeGoalCommand.mock.calls.length === 0; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    goals.refreshAfterTurn(thread.id);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(providerStub.runNativeGoalCommand).toHaveBeenCalledTimes(1);
    resolveNativeRead({ kind: "active", objective: activeGoal.objective });
  });

  it("idle native thread.goal.clear dispatches /goal off and returns authoritative native clear", async () => {
    const { goals, providerStub } = await buildService(database);
    providerStub.hasNativeGoalCommand.mockReturnValue(true);
    providerStub.runNativeGoalCommand.mockResolvedValue({ kind: "cleared", objective: "wait" });

    await expect(goals.clear(thread.id)).resolves.toEqual({
      goal: null,
      authoritative: true,
      source: "claude-native-command",
    });
    expect(providerStub.runNativeGoalCommand).toHaveBeenCalledWith(`mcode-${thread.id}`, "/goal off");
    expect(providerStub.clearGoal).not.toHaveBeenCalled();
  });

  it("post-turn native refresh emits complete then cleared once when status says no goal set", async () => {
    const { svc, goals, providerStub } = await buildService(database);
    const activeGoal: GoalState = {
      threadId: thread.id,
      objective: "say hi",
      status: "active",
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: 0,
      createdAt: Date.now() - 1_000,
      updatedAt: Date.now() - 1_000,
      providerId: "claude",
      source: "claude",
      controls: { canInspect: true, canClear: true },
    };
    providerStub.hasNativeGoalCommand.mockReturnValue(true);
    providerStub.getGoal.mockReturnValue(activeGoal);
    providerStub.runNativeGoalCommand.mockResolvedValue({ kind: "empty" });
    goals.refreshAfterTurn(thread.id);

    await waitForAgentServiceIngressForTest(svc, thread.id);
    for (let i = 0; i < 20 && providerStub.runNativeGoalCommand.mock.calls.length === 0; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    expect(providerStub.runNativeGoalCommand).toHaveBeenCalledWith(`mcode-${thread.id}`, "/goal");
    expect(publishedEvents()).toContainEqual(expect.objectContaining({
      type: AgentEventType.GoalUpdated,
      goal: expect.objectContaining({ status: "complete", objective: "say hi" }),
    }));
    expect(publishedEvents()).toContainEqual(expect.objectContaining({
      type: AgentEventType.GoalCleared,
      reason: "completed",
    }));
  });

  it("post-turn native refresh runs once a provider turn completes", async () => {
    const { svc, goals, providerStub } = await buildService(database);
    const activeGoal: GoalState = {
      threadId: thread.id,
      objective: "say hi",
      status: "active",
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: 0,
      createdAt: Date.now() - 1_000,
      updatedAt: Date.now() - 1_000,
      providerId: "claude",
      source: "claude",
      controls: { canInspect: true, canClear: true },
    };
    providerStub.hasNativeGoalCommand.mockReturnValue(true);
    providerStub.getGoal.mockReturnValue(activeGoal);
    providerStub.runNativeGoalCommand.mockResolvedValue({ kind: "empty" });
    const executionId = await startProviderTurnForTest(svc, thread.id);
    providerStub.emit("event", {
      type: AgentEventType.TurnComplete,
      threadId: thread.id,
      reason: "end_turn",
      costUsd: null,
      tokensIn: 0,
      tokensOut: 0,
    });
    providerStub.emit("event", { type: AgentEventType.Ended, threadId: thread.id, turnExecutionId: executionId });
    await waitForAgentServiceIngressForTest(svc, thread.id);
    await vi.waitFor(() => expect(svc.runtimeAccess().runtimeSnapshots()
      .find((snapshot) => snapshot.threadId === thread.id)?.phase).not.toBe("running"));
    goals.refreshAfterTurn(thread.id);

    await vi.waitFor(() => expect(providerStub.runNativeGoalCommand).toHaveBeenCalledWith(`mcode-${thread.id}`, "/goal"));
  });

  it("post-turn native refresh does not enqueue /goal if a new turn starts after reading the cache", async () => {
    const { svc, goals, providerStub } = await buildService(database);
    const activeGoal: GoalState = {
      threadId: thread.id,
      objective: "say hi",
      status: "active",
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: 0,
      createdAt: Date.now() - 1_000,
      updatedAt: Date.now() - 1_000,
      providerId: "claude",
      source: "claude",
      controls: { canInspect: true, canClear: true },
    };
    let resolveGoal!: (goal: GoalState) => void;
    providerStub.hasNativeGoalCommand.mockReturnValue(true);
    providerStub.getGoal.mockImplementation(() => new Promise<GoalState>((resolve) => {
      resolveGoal = resolve;
    }) as unknown as GoalState);
    goals.refreshAfterTurn(thread.id);

    await new Promise<void>((resolve) => setImmediate(resolve));
    await startProviderTurnForTest(svc, thread.id);
    providerStub.emit("event", {
      type: AgentEventType.TurnStarted,
      threadId: thread.id,
    } satisfies AgentEvent);
    resolveGoal(activeGoal);

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(providerStub.runNativeGoalCommand).not.toHaveBeenCalled();
  });
});
