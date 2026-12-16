import { nativeProviderFixture } from "../../orchestration/__tests__/native-provider-fixture.js";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeEvents from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "bun:sqlite";
import type { WebSocket } from "ws";
import type { AgentEvent } from "@mcode/contracts/events/agent-event";
import type { TurnRequest } from "@mcode/contracts/providers/interfaces";
import type { ScriptedProvider } from "../../orchestration/__tests__/scripted-provider.js";
import type { ProviderRuntimeEvent } from "@mcode/contracts/events/provider-runtime-event";

import { closeAgentTestComposition, createAgentTestComposition } from "../../__tests__/agent-composition-fixture.js";
import { ApplicationDatabaseWriter } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { WorkerOwnedTurnRuntime } from "../../execution/worker-owned-turn-runtime.js";
import { ExecutionThreadWorkerPort } from "../../execution/execution-worker-port.js";
import { AgentService } from "../../orchestration/agent-service.js";
import { testModelCatalog } from "../../__tests__/provider-model-fixture.js";
import { TurnFeatureEffects } from "../../turns/turn-feature-effects.js";
import type { WorkerOwnedProviderEventResult } from "../../../providers/composition/provider-host-ports.js";
import { addClient, removeClient, subscribeClientToThread } from "../../../../application/transport/push.js";
import { RealGitExecutor } from "../../../projects/git/execution/real-git-executor.js";

let composition: Awaited<ReturnType<typeof createAgentTestComposition>>;

describe("AgentService feature composition", () => {
  let database: Database | undefined;
  let workerRuntime: WorkerOwnedTurnRuntime | undefined;
  let databaseWriter: ApplicationDatabaseWriter | undefined;
  let temporaryDirectory: string | undefined;
  let pushClient: WebSocket | undefined;
  const previousDatabasePath = process.env.MCODE_DB_PATH;

  beforeEach(async () => {
    temporaryDirectory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-agent-service-composition-"));
    process.env.MCODE_DB_PATH = NodePath.join(temporaryDirectory, "mcode.db");
    composition = await createAgentTestComposition(temporaryDirectory);
    databaseWriter = composition.databaseWriter;
    database = composition.db;
    workerRuntime = composition.agents.workers;
    await workerRuntime.whenReady();
  });

  afterEach(async () => {
    if (pushClient) removeClient(pushClient);
    pushClient = undefined;
    await closeAgentTestComposition(composition);
    workerRuntime = undefined;
    databaseWriter = undefined;
    database = undefined;
    if (previousDatabasePath === undefined) delete process.env.MCODE_DB_PATH;
    else process.env.MCODE_DB_PATH = previousDatabasePath;
    if (temporaryDirectory) NodeFS.rmSync(temporaryDirectory, { recursive: true, force: true });
    temporaryDirectory = undefined;
  });

  it("constructs AgentService through the feature composition with explicit feature effects", () => {
    expect(composition.agents.featureEffects).toBeInstanceOf(TurnFeatureEffects);
    expect(composition.agentFacade).toBeInstanceOf(AgentService);
  });

  it("shares admitted file evidence and drains runtime pin settlement through the store", async () => {
    let releaseSettlement!: () => void;
    const settlementHeld = new Promise<void>((resolve) => { releaseSettlement = resolve; });
    let settlementStarted = false;
    const git = vi.spyOn(RealGitExecutor.prototype, "exec").mockImplementation(async (args) => {
      if (args[2] !== "for-each-ref") throw new Error("Git capture unavailable in this fixture");
      settlementStarted = true;
      await settlementHeld;
      return { stdout: "", stderr: "" };
    });
    try {
      let sent: TurnRequest | undefined;
      registerFakeCodex(fakeCodexProvider(async (request) => { sent = request; }));
      composition.agents.publication.bind(() => undefined);
      composition.agents.publication.start();
      const workspace = await composition.repositories.projects.workspaces.create("shared-runtime", temporaryDirectory!);
      const thread = await composition.repositories.threads.threads.create(workspace.id, "Shared runtime", "direct", "main", true, "codex");
      await composition.agentFacade.sendMessage({ threadId: thread.id, content: "hello", permissionMode: "default" });
      const request = requireValue(sent, "Expected provider dispatch");
      expect(workerRuntime?.owner.current(thread.id)?.execution).toEqual({
        threadId: thread.id, turnId: request.turnId, executionId: request.turnExecutionId,
      });
      expect(composition.runtime.snapshot(thread.id)).toMatchObject({
        phase: "running", turnExecutionId: request.turnExecutionId,
      });
      const files = composition.agents.evidence;
      expect(files.fence(thread.id, "another-execution", 1)).toBe(false);
      expect(files.fence(thread.id, request.turnExecutionId, 1)).toBe(true);

      await submitCodexEvent(workerRuntime!, request, 1, { type: "turnComplete", threadId: thread.id,
        turnExecutionId: request.turnExecutionId, providerId: "codex", reason: "end_turn", costUsd: null,
        tokensIn: 1, tokensOut: 1 });
      await submitCodexEvent(workerRuntime!, request, 2, { type: "ended", threadId: thread.id,
        turnExecutionId: request.turnExecutionId });
      await waitFor(() => settlementStarted);
      expect(files.fence(thread.id, request.turnExecutionId, 1)).toBe(false);
      const draining = composition.projects.snapshots.pins.drain().then(() => "drained");
      expect(await Promise.race([
        draining, new Promise<string>((resolve) => setImmediate(() => resolve("pending"))),
      ])).toBe("pending");
      releaseSettlement();
      expect(await draining).toBe("drained");
    } finally {
      releaseSettlement();
      await composition.projects.snapshots.pins.drain();
      git.mockRestore();
    }
  });

  it("starts one writer and a fixed execution pool from the opened database", async () => {
    workerRuntime = composition.agents.workers;
    await workerRuntime.whenReady();
    expect(composition.databaseWriter).toBe(databaseWriter);
    expect(() => database?.run("UPDATE workspaces SET name = 'forbidden'"))
      .toThrow(/readonly/i);

    expect(composition.canonicalWriter).toBe(workerRuntime.writer);
    expect(workerRuntime.workerLoss.scheduler).toBe(workerRuntime.scheduler);
    expect(workerRuntime.scheduler.depth()).toMatchObject({
      pending: 0, activeExecutions: 0, workers: [{ index: 0 }, { index: 1 }, { index: 2 }, { index: 3 }],
    });
    const execution = { threadId: "mailbox-thread", turnId: "mailbox-turn", executionId: "mailbox-execution" };
    const claim = workerRuntime.scheduler.claim(execution, 1);
    expect(claim.kind).toBe("claimed");
    if (claim.kind !== "claimed") throw new Error("Execution pool did not admit a claim");
    expect(workerRuntime.scheduler.release(execution, claim.lease)).toBe(true);
    await composition.executionMailbox.close();
    expect(workerRuntime.scheduler.claim(execution, 2)).toEqual({ kind: "shutdown" });
  });

  it("resolves ThreadService when a worktree thread reaches branch validation", async () => {
    const coordinator = composition.turnServices.creation;

    await expect(coordinator.create({
      workspaceId: "missing-workspace",
      title: "Invalid worktree branch",
      mode: "worktree",
      branch: "invalid branch",
      provider: "claude",
      model: "claude-sonnet-4-6",
      permissionMode: "default",
    })).rejects.toThrow("Branch name contains invalid characters: invalid branch");
  });

  it("commits a Codex turn through its execution owner and releases after Ended", async () => {
    const published: AgentEvent[] = [];
    const pushes: Array<{ channel: string; data: unknown }> = [];
    pushClient = capturePushes(pushes);
    let providerError: unknown;
    const provider = fakeCodexProvider(async (request) => {
      try {
      await submitCodexEvent(workerRuntime!, request, 1, { type: "textDelta",
        threadId: request.threadId, turnExecutionId: request.turnExecutionId,
        delta: "owned answer", isFinalResponse: true });
      await submitCodexEvent(workerRuntime!, request, 2, { type: "turnComplete",
        threadId: request.threadId, turnExecutionId: request.turnExecutionId,
        providerId: "codex", reason: "end_turn", costUsd: null, tokensIn: 1, tokensOut: 2,
        totalProcessedTokens: 3, contextWindow: undefined, cacheReadTokens: undefined });
      await submitCodexEvent(workerRuntime!, request, 3, { type: "ended",
        threadId: request.threadId, turnExecutionId: request.turnExecutionId });
      } catch (error) {
        providerError = error;
        throw error;
      }
    });
    registerFakeCodex(provider);
    const registry = composition.agents.publication;
    registry.bind((event) => published.push(event));
    registry.start();
    const workspace = await composition.repositories.projects.workspaces.create("worker-test", temporaryDirectory!);
    const threads = composition.repositories.threads.threads;
    const thread = await threads.create(workspace.id, "Worker turn", "direct", "main", true, "claude");
    await threads.updateSettings(thread.id, { thinking: true });

    await composition.agentFacade.sendMessage({
      threadId: thread.id, content: "hello", provider: "codex", model: "gpt-5.6-luna",
      permissionMode: "full", reasoningLevel: "high", fastMode: false,
    });
    await waitFor(() => workerRuntime?.owner.current(thread.id) === undefined);

    expect(providerError).toBeUndefined();
    expect(threads.findById(thread.id)).toMatchObject({
      provider: "codex", model: "gpt-5.6-luna", permission_mode: "full",
      reasoning_level: "high", fast_mode: false, thinking: true,
    });
    expect(pushes.filter((push) => push.channel === "thread.modelUpdated")).toEqual([
      { type: "push", channel: "thread.modelUpdated", data: { threadId: thread.id, model: "gpt-5.6-luna", provider: "codex" } },
    ]);
    expect(published.map((event) => event.type)).toContain("turnStarted");
    await waitFor(() => canonicalProviderEvents(thread.id).some((event) => event.type === "textDelta" && event.delta === "owned answer")
      && canonicalPayloadTypes(thread.id).includes("turn.completed"));
    expect(composition.runtime.snapshot(thread.id)?.phase).toBe("completed");
    expect(workerRuntime?.scheduler.depth().activeExecutions).toBe(0);
  });

  it.each(["fence", "native"] as const)("captures the %s answer turn through production worker admission", async (source) => {
    let providerError: unknown;
    const markdown = "# Answered plan\n\n## Build\nUse passkeys.";
    const provider = fakeCodexProvider(async (request) => {
      try {
        const content = source === "fence" ? "Summary.\n````mcode-plan\n" + markdown + "\n````" : "Summary.";
        let sequence = 0;
        await submitCodexEvent(workerRuntime!, request, ++sequence, { type: "textDelta", threadId: request.threadId,
          turnExecutionId: request.turnExecutionId, delta: content, isFinalResponse: true });
        await submitCodexEvent(workerRuntime!, request, ++sequence, { type: "message", threadId: request.threadId,
          turnExecutionId: request.turnExecutionId, content, tokens: null }, source === "native" ? { markdown, source } : undefined);
        await submitCodexEvent(workerRuntime!, request, ++sequence, { type: "turnComplete", threadId: request.threadId,
          turnExecutionId: request.turnExecutionId, providerId: "codex", reason: "end_turn", costUsd: null,
          tokensIn: 1, tokensOut: 2 });
        await submitCodexEvent(workerRuntime!, request, ++sequence, { type: "ended", threadId: request.threadId,
          turnExecutionId: request.turnExecutionId });
      } catch (error) {
        providerError = error;
        throw error;
      }
    });
    registerFakeCodex(provider);
    const registry = composition.agents.publication;
    registry.bind(() => undefined);
    registry.start();
    const workspace = await composition.repositories.projects.workspaces.create("worker-plan-test", temporaryDirectory!);
    const thread = await composition.repositories.threads.threads.create(workspace.id, "Plan", "direct", "main", false, "codex");
    await composition.repositories.agents.messages.create(thread.id, "assistant", "```plan-questions\n[]\n```", 1);
    composition.agentFacade;
    await composition.agents.plans.answerQuestions(thread.id, [], "full");
    await waitFor(() => workerRuntime?.owner.current(thread.id) === undefined);
    expect(providerError).toBeUndefined();
    const plans = composition.repositories.planning.plans;
    await waitFor(() => plans.getLatestForThread(thread.id) !== null);
    expect(plans.getLatestForThread(thread.id)).toMatchObject({
      version: 1, title: "Answered plan", contentMd: markdown,
    });
  });

  it("admits a provider-started turn with its opening notice and active lease, then releases it after Ended", async () => {
    const sendTurn = vi.fn(async (request: TurnRequest) => {
      await submitCodexEvent(workerRuntime!, request, 1, { type: "turnComplete", threadId: request.threadId,
        turnExecutionId: request.turnExecutionId, providerId: "codex", reason: "end_turn", costUsd: null,
        tokensIn: 1, tokensOut: 1, totalProcessedTokens: 2, contextWindow: undefined, cacheReadTokens: undefined });
      await submitCodexEvent(workerRuntime!, request, 2, { type: "ended", threadId: request.threadId, turnExecutionId: request.turnExecutionId });
    });
    registerFakeCodex(fakeCodexProvider(sendTurn));
    const publication = composition.agents.publication;
    publication.bind(() => undefined);
    publication.start();
    const workspace = await composition.repositories.projects.workspaces.create("provider-turn", temporaryDirectory!);
    const thread = await composition.repositories.threads.threads.create(workspace.id, "Provider turn", "direct", "main", true, "codex");
    await composition.agentFacade.sendMessage({ threadId: thread.id, content: "start a background task", provider: "codex", model: "gpt-5.5", permissionMode: "full" });
    await waitFor(() => workerRuntime?.owner.current(thread.id) === undefined);

    const authority = composition.authority;
    const { token } = authority.attach({ providerId: "codex", sessionId: `mcode-${thread.id}`, threadId: thread.id, threadControl: true });
    const session = authority.resolve(token);
    if (!session) throw new Error("Provider session was not attached");
    expect(() => authority.authorizeThreadControl(session, "before-opening"))
      .toThrow(expect.objectContaining({ reason: "no_active_turn" }));

    const opening = await composition.runtime.openProviderTurn({ threadId: thread.id, notice: "Background command finished" });
    if (opening.kind !== "opened") throw new Error(`Provider turn was declined: ${opening.reason}`);
    expect(authority.authorizeThreadControl(session, "provider-continuation")).toMatchObject({
      sourceThreadId: thread.id,
      sourceTurnId: opening.routing.turnId,
    });
    const adopted = { threadId: opening.routing.threadId, turnId: opening.routing.turnId, turnExecutionId: opening.routing.executionId } as TurnRequest;
    await submitCodexEvent(workerRuntime!, adopted, 1, { type: "textDelta", threadId: thread.id,
      turnExecutionId: adopted.turnExecutionId, delta: "the task finished", isFinalResponse: true });
    await submitCodexEvent(workerRuntime!, adopted, 2, { type: "turnComplete", threadId: thread.id,
      turnExecutionId: adopted.turnExecutionId, providerId: "codex", reason: "end_turn", costUsd: null,
      tokensIn: 1, tokensOut: 1, totalProcessedTokens: 2, contextWindow: undefined, cacheReadTokens: undefined });
    await submitCodexEvent(workerRuntime!, adopted, 3, { type: "ended", threadId: thread.id, turnExecutionId: adopted.turnExecutionId });
    await waitFor(() => workerRuntime?.owner.current(thread.id) === undefined
      && canonicalPayloadTypes(thread.id).filter((type) => type === "turn.completed").length === 2);

    expect(sendTurn).toHaveBeenCalledTimes(1);
    const notice = (await composition.repositories.agents.messages.listByThread(thread.id, 50)).messages.find((message) => message.content === "Background command finished");
    expect(notice).toMatchObject({ role: "user", systemNotice: { kind: "provider-turn" } });
    expect(composition.runtime.snapshot(thread.id)).toMatchObject({ phase: "completed", turnExecutionId: adopted.turnExecutionId });
    expect(composition.repositories.threads.threads.findById(thread.id)?.model).toBe("gpt-5.5");
    expect(() => authority.authorizeThreadControl(session, "after-ended"))
      .toThrow(expect.objectContaining({ reason: "no_active_turn" }));
  });

  it("admits a provider-started turn that opens while the ended turn is still releasing", async () => {
    const sendTurn = vi.fn(async (request: TurnRequest) => {
      await submitCodexEvent(workerRuntime!, request, 1, { type: "turnComplete", threadId: request.threadId,
        turnExecutionId: request.turnExecutionId, providerId: "codex", reason: "end_turn", costUsd: null,
        tokensIn: 1, tokensOut: 1, totalProcessedTokens: 2, contextWindow: undefined, cacheReadTokens: undefined });
      await submitCodexEvent(workerRuntime!, request, 2, { type: "ended", threadId: request.threadId, turnExecutionId: request.turnExecutionId });
    });
    let releaseFence!: () => void;
    const fenceHeld = new Promise<void>((resolve) => { releaseFence = resolve; });
    const fence = vi.fn(() => fenceHeld);
    registerFakeCodex(fakeCodexProvider(sendTurn, undefined, fence));
    const publication = composition.agents.publication;
    publication.bind(() => undefined);
    publication.start();
    const workspace = await composition.repositories.projects.workspaces.create("provider-turn-releasing", temporaryDirectory!);
    const thread = await composition.repositories.threads.threads.create(workspace.id, "Releasing", "direct", "main", true, "codex");
    await composition.agentFacade.sendMessage({ threadId: thread.id, content: "launch a background agent", provider: "codex", permissionMode: "full" });
    await waitFor(() => fence.mock.calls.length > 0);

    const opening = composition.runtime.openProviderTurn({ threadId: thread.id, notice: "Background agent finished" });
    releaseFence();
    const opened = await opening;
    if (opened.kind !== "opened") throw new Error(`Provider turn was declined: ${opened.reason}`);
    const adopted = { threadId: thread.id, turnId: opened.routing.turnId, turnExecutionId: opened.routing.executionId } as TurnRequest;
    await submitCodexEvent(workerRuntime!, adopted, 1, { type: "turnComplete", threadId: thread.id,
      turnExecutionId: adopted.turnExecutionId, providerId: "codex", reason: "end_turn", costUsd: null,
      tokensIn: 1, tokensOut: 1, totalProcessedTokens: 2, contextWindow: undefined, cacheReadTokens: undefined });
    await submitCodexEvent(workerRuntime!, adopted, 2, { type: "ended", threadId: thread.id, turnExecutionId: adopted.turnExecutionId });
    await waitFor(() => workerRuntime?.owner.current(thread.id) === undefined);
  });

  it("declines a provider-started turn while a user turn holds the thread", async () => {
    let userTurn: TurnRequest | undefined;
    registerFakeCodex(fakeCodexProvider(async (request) => { userTurn = request; }));
    const publication = composition.agents.publication;
    publication.bind(() => undefined);
    publication.start();
    const workspace = await composition.repositories.projects.workspaces.create("provider-turn-busy", temporaryDirectory!);
    const thread = await composition.repositories.threads.threads.create(workspace.id, "Busy", "direct", "main", true, "codex");
    void composition.agentFacade.sendMessage({ threadId: thread.id, content: "long task", provider: "codex", permissionMode: "full" });
    await waitFor(() => workerRuntime?.owner.current(thread.id) !== undefined);

    await expect(composition.runtime.openProviderTurn({ threadId: thread.id, notice: "Background command finished" }))
      .resolves.toEqual({ kind: "declined", reason: "busy" });

    await waitFor(() => userTurn !== undefined);
    const request = requireValue(userTurn, "user turn was not dispatched");
    await submitCodexEvent(workerRuntime!, request, 1, { type: "turnComplete", threadId: thread.id,
      turnExecutionId: request.turnExecutionId, providerId: "codex", reason: "end_turn", costUsd: null,
      tokensIn: 1, tokensOut: 1, totalProcessedTokens: 2, contextWindow: undefined, cacheReadTokens: undefined });
    await submitCodexEvent(workerRuntime!, request, 2, { type: "ended", threadId: thread.id, turnExecutionId: request.turnExecutionId });
    await waitFor(() => workerRuntime?.owner.current(thread.id) === undefined);
  });

  it("declines and stops a provider-started turn on an archived thread", async () => {
    const stopSession = vi.fn(async () => undefined);
    registerFakeCodex(fakeCodexProvider(async () => undefined, stopSession));
    const workspace = await composition.repositories.projects.workspaces.create("provider-turn-stopped", temporaryDirectory!);
    const threads = composition.repositories.threads.threads;
    const thread = await threads.create(workspace.id, "Stopped", "direct", "main", true, "codex");
    await threads.updateStatus(thread.id, "archived");

    await expect(composition.runtime.openProviderTurn({ threadId: thread.id, notice: "Background command finished" }))
      .resolves.toEqual({ kind: "declined", reason: "stopped" });
    await waitFor(() => stopSession.mock.calls.length > 0);
  });

  it.each([false, true])("publishes a session notice through the production progress owner while its SQLite save is held (scoped=%s)", async (scoped) => {
    registerFakeCodex(fakeCodexProvider(async () => undefined));
    const publication = composition.agents.publication;
    const legacyPublications: AgentEvent[] = [];
    publication.bind((event) => legacyPublications.push(event));
    publication.start();
    const pushes: Array<{ channel: string; data: unknown }> = [];
    pushClient = capturePushes(pushes);
    const workspace = await composition.repositories.projects.workspaces.create("notice-owner", temporaryDirectory!);
    const thread = await composition.repositories.threads.threads.create(workspace.id, "Notice turn", "direct", "main", true, "codex");
    subscribeClientToThread(pushClient, thread.id);
    await composition.agentFacade.sendMessage({ threadId: thread.id, content: "hello", provider: "codex", permissionMode: "full" });
    await waitFor(() => workerRuntime?.owner.current(thread.id) !== undefined);
    const writer = composition.canonicalWriter;
    const append = writer.appendAccepted.bind(writer);
    let releaseSave: (() => void) | undefined;
    const held = new Promise<void>((resolve) => { releaseSave = resolve; });
    const heldAppend: typeof writer.appendAccepted = async (...args) => { await held; return append(...args); };
    const heldWrite = vi.spyOn(writer, "appendAccepted").mockImplementation(heldAppend);
    const event: Extract<AgentEvent, { type: "system" }> = { type: "system", threadId: thread.id,
      ...(scoped ? { turnExecutionId: workerRuntime?.owner.current(thread.id)?.execution.executionId } : {}),
      subtype: "provider.notice.warning", message: "Session warning",
      systemNotice: { kind: "diagnostic", presentation: "timeline", scope: "session", sessionId: "notice-session" } };
    let messageId = "";
    try {
      const sourceExecutionId = event.turnExecutionId;
      messageId = workerRuntime!.progress!.acceptThreadSystemObservation(event).messageId;
      expect(event.turnExecutionId).toBe(sourceExecutionId);
      expect(messageId).not.toBe("");
      expect(composition.repositories.agents.messages.findById(messageId)).toBeUndefined();
      expect(pushes.filter((push) => push.channel === "agent.canonical").map((push) => JSON.stringify(push.data)))
        .toContainEqual(expect.stringContaining(messageId));
      expect(legacyPublications.filter((published) => published.type === "system" && published.message === event.message)).toHaveLength(0);
    } finally {
      releaseSave?.();
      await waitFor(() => workerRuntime?.progress?.depth().pending === 0);
      heldWrite.mockRestore();
    }
    expect(composition.repositories.agents.messages.findById(messageId)).toMatchObject({ content: "Session warning" });
  });

  it("credits the completed turn's reply to the session its provider reported", async () => {
    const provider = fakeCodexProvider(async (request) => {
      composition.repositories.threads.threads.updateSdkSessionId(request.threadId, "codex", "codex-native");
      await submitCodexEvent(workerRuntime!, request, 1, { type: "textDelta",
        threadId: request.threadId, turnExecutionId: request.turnExecutionId,
        delta: "owned answer", isFinalResponse: true });
      await submitCodexEvent(workerRuntime!, request, 2, { type: "turnComplete",
        threadId: request.threadId, turnExecutionId: request.turnExecutionId,
        providerId: "codex", reason: "end_turn", costUsd: null, tokensIn: 1, tokensOut: 2,
        totalProcessedTokens: 3, contextWindow: undefined, cacheReadTokens: undefined });
      await submitCodexEvent(workerRuntime!, request, 3, { type: "ended",
        threadId: request.threadId, turnExecutionId: request.turnExecutionId });
    });
    registerFakeCodex(provider);
    const registry = composition.agents.publication;
    registry.bind(() => undefined);
    registry.start();
    const workspace = await composition.repositories.projects.workspaces.create("worker-watermark", temporaryDirectory!);
    const thread = await composition.repositories.threads.threads.create(workspace.id, "Worker watermark", "direct", "main", true, "claude");

    await composition.agentFacade.sendMessage({
      threadId: thread.id, content: "hello", provider: "codex", model: "gpt-5.6-luna",
      permissionMode: "full", reasoningLevel: "high", fastMode: false,
    });
    await waitFor(() => workerRuntime?.owner.current(thread.id) === undefined);

    // The save that persists the reply lands after the owner releases, so wait for it before reading.
    const replyOf = () => composition.repositories.agents.messages.listIncludingInternal(thread.id).find((message) => message.role === "assistant");
    await waitFor(() => replyOf() !== undefined);
    const replySequence = replyOf()!.sequence;
    const sessions = composition.repositories.threads.providerSessions;
    await waitFor(() => sessions.find(thread.id, "codex")?.lastSeenSequence === replySequence);
    expect(sessions.find(thread.id, "codex")).toMatchObject({ sessionId: "codex-native", lastSeenSequence: replySequence });
  });

  it("returns from Stop after a durable worker terminal that preserves partial text", async () => {
    const published: AgentEvent[] = [];
    const stopProvider = vi.fn(async () => undefined);
    const provider = fakeCodexProvider(async (request) => {
      await submitCodexEvent(workerRuntime!, request, 1, { type: "textDelta",
        threadId: request.threadId, turnExecutionId: request.turnExecutionId,
        delta: "partial answer", isFinalResponse: true });
    }, stopProvider);
    registerFakeCodex(provider);
    const registry = composition.agents.publication;
    registry.bind((event) => published.push(event));
    registry.start();
    const workspace = await composition.repositories.projects.workspaces.create("worker-stop", temporaryDirectory!);
    const thread = await composition.repositories.threads.threads.create(workspace.id, "Worker stop", "direct", "main", true, "codex");
    const service = composition.agentFacade;

    await service.sendMessage({ threadId: thread.id, content: "hello", permissionMode: "default" });
    const stopped = await service.stopSession(thread.id, { by: "user" });

    expect(stopped.status).toBe("cancelled");
    expect(stopProvider).toHaveBeenCalledWith(`mcode-${thread.id}`);
    // Stop returns once the ending is saved; the worker releases after the file check.
    await waitFor(() => workerRuntime?.owner.current(thread.id) === undefined);
  }, 15_000);

  it("confirms a stopped turn without assistant text through its durable terminal push", async () => {
    registerFakeCodex(fakeCodexProvider(async () => undefined));
    const registry = composition.agents.publication;
    registry.bind(() => undefined);
    registry.start();
    const workspace = await composition.repositories.projects.workspaces.create("worker-empty-stop", temporaryDirectory!);
    const thread = await composition.repositories.threads.threads.create(workspace.id, "Empty worker stop", "direct", "main", true, "codex");
    const service = composition.agentFacade;

    await service.sendMessage({ threadId: thread.id, content: "hello", permissionMode: "default" });
    const stopped = await service.stopSession(thread.id, { by: "user" });

    expect(stopped.status).toBe("cancelled");
    expect(composition.repositories.agents.messages.listByThread(thread.id, 10).messages.map((message) => message.role))
      .toEqual(["user"]);
    await waitFor(() => workerRuntime?.owner.current(thread.id) === undefined);
  }, 15_000);

  it("publishes a provider cancelled Ended event from the worker terminal receipt", async () => {
    const published: AgentEvent[] = [];
    const provider = fakeCodexProvider(async (request) => {
      await submitCodexEvent(workerRuntime!, request, 1, { type: "ended",
        threadId: request.threadId, turnExecutionId: request.turnExecutionId, outcome: "cancelled" });
    });
    registerFakeCodex(provider);
    const registry = composition.agents.publication;
    registry.bind((event) => published.push(event));
    registry.start();
    const workspace = await composition.repositories.projects.workspaces.create("worker-cancelled", temporaryDirectory!);
    const thread = await composition.repositories.threads.threads.create(workspace.id, "Provider cancelled", "direct", "main", true, "codex");

    await composition.agentFacade.sendMessage({ threadId: thread.id,
      content: "hello", permissionMode: "default" });
    await waitFor(() => workerRuntime?.owner.current(thread.id) === undefined);

    expect(published.map((event) => event.type)).toContain("turnStarted");
    expect(composition.runtime.snapshot(thread.id)?.phase).toBe("interrupted");
    await waitFor(() => canonicalPayloadTypes(thread.id).includes("turn.interrupted"));
  }, 15_000);

  it("records a provider interruption during graceful stopAll as app_closed", async () => {
    let running: TurnRequest | undefined;
    registerFakeCodex(fakeCodexProvider(async (request) => {
      running = request;
    }, async () => {
      const request = requireValue(running, "Expected a running Codex turn");
      await submitCodexEvent(workerRuntime!, request, 1, { type: "ended",
        threadId: request.threadId, turnExecutionId: request.turnExecutionId, outcome: "cancelled" });
    }));
    const registry = composition.agents.publication;
    registry.bind(() => undefined);
    registry.start();
    const workspace = await composition.repositories.projects.workspaces.create("worker-shutdown", temporaryDirectory!);
    const thread = await composition.repositories.threads.threads.create(workspace.id, "Worker shutdown", "direct", "main", true, "codex");
    const service = composition.agentFacade;

    await service.sendMessage({ threadId: thread.id, content: "hello", permissionMode: "default" });
    await service.stopAll();

    await waitFor(() => canonicalPayloadTypes(thread.id).includes("turn.interrupted"));
    expect(canonicalTurnEndings(thread.id)).toEqual([{ outcome: "interrupted", cause: "app_closed" }]);
  }, 15_000);

  it("finishes the exact owned turn when canonical delivery fails after provider send", async () => {
    let sent: TurnRequest | undefined;
    let reportFailure: ((routing: { threadId: string; turnId: string;
      executionId: string; deliveryAttempt: number }, error: Error) => void | Promise<void>) | undefined;
    const provider = fakeCodexProvider(async (request) => {
      sent = request;
    });
    Object.assign(provider, {
      setCanonicalTurnDeliveryFailureHandler: (handler: NonNullable<typeof reportFailure>) => {
        reportFailure = handler;
      },
    });
    registerFakeCodex(provider);
    const registry = composition.agents.publication;
    const published: AgentEvent[] = [];
    registry.bind((event) => published.push(event));
    registry.start();
    const workspace = await composition.repositories.projects.workspaces.create("worker-delivery", temporaryDirectory!);
    const thread = await composition.repositories.threads.threads.create(workspace.id, "Delivery failure", "direct", "main", true, "codex");

    await composition.agentFacade.sendMessage({ threadId: thread.id,
      content: "hello", permissionMode: "default" });
    if (!sent || !reportFailure) throw new Error("Expected an exact canonical delivery route");
    const routing = { threadId: sent.threadId, turnId: sent.turnId,
      executionId: sent.turnExecutionId, deliveryAttempt: 1 };
    await reportFailure({ ...routing, deliveryAttempt: 2 }, new Error("stale attempt"));
    expect(workerRuntime?.owner.current(thread.id)).toBeDefined();
    await reportFailure(routing, new Error("canonical sink failed"));
    await waitFor(() => workerRuntime?.owner.current(thread.id) === undefined);

    expect(composition.runtime.snapshot(thread.id)?.phase).toBe("errored");
    expect(workerRuntime?.scheduler.depth().activeExecutions).toBe(0);
  });

  it("keeps explicit Stop ownership when its fenced Copilot delivery rejects after cancellation seals", async () => {
    let sent: TurnRequest | undefined;
    let reportFailure: ((routing: { threadId: string; turnId: string;
      executionId: string; deliveryAttempt: number }, error: Error) => Promise<void>) | undefined;
    const provider = Object.assign(fakeCodexProvider(async (request) => { sent = request; }), {
      id: "copilot" as const, descriptor: { id: "copilot" as const, capabilities: [] },
      setCanonicalTurnDeliveryFailureHandler: (handler: NonNullable<typeof reportFailure>) => { reportFailure = handler; },
    });
    registerFakeCodex(provider);
    const service = composition.agentFacade;
    const publication = composition.agents.publication;
    publication.bind(() => undefined); publication.start();
    const workspace = await composition.repositories.projects.workspaces.create("worker-stop-delivery", temporaryDirectory!);
    const thread = await composition.repositories.threads.threads.create(workspace.id, "Stop ownership", "direct", "main", true, "copilot");
    await service.sendMessage({ threadId: thread.id, content: "hello", permissionMode: "full", provider: "copilot", model: "gpt-4.1" });
    const request = requireValue(sent, "Expected Copilot dispatch");
    const failure = requireValue(reportFailure, "Expected Copilot delivery handler");
    const runtime = requireValue(workerRuntime, "Expected owned runtime");
    const recover = vi.spyOn(runtime, "recoverRejected");
    const routing = { threadId: request.threadId, turnId: request.turnId,
      executionId: request.turnExecutionId, deliveryAttempt: 1 };
    await failure({ ...routing, deliveryAttempt: 2 }, new Error("stale failure"));
    await failure({ ...routing, turnId: "stale-turn" }, new Error("stale failure"));
    await failure({ ...routing, executionId: "stale-execution" }, new Error("stale failure"));
    const files = composition.agents.evidence;
    const seal = files.seal.bind(files);
    let lateFailure: Promise<void> | undefined;
    const sealing = vi.spyOn(files, "seal").mockImplementation((input) => {
      const frozen = seal(input);
      if (input.outcome === "cancelled" && input.executionId === request.turnExecutionId) {
        expect(runtime.providerEvents.resolve(request.turnExecutionId, "copilot").kind).toBe("rejected");
        lateFailure = failure(routing, new Error("Canonical event execution is no longer admitted"));
      }
      return frozen;
    });
    const result = await service.stopSession(thread.id, { by: "user" });
    await requireValue(lateFailure, "Expected post-fence delivery rejection");
    expect(result).toMatchObject({ status: "cancelled", snapshot: {
      threadId: thread.id, turnExecutionId: request.turnExecutionId, phase: "cancelled" } });
    expect(sealing.mock.calls.map(([input]) => input.outcome)).toEqual(["cancelled"]);
    expect(recover).not.toHaveBeenCalled();
    await waitFor(() => service.runtimeAccess().activeTurnThreadIds().length === 0 && runtime.owner.current(thread.id) === undefined);
    await waitFor(() => canonicalPayloadTypes(thread.id).includes("turn.cancelled"));
    expect(database?.query("SELECT status FROM canonical_agent_turns WHERE execution_id=?").get(request.turnExecutionId)).toEqual({ status: "Cancelled" });
    expect(canonicalPayloadTypes(thread.id).filter((type) => ["turn.completed", "turn.cancelled", "turn.errored", "turn.interrupted"].includes(type))).toEqual(["turn.cancelled"]);
    await service.sendMessage({ threadId: thread.id, content: "follow-up", permissionMode: "full", provider: "copilot", model: "gpt-4.1" });
    expect(runtime.owner.current(thread.id)?.execution.executionId).not.toBe(request.turnExecutionId);
    expect(service.runtimeAccess().activeTurnThreadIds()).toEqual([thread.id]);
    expect((await service.stopSession(thread.id, { by: "user" })).status).toBe("cancelled");
    expect(recover).not.toHaveBeenCalled();
  });

  it("joins a genuine delivery failure admitted before Stop and preserves its errored outcome", async () => {
    let sent: TurnRequest | undefined;
    let reportFailure: ((routing: { threadId: string; turnId: string;
      executionId: string; deliveryAttempt: number }, error: Error) => Promise<void>) | undefined;
    const provider = Object.assign(fakeCodexProvider(async (request) => { sent = request; }), {
      id: "copilot" as const, descriptor: { id: "copilot" as const, capabilities: [] },
      setCanonicalTurnDeliveryFailureHandler: (handler: NonNullable<typeof reportFailure>) => { reportFailure = handler; },
    });
    registerFakeCodex(provider);
    const service = composition.agentFacade;
    const publication = composition.agents.publication;
    publication.bind(() => undefined); publication.start();
    const workspace = await composition.repositories.projects.workspaces.create("worker-failure-before-stop", temporaryDirectory!);
    const thread = await composition.repositories.threads.threads.create(workspace.id, "Failure ownership", "direct", "main", true, "copilot");
    await service.sendMessage({ threadId: thread.id, content: "hello", permissionMode: "full", provider: "copilot", model: "gpt-4.1" });
    const request = requireValue(sent, "Expected Copilot dispatch");
    const failure = requireValue(reportFailure, "Expected Copilot delivery handler");
    const runtime = requireValue(workerRuntime, "Expected owned runtime");
    const fence = runtime.providerEvents.fence.bind(runtime.providerEvents);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(runtime.providerEvents, "fence").mockImplementationOnce(async (execution) => { await fence(execution); await held; });
    const recover = vi.spyOn(runtime, "recoverRejected");
    const stop = vi.spyOn(runtime.owner, "stop");
    const files = composition.agents.evidence;
    const sealing = vi.spyOn(files, "seal");
    const failed = failure({ threadId: request.threadId, turnId: request.turnId,
      executionId: request.turnExecutionId, deliveryAttempt: 1 }, new Error("Canonical event execution is no longer admitted"));
    const stopped = service.stopSession(thread.id, { by: "user" });
    release();
    await failed;
    const result = await stopped;
    expect(result).toMatchObject({ status: "already-terminal", snapshot: {
      threadId: thread.id, turnExecutionId: request.turnExecutionId, phase: "errored" } });
    expect(sealing.mock.calls.map(([input]) => input.outcome)).toEqual(["errored"]);
    expect(stop).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();
    expect(service.runtimeAccess().activeTurnThreadIds()).toEqual([]);
    expect(runtime.owner.current(thread.id)).toBeUndefined();
    await waitFor(() => canonicalPayloadTypes(thread.id).includes("turn.errored"));
    expect(database?.query("SELECT status FROM canonical_agent_turns WHERE execution_id=?").get(request.turnExecutionId)).toEqual({ status: "Errored" });
    expect(canonicalPayloadTypes(thread.id).filter((type) => ["turn.completed", "turn.cancelled", "turn.errored", "turn.interrupted"].includes(type))).toEqual(["turn.errored"]);
  });

  it("admits seven concurrent owned turns and releases each terminal", async () => {
    const provider = fakeCodexProvider(async (request) => {
      await submitCodexEvent(workerRuntime!, request, 1, { type: "turnComplete",
        threadId: request.threadId, turnExecutionId: request.turnExecutionId,
        providerId: "codex", reason: "end_turn", costUsd: null, tokensIn: 1, tokensOut: 1 });
      await submitCodexEvent(workerRuntime!, request, 2, { type: "ended",
        threadId: request.threadId, turnExecutionId: request.turnExecutionId });
    });
    registerFakeCodex(provider);
    const registry = composition.agents.publication;
    const published: AgentEvent[] = [];
    registry.bind((event) => published.push(event));
    registry.start();
    const workspace = await composition.repositories.projects.workspaces.create("worker-concurrent", temporaryDirectory!);
    const threads = await Promise.all(Array.from({ length: 7 }, (_, index) =>
      composition.repositories.threads.threads.create(workspace.id, `Concurrent ${index}`, "direct", "main", true, "codex")));
    const service = composition.agentFacade;

    await Promise.all(threads.map((thread) => service.sendMessage({ threadId: thread.id,
      content: "hello", permissionMode: "default" })));
    await waitFor(() => threads.every((thread) => workerRuntime?.owner.current(thread.id) === undefined));

    expect(published.filter((event) => event.type === "turnStarted")).toHaveLength(7);
    expect(threads.every((thread) => composition.runtime.snapshot(thread.id)?.phase === "completed")).toBe(true);
    expect(workerRuntime?.scheduler.depth().activeExecutions).toBe(0);
  });

  it("drops an optional rejected event and keeps its turn running until native completion", async () => {
    let sent: TurnRequest | undefined;
    let dropped: WorkerOwnedProviderEventResult | undefined;
    const runtime = requireValue(workerRuntime, "Expected worker runtime");
    const provider = fakeCodexProvider(async (request) => {
      sent = request;
      dropped = await submitCodexEvent(runtime, request, 1, { type: "turnStarted",
        threadId: request.threadId, turnExecutionId: request.turnExecutionId });
    });
    registerFakeCodex(provider);
    const registry = composition.agents.publication;
    registry.bind(() => undefined);
    registry.start();
    const workspace = await composition.repositories.projects.workspaces.create("worker-optional-rejected", temporaryDirectory!);
    const thread = await composition.repositories.threads.threads.create(workspace.id, "Dropped observation", "direct", "main", true, "codex");

    await composition.agentFacade.sendMessage({ threadId: thread.id,
      content: "hello", permissionMode: "default" });
    const request = requireValue(sent, "Expected provider dispatch");
    expect(dropped).toMatchObject({ commit: { outcome: "dropped", reason: "projection-rejected" }, providerEvents: [] });
    expect(runtime.owner.current(thread.id)?.execution.executionId).toBe(request.turnExecutionId);
    expect(composition.runtime.snapshot(thread.id)?.phase).toBe("running");
    expect(runtime.scheduler.depth().activeExecutions).toBe(1);

    await submitCodexEvent(runtime, request, 2, { type: "turnComplete", threadId: thread.id,
      turnExecutionId: request.turnExecutionId, providerId: "codex", reason: "end_turn",
      costUsd: null, tokensIn: 1, tokensOut: 1 });
    await submitCodexEvent(runtime, request, 3, { type: "ended", threadId: thread.id,
      turnExecutionId: request.turnExecutionId });
    await waitFor(() => runtime.owner.current(thread.id) === undefined);
    expect(composition.runtime.snapshot(thread.id)?.phase).toBe("completed");
    expect(runtime.scheduler.depth().activeExecutions).toBe(0);
    await waitFor(() => canonicalPayloadTypes(thread.id).includes("turn.completed"));
    expect(canonicalPayloadTypes(thread.id).filter((type) => ["turn.completed", "turn.cancelled", "turn.errored", "turn.interrupted"].includes(type)))
      .toEqual(["turn.completed"]);
  });

  it("interrupts and releases a rejected mandatory terminal whose ordinal cannot be replayed", async () => {
    let reportFailure: ((routing: { threadId: string; turnId: string;
      executionId: string; deliveryAttempt: number }, error: Error) => void | Promise<void>) | undefined;
    let rejected: Error | undefined;
    let sent: TurnRequest | undefined;
    const runtime = requireValue(workerRuntime, "Expected worker runtime");
    const recover = vi.spyOn(runtime, "recoverRejected");
    const provider = fakeCodexProvider(async (request) => {
      sent = request;
      await submitCodexEvent(runtime, request, 1, { type: "textDelta", threadId: request.threadId,
        turnExecutionId: request.turnExecutionId, delta: "Text without its required message boundary" });
      try {
        // A mandatory terminal with unclassified text is rejected after its mailbox ordinal is admitted.
        await submitCodexEvent(runtime, request, 2, { type: "error", threadId: request.threadId,
          turnExecutionId: request.turnExecutionId, error: "Native provider failure", failure: { kind: "fatal" } });
      } catch (error) {
        if (!reportFailure || !(error instanceof Error)) throw error;
        rejected = error;
        await reportFailure({ threadId: request.threadId, turnId: request.turnId,
          executionId: request.turnExecutionId, deliveryAttempt: 1 }, error);
      }
    });
    Object.assign(provider, { setCanonicalTurnDeliveryFailureHandler: (handler: NonNullable<typeof reportFailure>) => {
      reportFailure = handler;
    } });
    registerFakeCodex(provider);
    const registry = composition.agents.publication;
    registry.bind(() => undefined);
    registry.start();
    const workspace = await composition.repositories.projects.workspaces.create("worker-rejected", temporaryDirectory!);
    const thread = await composition.repositories.threads.threads.create(workspace.id, "Rejected event", "direct", "main", true, "codex");

    await composition.agentFacade.sendMessage({ threadId: thread.id,
      content: "hello", permissionMode: "default" });
    await waitFor(() => workerRuntime?.owner.current(thread.id) === undefined);

    const request = requireValue(sent, "Expected provider dispatch");
    expect(rejected?.message).toBe("Execution worker rejected command: invalid-event-routing");
    expect(recover).toHaveBeenCalledTimes(1);
    expect(recover).toHaveBeenCalledWith({ threadId: thread.id, turnId: request.turnId, executionId: request.turnExecutionId });
    expect(composition.runtime.snapshot(thread.id)).toMatchObject({
      phase: "interrupted", turnExecutionId: request.turnExecutionId });
    expect(workerRuntime?.scheduler.depth().activeExecutions).toBe(0);
    await waitFor(() => canonicalPayloadTypes(thread.id).includes("turn.interrupted"));
    expect(canonicalPayloadTypes(thread.id).filter((type) => ["turn.completed", "turn.cancelled", "turn.errored", "turn.interrupted"].includes(type)))
      .toEqual(["turn.interrupted"]);
    expect(database?.query("SELECT status FROM canonical_agent_turns WHERE execution_id=?").get(request.turnExecutionId))
      .toEqual({ status: "Interrupted" });
  });

  it("releases a crashed execution while a peer remains runnable", async () => {
    const provider = fakeCodexProvider(async (request) => {
      void request;
    });
    registerFakeCodex(provider);
    const registry = composition.agents.publication;
    registry.bind(() => undefined);
    registry.start();
    const workspace = await composition.repositories.projects.workspaces.create("worker-crash", temporaryDirectory!);
    const threads = composition.repositories.threads.threads;
    const lost = await threads.create(workspace.id, "Lost worker", "direct", "main", true, "codex");
    const peer = await threads.create(workspace.id, "Peer worker", "direct", "main", true, "codex");
    const service = composition.agentFacade;
    await service.sendMessage({ threadId: lost.id, content: "one", permissionMode: "default" });
    await service.sendMessage({ threadId: peer.id, content: "two", permissionMode: "default" });
    const assignment = requireValue(workerRuntime?.owner.current(lost.id), "Expected lost execution owner");
    const peerAssignment = requireValue(workerRuntime?.owner.current(peer.id), "Expected peer execution owner");
    expect(assignment.lease.workerIndex).not.toBe(peerAssignment.lease.workerIndex);

    const ports = (workerRuntime as unknown as { initialWorkers: ExecutionThreadWorkerPort[] }).initialWorkers;
    const crashed = requireValue(ports[assignment.lease.workerIndex], "Lost worker port was not found");
    crashed.terminate();
    crashed.onclose?.();
    await waitFor(() => workerRuntime?.owner.current(lost.id) === undefined);
    expect(await workerRuntime?.workerLoss.waitForRecovery(assignment.lease.workerIndex))
      .toMatchObject({ kind: "recovered" });

    expect(composition.runtime.snapshot(lost.id)?.phase).toBe("interrupted");
    await waitFor(() => canonicalPayloadTypes(lost.id).includes("turn.interrupted"));
    expect(database?.query("SELECT status FROM canonical_agent_turns WHERE execution_id=?").get(assignment.execution.executionId))
      .toEqual({ status: "Interrupted" });
    expect(workerRuntime?.owner.current(peer.id)?.execution.executionId).toBe(peerAssignment.execution.executionId);
    expect((await service.stopSession(peer.id, { by: "user" })).status).toBe("cancelled");
  });

  function registerFakeCodex(provider: ScriptedProvider): void {
    Object.assign(composition.providerResources.nativeRegistry, nativeProviderFixture({
      resolve: () => provider, resolveAll: () => [provider], shutdown: async () => undefined,
    }));
    vi.spyOn(composition.providerRuntime.availability, "assertUsable").mockReturnValue(undefined);
  }
});

function fakeCodexProvider(
  sendTurn: (request: TurnRequest) => Promise<void>,
  stopSession: (sessionId: string) => Promise<void> = async () => undefined,
  fenceCanonicalTurnEvents: () => Promise<void> = async () => undefined,
): ScriptedProvider {
  return Object.assign(new NodeEvents.EventEmitter(), {
    id: "codex" as const,
    descriptor: { id: "codex" as const, capabilities: [] },
    supportsCompletion: false,

    maxInputCharactersPerTurn: 16000,

    sendTurn,
    stopSession,
    shutdown: () => undefined,
    listModels: testModelCatalog.listModels,
    setCanonicalTurnDeliveryFailureHandler: () => undefined,
    fenceCanonicalTurnEvents,
    retireCanonicalTurnEvents: async () => undefined,
  });
}

async function submitCodexEvent(
  runtime: WorkerOwnedTurnRuntime,
  request: TurnRequest,
  sequence: number,
  event: AgentEvent,
  planCapture?: ProviderRuntimeEvent["planCapture"],
): Promise<WorkerOwnedProviderEventResult> {
  const route = runtime.providerEvents.resolve(request.turnExecutionId, "codex");
  if (route.kind !== "worker") throw new Error("Codex turn did not bind its worker route");
  const itemId = `codex:${request.turnExecutionId}:item:${sequence}`;
  const eventId = `codex:${request.turnExecutionId}:event:${sequence}`;
  const timestamp = new Date().toISOString();
  return await route.submit({ threadId: request.threadId, turnId: request.turnId,
    executionId: request.turnExecutionId, phase: "running", deliveryAttempt: 1, batchId: eventId,
    events: [{ eventId, sourceProviderId: "codex", sourceIdentities: [], sourceSequence: sequence,
      providerTimestamp: timestamp,
      routing: { threadId: request.threadId, turnId: request.turnId,
        executionId: request.turnExecutionId, itemId },
      payload: { type: "item.recorded", item: { id: itemId, threadId: request.threadId,
        turnId: request.turnId, kind: "system", providerIdentities: [],
        payload: { projection: "providerRuntimeEvent", runtimeEvent: { event, ...(planCapture ? { planCapture } : {}) } },
        createdAt: timestamp, updatedAt: timestamp } } }],
  });
}



function canonicalProviderEvents(threadId: string): AgentEvent[] {
  return canonicalEnvelopes(threadId).flatMap((envelope) => {
    const item = envelope.payload?.item;
    const event = item?.payload?.projection === "providerRuntimeEvent" ? item.payload.runtimeEvent?.event : undefined;
    return event ? [event as AgentEvent] : [];
  });
}

function canonicalTurnEndings(threadId: string): unknown[] {
  return (composition.db.query("SELECT ending_json FROM canonical_agent_turns WHERE thread_id=?")
    .all(threadId) as Array<{ ending_json: string | null }>)
    .map((row) => row.ending_json === null ? null : JSON.parse(row.ending_json));
}

function canonicalPayloadTypes(threadId: string): string[] {
  return canonicalEnvelopes(threadId).map((envelope) => envelope.payload?.type).filter((type): type is string => typeof type === "string");
}

function canonicalEnvelopes(threadId: string): Array<{ payload?: { type?: unknown; item?: { payload?: { projection?: unknown; runtimeEvent?: { event?: unknown } } } } }> {
  return (composition.db.query("SELECT envelope_json FROM canonical_agent_events WHERE thread_id=? ORDER BY accepted_sequence")
    .all(threadId) as Array<{ envelope_json: string }>)
    .map((row) => JSON.parse(row.envelope_json));
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 1000; index++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition");
}

function capturePushes(pushes: Array<{ channel: string; data: unknown }>): WebSocket {
  const client = { OPEN: 1, readyState: 1, bufferedAmount: 0,
    send: (payload: string, complete: (error?: Error) => void) => {
      const message = JSON.parse(payload) as { channel: string; data: unknown };
      pushes.push(message);
      complete();
    } } as unknown as WebSocket;
  addClient(client);
  return client;
}

function requireValue<T>(value: T | undefined, message: string): T {
  if (value === undefined) throw new Error(message);
  return value;
}
