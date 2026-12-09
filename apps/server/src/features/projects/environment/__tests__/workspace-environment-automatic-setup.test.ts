import "reflect-metadata";
import * as NodeCrypto from "node:crypto";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeNet from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceEnvironmentAction } from "@mcode/contracts/models/workspace-environment";
import type { ThreadStartupAction } from "@mcode/contracts/thread-startup";
import { createOwnedTestDatabase } from "../../testing/owned-test-database.js";
import { openReadOnlyDatabase } from "../../../../runtime/persistence/sqlite/read-only-database.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { ThreadStartupRepo } from "../../../thread-startup/persistence/thread-startup-repo.js";
import { ThreadStartupService } from "../../../thread-startup/thread-startup-service.js";
import { InMemoryPtyHostAdapter } from "../../../terminal/testing/in-memory-pty-host-adapter.js";
import { actionTerminalTestFixture, ACTION_TEST_THREAD, ACTION_TEST_WORKSPACE } from "../../../terminal/testing/action-terminal-test-fixture.js";
import { TERMINAL_BACKEND_TOKEN } from "../../../terminal/backends/terminal-backend.js";
import { ProjectActionService, PROJECT_ACTION_CLOCK_TOKEN, PROJECT_ACTION_RUN_ID_FACTORY_TOKEN } from "../project-action-service.js";
import { ProjectActionRunRepo } from "../persistence/project-action-run-repo.js";
import { WorkspaceEnvironmentService } from "../workspace-environment-service.js";
import { StartupFixService, type StartupFixDeps } from "../../../startup-fix/startup-fix-service.js";
import { StartupFixStore } from "../../../startup-fix/startup-fix-store.js";
import { CanonicalAgentStore } from "../../../agents/canonical/canonical-agent-store.js";
import { MessageRepo } from "../../../agents/conversation/persistence/message-repo.js";
import type { TurnRuntimePhase } from "@mcode/contracts/models/turn-runtime";
import { ThreadStartupFetchDecisions } from "../../../thread-startup/thread-startup-fetch-decisions.js";
import { StartupFixOutcomeObserver } from "../../../startup-fix/startup-fix-outcome-observer.js";
import type { CanonicalAgentEventEnvelope } from "@mcode/contracts/compat/agent-model";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const slot = { threadId: ACTION_TEST_THREAD, actionId: "install" };
const eventually = (assertion: () => void) => vi.waitFor(assertion, { timeout: 2000, interval: 5 });

class StartupHost extends InMemoryPtyHostAdapter {
  override async write(ptyId: string, data: string): Promise<void> {
    const sessionId = this.routes.get(ptyId)?.hostSessionId;
    await super.write(ptyId, data);
    if (sessionId !== undefined && data === "\u0003") this.emitExit(sessionId, 130);
  }
}

function action(id: string, script = "echo ready"): WorkspaceEnvironmentAction {
  return { id, name: id, command: { default: script }, runOnStartup: true };
}

async function harness({ actions = [action("install")], shared = false, managed = true, legacy = false }:
  { actions?: WorkspaceEnvironmentAction[]; shared?: boolean; managed?: boolean; legacy?: boolean } = {}) {
  const fixtureRoot = NodePath.resolve("../..", ".dev/fixture-repo");
  await NodeFSPromises.mkdir(fixtureRoot, { recursive: true });
  const root = await NodeFSPromises.mkdtemp(NodePath.join(fixtureRoot, "startup-"));
  const owned = createOwnedTestDatabase();
  owned.db.prepare("INSERT INTO workspaces (id, name, path, provider_config) VALUES (?, 'Fixture', ?, '{}')")
    .run(ACTION_TEST_WORKSPACE, root);
  owned.db.prepare("INSERT INTO threads (id, workspace_id, title, mode, branch, worktree_managed, worktree_path, provider) VALUES (?, ?, 'First turn', 'worktree', 'main', ?, ?, 'claude')")
    .run(ACTION_TEST_THREAD, ACTION_TEST_WORKSPACE, Number(managed), root);
  const reader = openReadOnlyDatabase(owned.db.filename);
  const threads = new ThreadRepo(reader, owned.writer);
  const startups = new ThreadStartupService(new ThreadStartupRepo(reader, owned.writer), owned.writer);
  const host = new StartupHost("1");
  const creates = vi.spyOn(host, "create");
  const fixture = actionTerminalTestFixture(host, root, {
    id: "certified:windows-powershell-7", name: "PowerShell 7", executable: "pwsh.exe",
    arguments: [], source: "certified", platform: "windows",
  });
  const options = {
    mcodeDir: NodePath.join(root, "data"), platform: "windows" as const,
    threads, workspaces: fixture.workspaces, terminalCommands: fixture.commands,
    threadStartups: startups, database: reader, databaseWriter: owned.writer,
    projectActions: () => projectActions,
  };
  const service = new WorkspaceEnvironmentService(options);
  const projectActions = new ProjectActionService(
    new ProjectActionRunRepo(reader, owned.writer), service, threads, fixture.backend,
  );
  fixture.scope.registerInstance(WorkspaceEnvironmentService, service);
  fixture.scope.registerInstance(TERMINAL_BACKEND_TOKEN, fixture.backend);
  fixture.scope.registerInstance(PROJECT_ACTION_CLOCK_TOKEN, () => new Date());
  fixture.scope.registerInstance(PROJECT_ACTION_RUN_ID_FACTORY_TOKEN, NodeCrypto.randomUUID);
  const document = legacy
    ? { version: "0.0.1", setup: { default: "bun install" }, actions: [] }
    : { version: "0.1.0", actions };
  const file = shared ? NodePath.join(root, ".mcode/environment.json") : service.filePath(ACTION_TEST_WORKSPACE);
  await NodeFSPromises.mkdir(NodePath.dirname(file), { recursive: true });
  const bytes = JSON.stringify(document);
  await NodeFSPromises.writeFile(file, bytes);
  const startupId = NodeCrypto.randomUUID();
  await startups.start({ startupId, workspaceId: ACTION_TEST_WORKSPACE, kind: managed ? "managed-worktree" : "attached-worktree" });
  await startups.advance(startupId, "thread");
  await startups.bindThread(startupId, ACTION_TEST_THREAD);
  await startups.advance(startupId, "worktree");
  await startups.advance(startupId, "setup");
  const dispatched: string[] = [];
  service.setAutomaticSetupDispatcher({
    dispatch: async (submission) => {
      dispatched.push(submission.messageId);
      await startups.advance(startupId, "agent");
      return { completion: Promise.resolve() };
    },
  });
  cleanups.push(async () => {
    await service.dispose();
    await fixture.terminals.shutdown();
    await projectActions.dispose();
    reader.close(true);
    await owned.close();
    await NodeFSPromises.rm(root, { recursive: true, force: true });
  });
  return {
    service, projectActions, startups, startupId, host, creates, reader, owned, options, dispatched, file, bytes,
    gate: () => service.getAutomaticSetup({ threadId: ACTION_TEST_THREAD }),
    commandId: () => {
      const call = creates.mock.calls.at(-1);
      if (!call) throw new Error("Command has not started");
      return call[0].sessionId;
    },
  };
}

function deferred() {
  let resolve = () => undefined;
  const promise = new Promise<void>((done) => { resolve = () => done(); });
  return { promise, resolve };
}

async function setupFix(f: Awaited<ReturnType<typeof harness>>, runtimeReleaseTimeoutMs = 10_000) {
  const threads = new ThreadRepo(f.reader, f.owned.writer);
  const store = new StartupFixStore(f.reader, f.owned.writer);
  let phase: TurnRuntimePhase | undefined;
  const deps: StartupFixDeps = {
    store, threads, startups: f.startups, environment: f.service, actions: f.projectActions,
    canonical: new CanonicalAgentStore(f.reader), runtimePhase: () => phase, runtimeReleaseTimeoutMs,
    commands: { createAndSend: async (command) => {
      const thread = await threads.create(ACTION_TEST_WORKSPACE, command.title!, "worktree", "main", false, "claude");
      await threads.updateWorktreePath(thread.id, command.existingWorktreePath!);
      await f.startups.start({ startupId: command.startupId!, workspaceId: ACTION_TEST_WORKSPACE, kind: "attached-worktree" });
      await f.startups.bindThread(command.startupId!, thread.id);
      await f.startups.advance(command.startupId!, "thread");
      await f.startups.advance(command.startupId!, "worktree");
      await f.startups.advance(command.startupId!, "setup");
      await f.startups.advance(command.startupId!, "agent");
      await f.startups.complete(command.startupId!);
      return thread;
    } },
    cancellation: {
      threadStartupService: f.startups,
      threadStartupFetchDecisions: new ThreadStartupFetchDecisions(),
      workspaceEnvironmentService: f.service, agentService: { stopSession: async () => {} },
    },
  };
  const service = new StartupFixService(deps);
  f.service.bindSetupRecoveryGuard((threadId, kind, recover) => service.recoverSetup(threadId, kind, recover));
  const fix = await service.start({ threadId: ACTION_TEST_THREAD, clientRequestId: NodeCrypto.randomUUID(), target: { kind: "setup" } });
  return { service, store, fix, deps, release: () => { phase = undefined; }, running: () => { phase = "running"; }, finalizing: () => { phase = "finalizing"; },
    attempts: () => f.owned.db.query("SELECT id FROM workspace_environment_automatic_setup_attempts WHERE thread_id = ? ORDER BY created_at, id").all(ACTION_TEST_THREAD),
    reopen: () => {
      const reader = openReadOnlyDatabase(f.owned.db.filename);
      cleanups.push(async () => { reader.close(true); });
      return new StartupFixService({ ...deps, store: new StartupFixStore(reader, f.owned.writer) });
    },
  };
}

describe("Setup follow-up after a fix", () => {
  async function failedSetup() {
    const f = await harness();
    const session = await start(f);
    f.host.emitExit(session, 1);
    await eventually(() => expect(f.gate().attempt?.state).toBe("failed"));
    return f;
  }

  it("stops a running fix before dispatching the held Turn and never reruns Setup", async () => {
    const f = await failedSetup();
    const failedRun = f.projectActions.get(slot);
    const h = await setupFix(f);
    h.running();
    const stopped: string[] = [];
    h.deps.cancellation.agentService.stopSession = async (threadId) => {
      expect(h.store.get(h.fix.fixId)).toMatchObject({ state: "stopped", stopCause: "continued" });
      expect(f.dispatched).toEqual([]);
      stopped.push(threadId);
      h.release();
    };
    await f.service.continueAutomaticSetup({ threadId: ACTION_TEST_THREAD });
    const lateCompletion = await h.store.settle(h.fix.fixId, "completed");
    await h.service.runFollowUp(lateCompletion.fix);
    await h.service.onRuntimeReleased(h.fix.fixThreadId!);
    expect(stopped).toEqual([h.fix.fixThreadId]);
    expect(f.dispatched).toEqual(["first-message"]);
    expect(f.gate()).toMatchObject({ gate: "released-by-continue", queuedTurns: [{ state: "dispatched" }] });
    expect(f.startups.get(f.startupId)?.steps.find((step) => step.phase === "setup")).toMatchObject({
      state: "skipped", detail: { skipReason: "user-skipped" },
    });
    expect(h.store.get(h.fix.fixId)).toMatchObject({ state: "stopped", stopCause: "continued", followUp: null });
    expect(h.attempts()).toHaveLength(1);
    expect(f.projectActions.get(slot)).toEqual(failedRun);
  });

  it("dispatches the held first Turn through Continue after an unbound fix launch fails", async () => {
    const f = await failedSetup();
    const threads = new ThreadRepo(f.reader, f.owned.writer);
    const store = new StartupFixStore(f.reader, f.owned.writer);
    const service = new StartupFixService({
      store, threads, startups: f.startups, environment: f.service, actions: f.projectActions,
      messages: new MessageRepo(f.reader, f.owned.writer),
      canonical: new CanonicalAgentStore(f.reader), runtimePhase: () => undefined,
      commands: { createAndSend: async () => { throw new Error("Provider unavailable"); } },
      cancellation: {
        threadStartupService: f.startups, threadStartupFetchDecisions: new ThreadStartupFetchDecisions(),
        workspaceEnvironmentService: f.service, agentService: { stopSession: async () => {} },
      },
    });
    f.service.bindSetupRecoveryGuard((threadId, kind, recover) => service.recoverSetup(threadId, kind, recover));
    await expect(service.start({ threadId: ACTION_TEST_THREAD, clientRequestId: NodeCrypto.randomUUID(), target: { kind: "setup" } }))
      .rejects.toThrow("Provider unavailable");
    expect(store.listAsParent(ACTION_TEST_THREAD)).toMatchObject([{ state: "failed", fixThreadId: null }]);
    expect(f.dispatched).toEqual([]);
    await f.service.continueAutomaticSetup({ threadId: ACTION_TEST_THREAD });
    expect(f.dispatched).toEqual(["first-message"]);
    expect(f.gate()).toMatchObject({ gate: "released-by-continue", queuedTurns: [{ state: "dispatched" }] });
    expect(threads.listAll()).toHaveLength(1);
  });

  it("keeps the parent held until the stopped fix finishes finalizing", async () => {
    const f = await failedSetup();
    const h = await setupFix(f);
    h.finalizing();
    const stopRequested = deferred();
    h.deps.cancellation.agentService.stopSession = async () => { stopRequested.resolve(); };
    const continuing = f.service.continueAutomaticSetup({ threadId: ACTION_TEST_THREAD });
    await stopRequested.promise;
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    expect(f.gate()).toMatchObject({ gate: "blocked", queuedTurns: [{ state: "queued" }] });
    expect(f.dispatched).toEqual([]);
    h.release();
    await continuing;
    expect(f.gate().gate).toBe("released-by-continue");
    expect(f.dispatched).toEqual(["first-message"]);
    expect(h.attempts()).toHaveLength(1);
  });

  it("leaves the parent held when the fix runtime does not release before the timeout", async () => {
    const f = await failedSetup();
    const h = await setupFix(f, 1);
    h.finalizing();
    await expect(f.service.continueAutomaticSetup({ threadId: ACTION_TEST_THREAD })).rejects.toMatchObject({ code: "STARTUP_FIX_UNAVAILABLE" });
    expect(f.gate()).toMatchObject({ gate: "blocked", queuedTurns: [{ state: "queued" }] });
    expect(f.dispatched).toEqual([]);
    expect(h.attempts()).toHaveLength(1);
  });

  it("leaves the parent held when stopping the fix runtime fails", async () => {
    const f = await failedSetup();
    const h = await setupFix(f);
    h.running();
    h.deps.cancellation.agentService.stopSession = async () => { throw new Error("Runtime stop failed"); };
    await expect(f.service.continueAutomaticSetup({ threadId: ACTION_TEST_THREAD })).rejects.toThrow();
    expect(f.gate()).toMatchObject({ gate: "blocked", queuedTurns: [{ state: "queued" }] });
    expect(f.dispatched).toEqual([]);
    expect(h.store.get(h.fix.fixId)).toMatchObject({ state: "stopped", stopCause: "continued" });
    expect(h.attempts()).toHaveLength(1);
  });

  it("skips Setup when completion wins and consumes its queued follow-up without a rerun", async () => {
    const f = await failedSetup();
    const failedRun = f.projectActions.get(slot);
    const h = await setupFix(f);
    h.finalizing();
    const { fix } = await h.store.settle(h.fix.fixId, "completed");
    const stop = vi.spyOn(h.service, "stopForContinue");
    const continuing = f.service.continueAutomaticSetup({ threadId: ACTION_TEST_THREAD });
    await eventually(() => expect(stop).toHaveBeenCalledOnce());
    expect(f.dispatched).toEqual([]);
    h.release();
    const followUp = h.service.onRuntimeReleased(fix.fixThreadId!);
    await Promise.all([continuing, followUp]);
    await h.service.reconcileAtStartup();
    expect(f.gate().gate).toBe("released-by-continue");
    expect(f.dispatched).toEqual(["first-message"]);
    expect(h.store.get(fix.fixId)).toMatchObject({ state: "completed", stopCause: null, followUp: "done" });
    expect(h.attempts()).toHaveLength(1);
    expect(f.projectActions.get(slot)).toEqual(failedRun);
  });

  it("accepts exactly one successor for duplicate committed completions", async () => {
    const f = await failedSetup();
    const h = await setupFix(f);
    const before = h.attempts();
    let deliver: ((events: readonly CanonicalAgentEventEnvelope[]) => void) | undefined;
    const observer = new StartupFixOutcomeObserver(h.store, f.startups, (listener) => {
      deliver = listener;
      return () => { deliver = undefined; };
    }, (fix) => h.service.runFollowUp(fix));
    observer.start();
    const endedAt = new Date().toISOString();
    const event: CanonicalAgentEventEnvelope = {
      eventId: "completion", routing: { threadId: h.fix.fixThreadId!, turnId: "fix-turn", executionId: "fix-turn" },
      sourceProviderId: "claude", sourceIdentities: [], acceptedSequence: 1, durableRevision: 1,
      serverTimestamps: { acceptedAt: endedAt, persistedAt: endedAt }, payload: { type: "turn.completed", endedAt },
    };
    deliver?.([event, event]);
    await observer.stop();
    await h.service.onRuntimeReleased(h.fix.fixThreadId!);
    expect(h.attempts()).toHaveLength(before.length + 1);
    expect(f.gate().attempt?.id).not.toBe(h.fix.target.kind === "setup" ? h.fix.target.attemptId : "");
    expect(h.store.get(h.fix.fixId)).toMatchObject({ state: "completed", followUp: "done" });
  });

  it("retries a transient Setup follow-up failure once after reopening", async () => {
    const f = await failedSetup();
    const h = await setupFix(f);
    await h.store.settle(h.fix.fixId, "completed");
    vi.spyOn(f.service, "retryAutomaticSetup").mockRejectedValueOnce(new Error("Persistence temporarily unavailable"));
    await expect(h.service.reconcileAtStartup()).rejects.toThrow("Persistence temporarily unavailable");
    expect(h.store.get(h.fix.fixId)?.followUp).toBe("pending");
    expect(h.attempts()).toHaveLength(1);
    const fresh = h.reopen();
    await fresh.reconcileAtStartup();
    await fresh.reconcileAtStartup();
    expect(h.attempts()).toHaveLength(2);
    expect(h.store.get(h.fix.fixId)?.followUp).toBe("done");
  });

  it.each([false, true])("recovers once after a crash with successor already accepted=%s", async (accepted) => {
    const f = await failedSetup();
    const h = await setupFix(f);
    await h.store.settle(h.fix.fixId, "completed");
    if (accepted) {
      await f.service.retryAutomaticSetup({ threadId: ACTION_TEST_THREAD }, { expectedAttemptId: h.fix.target.kind === "setup" ? h.fix.target.attemptId : "" });
      f.host.emitExit(f.commandId(), 2);
      await eventually(() => expect(f.gate().attempt?.state).toBe("failed"));
    }
    const fresh = h.reopen();
    await fresh.reconcileAtStartup();
    await fresh.reconcileAtStartup();
    expect(h.attempts()).toHaveLength(2);
    expect(h.store.get(h.fix.fixId)).toMatchObject({ state: "completed", followUp: "done" });
  });

  it.each([
    { outcome: "completed", state: "completed", followUp: "done", attemptCount: 2 },
    { outcome: "errored", state: "failed", followUp: null, attemptCount: 1 },
    { outcome: "cancelled", state: "stopped", followUp: null, attemptCount: 1 },
    { outcome: "interrupted", state: "failed", followUp: null, attemptCount: 1 },
  ])("recovers a durable $outcome Turn without its observer", async ({ outcome, state, followUp, attemptCount }) => {
    const f = await failedSetup();
    const h = await setupFix(f);
    f.owned.db.query("UPDATE threads SET last_turn_outcome = ?, last_turn_ended_at = ? WHERE id = ?")
      .run(outcome, new Date(Date.now() + 1000).toISOString(), h.fix.fixThreadId!);
    await h.reopen().reconcileAtStartup();
    expect(h.attempts()).toHaveLength(attemptCount);
    expect(h.store.get(h.fix.fixId)).toMatchObject({ state, followUp });
  });

  it.each(["stop", "completion"] as const)("keeps one outcome when %s wins the race", async (first) => {
    const f = await failedSetup();
    const h = await setupFix(f);
    if (first === "stop") {
      await Promise.all([h.service.stop(ACTION_TEST_THREAD), h.store.settle(h.fix.fixId, "completed")]);
    } else {
      await Promise.all([h.store.settle(h.fix.fixId, "completed"), h.service.stop(ACTION_TEST_THREAD)]);
    }
    await h.service.reconcileAtStartup();
    expect(h.attempts()).toHaveLength(first === "stop" ? 1 : 2);
    expect(h.store.get(h.fix.fixId)).toMatchObject({ state: first === "stop" ? "stopped" : "completed", revision: first === "stop" ? 2 : 3 });
  });

  it("defers during finalization and accepts the successor after runtime release", async () => {
    const f = await failedSetup();
    const h = await setupFix(f);
    h.finalizing();
    const { fix } = await h.store.settle(h.fix.fixId, "completed");
    await h.service.runFollowUp(fix);
    expect(h.attempts()).toHaveLength(1);
    expect(h.store.get(fix.fixId)?.followUp).toBe("pending");
    h.release();
    await h.service.onRuntimeReleased(fix.fixThreadId!);
    expect(h.attempts()).toHaveLength(2);
    expect(h.store.get(fix.fixId)?.followUp).toBe("done");
  });

  it("requires approval again when the shared command changed during the fix", async () => {
    const f = await harness({ shared: true });
    await f.service.queueAutomaticFirstTurn(queued());
    await eventually(() => expect(f.gate().attempt?.state).toBe("awaiting-approval"));
    const approval = f.projectActions.get(slot)?.snapshot.approval;
    if (!approval) throw new Error("Missing approval");
    await f.service.approveCommand({ threadId: ACTION_TEST_THREAD, ...approval });
    await f.projectActions.start(slot);
    f.host.emitExit(f.commandId(), 1);
    await eventually(() => expect(f.gate().attempt?.state).toBe("failed"));
    const h = await setupFix(f);
    await NodeFSPromises.writeFile(f.file, JSON.stringify({ version: "0.1.0", actions: [action("install", "echo changed")] }));
    const { fix } = await h.store.settle(h.fix.fixId, "completed");
    await h.service.runFollowUp(fix);
    expect(h.attempts()).toHaveLength(2);
    expect(f.gate().attempt?.state).toBe("awaiting-approval");
    expect(f.projectActions.get(slot)?.snapshot).toMatchObject({ script: "echo changed", approval: { target: { kind: "action", actionId: "install" } } });
    expect(f.projectActions.get(slot)?.status).toBe("awaiting-approval");
  });

  it("allows another fix when its successor fails", async () => {
    const f = await failedSetup();
    const h = await setupFix(f);
    const { fix } = await h.store.settle(h.fix.fixId, "completed");
    await h.service.runFollowUp(fix);
    f.host.emitExit(f.commandId(), 2);
    await eventually(() => expect(f.gate().attempt?.state).toBe("failed"));
    const next = await h.service.start({ threadId: ACTION_TEST_THREAD, clientRequestId: NodeCrypto.randomUUID(), target: { kind: "setup" } });
    expect(h.attempts()).toHaveLength(2);
    expect(next.target).toMatchObject({ kind: "setup", attemptId: f.gate().attempt?.id });
    expect(next.fixId).not.toBe(fix.fixId);
    expect(h.store.findActive(ACTION_TEST_THREAD)?.fixId).toBe(next.fixId);
  });
});

function queued(messageId = "first-message") {
  return {
    threadId: ACTION_TEST_THREAD, messageId, content: "Build the feature", attachments: [], mentions: [],
    submission: {
      threadId: ACTION_TEST_THREAD, messageId, content: "Build the feature", displayContent: "Build the feature",
      model: "claude-sonnet-4-6", permissionMode: "default" as const, attachments: [], persistedAttachments: [],
      mentions: [], provider: "claude",
    },
  };
}

function blocked(f: Awaited<ReturnType<typeof harness>>) {
  expect(f.gate()).toMatchObject({ gate: "blocked", queuedTurns: [{ state: "queued" }] });
  expect(f.dispatched).toEqual([]);
}

async function start(f: Awaited<ReturnType<typeof harness>>, actionId = "install") {
  await f.service.queueAutomaticFirstTurn(queued());
  await eventually(() => expect({ run: f.projectActions.get({ ...slot, actionId }), gate: f.gate(), startup: f.startups.get(f.startupId) }, JSON.stringify(f.startups.get(f.startupId))).toMatchObject({ run: { status: "running" } }));
  blocked(f);
  return f.commandId();
}

function entries(f: Awaited<ReturnType<typeof harness>>): ThreadStartupAction[] {
  const detail = f.startups.get(f.startupId)?.steps.find((step) => step.phase === "setup")?.detail;
  return detail?.phase === "setup" ? detail.actions ?? [] : [];
}

function setupStartedAt(f: Awaited<ReturnType<typeof harness>>): number {
  const startedAt = f.startups.get(f.startupId)?.steps.find((step) => step.phase === "setup")?.startedAt;
  if (!startedAt) throw new Error("Setup has not started");
  return Date.parse(startedAt);
}

async function listener(host = "127.0.0.1") {
  const server = NodeNet.createServer((socket) => socket.end());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port: 0, ipv6Only: host === "::1" }, resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing listener address");
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  };
  cleanups.push(close);
  return { port: address.port, close };
}

describe("startup actions through the real action service and port probe", () => {
  it("keeps an occupied-port action queued through a reachable probe and its exit 1", async () => {
    const occupied = await listener();
    const f = await harness();
    const id = await start(f);
    f.host.emitOutput(id, Buffer.from(`http://localhost:${occupied.port}/\n`));
    await eventually(() => expect(f.projectActions.get(slot)?.port).toMatchObject({ reachable: true, port: occupied.port }));
    blocked(f);
    f.host.emitOutput(id, Buffer.from("address already in use\n"));
    blocked(f);
    f.host.emitExit(id, 1);
    await eventually(() => expect(f.gate().attempt).toMatchObject({ state: "failed", failedActionId: "install" }));
    blocked(f);
    expect(f.startups.get(f.startupId)).toMatchObject({
      state: "blocked", block: { code: "SETUP_FAILED", detail: "address already in use" },
      steps: expect.arrayContaining([expect.objectContaining({ phase: "setup", detail: expect.objectContaining({ exitCode: 1 }) })]),
    });
  });

  it("ignores an echoed URL and releases only after exit zero", async () => {
    const occupied = await listener();
    const f = await harness({ actions: [action("install", `echo http://localhost:${occupied.port}/`)] });
    const id = await start(f);
    expect(f.projectActions.get(slot)?.port).toBeNull();
    blocked(f);
    f.host.emitExit(id, 0);
    await eventually(() => expect(f.gate()).toMatchObject({ gate: "released-by-pass", queuedTurns: [{ state: "dispatched" }] }));
    expect(f.projectActions.get(slot)?.port).toBeNull();
    expect(f.dispatched).toEqual(["first-message"]);
  });

  it("releases the gate while a waitForExit:false action keeps running and ignores its later exit", async () => {
    const f = await harness({ actions: [{ ...action("dev", "vite"), waitForExit: false }] });
    await f.service.queueAutomaticFirstTurn(queued());
    await eventually(() => expect(f.gate()).toMatchObject({ gate: "released-by-pass", queuedTurns: [{ state: "dispatched" }] }));
    const devSlot = { ...slot, actionId: "dev" };
    expect(f.projectActions.get(devSlot)?.status).toBe("running");
    expect(f.dispatched).toEqual(["first-message"]);
    f.host.emitExit(f.commandId(), 1);
    await eventually(() => expect(f.projectActions.get(devSlot)?.status).toBe("failed"));
    expect(f.gate()).toMatchObject({ gate: "released-by-pass" });
    expect(f.startups.get(f.startupId)?.block).toBeFalsy();
  });

  it("keeps IPv6-only serving actions queued until Skip setup and leaves their commands running", async () => {
    const live = await listener("::1");
    const f = await harness();
    const id = await start(f);
    f.host.emitOutput(id, Buffer.from(`http://[::1]:${live.port}/\n`));
    await eventually(() => expect(f.projectActions.get(slot)?.port).toMatchObject({ host: "::1", reachable: true }));
    blocked(f);
    await f.service.continueAutomaticSetup({ threadId: ACTION_TEST_THREAD });
    expect(f.gate()).toMatchObject({ gate: "released-by-continue", queuedTurns: [{ state: "dispatched" }] });
    expect(f.projectActions.get(slot)?.status).toBe("running");
    expect(f.dispatched).toEqual(["first-message"]);
    f.host.emitExit(id, 0);
  });

  it("never dispatches when a command prints a live URL and then fails", async () => {
    const live = await listener();
    const f = await harness();
    const id = await start(f);
    f.host.emitOutput(id, Buffer.from(`http://localhost:${live.port}/\n`));
    await eventually(() => expect(f.projectActions.get(slot)?.port?.reachable).toBe(true));
    blocked(f);
    await live.close();
    blocked(f);
    f.host.emitExit(id, 1);
    await eventually(() => expect(f.gate().attempt?.state).toBe("failed"));
    blocked(f);
    expect(f.startups.get(f.startupId)?.block?.code).toBe("SETUP_FAILED");
  });

  it("runs in order, retains terminals, and retries only failed or edited scripts", async () => {
    const f = await harness({ actions: [action("install"), action("check", "exit 3")] });
    const first = await start(f);
    const firstTerminal = f.projectActions.get(slot)?.terminalSessionId;
    f.host.emitExit(first, 0);
    await eventually(() => expect(f.projectActions.get({ ...slot, actionId: "check" })?.status).toBe("running"));
    const failedTerminal = f.projectActions.get({ ...slot, actionId: "check" })?.terminalSessionId;
    f.host.emitExit(f.commandId(), 3);
    await eventually(() => expect(f.gate().attempt).toMatchObject({ state: "failed", failedActionId: "check" }));
    blocked(f);
    const read = await f.service.read(ACTION_TEST_WORKSPACE);
    await f.service.save({ workspaceId: ACTION_TEST_WORKSPACE, sourceRevision: read.revision,
      document: { ...read.document, actions: [action("install"), action("check", "echo fixed")] } });
    const oldAttempt = f.gate().attempt?.id;
    await f.service.retryAutomaticSetup({ threadId: ACTION_TEST_THREAD });
    expect(f.gate().attempt?.id).not.toBe(oldAttempt);
    expect(entries(f).map((entry) => entry.outcome)).toEqual(["skipped", "running"]);
    expect(f.projectActions.get(slot)?.terminalSessionId).toBe(firstTerminal);
    expect(f.projectActions.get({ ...slot, actionId: "check" })?.terminalSessionId).toBe(failedTerminal);
    f.host.emitExit(f.commandId(), 0);
    await eventually(() => expect(f.gate()).toMatchObject({ gate: "released-by-pass", queuedTurns: [{ state: "dispatched" }] }));
    expect(f.dispatched).toEqual(["first-message"]);
    expect(f.projectActions.list(ACTION_TEST_THREAD).map((run) => run.status)).toEqual(["completed", "completed"]);
  });

  it("upgrades a shared legacy file without writing it and requests action:setup approval once", async () => {
    const f = await harness({ shared: true, legacy: true });
    await f.service.queueAutomaticFirstTurn(queued());
    const setupSlot = { ...slot, actionId: "setup" };
    await eventually(() => expect(f.gate().attempt?.state).toBe("awaiting-approval"));
    expect(f.startups.get(f.startupId)?.block?.code).toBe("SETUP_APPROVAL_REQUIRED");
    const beforeApproval = setupStartedAt(f);
    expect(await NodeFSPromises.readFile(f.file, "utf8")).toBe(f.bytes);
    const approval = f.projectActions.get(setupSlot)?.snapshot.approval;
    if (!approval) throw new Error("Expected shared approval");
    expect(approval.target).toEqual({ kind: "action", actionId: "setup" });
    await f.service.approveCommand({ threadId: ACTION_TEST_THREAD, ...approval });
    expect(f.gate().attempt?.state).toBe("awaiting-approval");
    await f.projectActions.start(setupSlot);
    await eventually(() => expect(f.gate().attempt?.state).toBe("running"));
    expect(setupStartedAt(f)).toBeGreaterThan(beforeApproval);
    expect(f.projectActions.get(setupSlot)?.trigger).toBe("startup");
    f.host.emitExit(f.commandId(), 1);
    await eventually(() => expect(f.gate().attempt?.state).toBe("failed"));
    await f.service.retryAutomaticSetup({ threadId: ACTION_TEST_THREAD });
    expect(f.projectActions.get(setupSlot)?.status).toBe("running");
    expect(f.projectActions.get(setupSlot)?.snapshot.approval).toBeUndefined();
    f.host.emitExit(f.commandId(), 0);
    await eventually(() => expect(f.gate().gate).toBe("released-by-pass"));
  });

  it("rejects edits after startup approval was requested without launching the changed command", async () => {
    const f = await harness({ shared: true });
    await f.service.queueAutomaticFirstTurn(queued());
    await eventually(() => expect(f.gate().attempt?.state).toBe("awaiting-approval"));
    await NodeFSPromises.writeFile(f.file, JSON.stringify({
      version: "0.1.0", actions: [action("install", "echo changed")],
    }));
    await f.projectActions.start(slot);
    await eventually(() => expect(f.gate().attempt).toMatchObject({ state: "failed", failedActionId: "install" }));
    expect(f.creates.mock.calls).toEqual([]);
    expect(f.startups.get(f.startupId)?.block?.code).toBe("SETUP_FAILED");
    blocked(f);
  });

  it("does not release queued turns when exit zero races a requested cancellation", async () => {
    const f = await harness();
    const id = await start(f);
    await f.startups.cancel(f.startupId);
    f.host.emitExit(id, 0);
    await eventually(() => expect(f.projectActions.get(slot)?.status).toBe("completed"));
    await f.service.stopAutomaticSetup({ threadId: ACTION_TEST_THREAD });
    expect(f.gate().queuedTurns).toMatchObject([{ state: "cancelled" }]);
    expect(f.dispatched).toEqual([]);
  });

  it("cancels the command phase, keeps the shell, and discards the queued first turn", async () => {
    const f = await harness({ managed: false, actions: [action("install"), action("check")] });
    await start(f);
    const terminal = f.projectActions.get(slot)?.terminalSessionId;
    await f.startups.cancel(f.startupId);
    await f.service.stopAutomaticSetup({ threadId: ACTION_TEST_THREAD });
    await f.startups.markCancelled(f.startupId);
    expect(f.startups.get(f.startupId)?.state).toBe("cancelled");
    expect(f.gate()).toMatchObject({ gate: "not-required", queuedTurns: [{ state: "cancelled" }] });
    expect(f.projectActions.get(slot)).toMatchObject({ status: "interrupted", terminalSessionId: terminal });
    expect(f.projectActions.get({ ...slot, actionId: "check" })).toBeNull();
    expect(f.dispatched).toEqual([]);
  });

  it("releases without an executor run when no startup actions apply", async () => {
    const f = await harness({ actions: [] });
    await f.service.queueAutomaticFirstTurn(queued());
    await eventually(() => expect(f.gate()).toMatchObject({ gate: "not-required", queuedTurns: [{ state: "dispatched" }] }));
    expect(f.creates.mock.calls).toEqual([]);
    expect(f.dispatched).toEqual(["first-message"]);
  });

  it("restarts the setup clock on retry and preserves it between running actions", async () => {
    const f = await harness({ actions: [action("install"), action("check")] });
    const id = await start(f);
    const originalStart = setupStartedAt(f);
    f.host.emitOutput(id, Buffer.from("failed attempt\n"));
    f.host.emitExit(id, 3);
    await eventually(() => expect(f.gate().attempt?.state).toBe("failed"));
    const transcript = f.startups.get(f.startupId)?.transcript ?? [];
    expect(transcript.map((entry) => entry.content)).toEqual(["$ echo ready\n", "failed attempt\n"]);
    const lastOutputAt = Math.max(...transcript.map((entry) => Date.parse(entry.createdAt)));
    await eventually(() => expect(Date.now()).toBeGreaterThan(lastOutputAt));

    await f.service.retryAutomaticSetup({ threadId: ACTION_TEST_THREAD });
    const retryStart = setupStartedAt(f);
    expect(retryStart).toBeGreaterThan(originalStart);
    expect(retryStart).toBeGreaterThan(lastOutputAt);
    expect(entries(f).map((entry) => entry.outcome)).toEqual(["running", "pending"]);
    await eventually(() => expect(Date.now()).toBeGreaterThan(retryStart));
    f.host.emitExit(f.commandId(), 0);
    await eventually(() => expect(entries(f).map((entry) => entry.outcome)).toEqual(["ready", "running"]));
    expect(setupStartedAt(f)).toBe(retryStart);
  });

  it("persists decoded output within 32 entries and 16 KB and retains it after reload", async () => {
    const f = await harness();
    const id = await start(f);
    f.host.emitOutput(id, Buffer.from("\u001b[31mfirst\u001b[0m\n"));
    f.host.emitOutput(id, Buffer.from("\u001b]8;;http://example.test\u0007link\u001b]8;;\u0007\n"));
    f.host.emitExit(id, 3);
    await eventually(() => expect(f.gate().attempt?.state).toBe("failed"));
    const record = new ThreadStartupRepo(f.reader, f.owned.writer).findById(f.startupId);
    expect(record?.transcript.map((entry) => entry.content)).toEqual(["$ echo ready\n", "first\n", "link\n"]);
    await f.service.retryAutomaticSetup({ threadId: ACTION_TEST_THREAD });
    const next = f.commandId();
    for (let index = 0; index < 60; index++) f.host.emitOutput(next, Buffer.from(`${"é".repeat(1000)}-${index}\n`));
    f.host.emitExit(next, 3);
    await eventually(() => expect(f.gate().attempt?.state).toBe("failed"));
    const bounded = f.startups.get(f.startupId)?.transcript ?? [];
    expect(bounded.length).toBeLessThanOrEqual(32);
    expect(Buffer.byteLength(bounded.map((entry) => entry.content).join(""))).toBeLessThanOrEqual(16384);
    expect(bounded.at(-1)?.content.endsWith("-59\n")).toBe(true);
  });

  it("reconciles unfinished attempts as interrupted without replaying their commands", async () => {
    const f = await harness();
    const id = await start(f);
    await f.startups.interruptNonterminalOnStartup();
    const reloaded = new WorkspaceEnvironmentService(f.options);
    await reloaded.reconcileAutomaticSetup();
    expect(reloaded.getAutomaticSetup({ threadId: ACTION_TEST_THREAD }).attempt?.state).toBe("interrupted");
    expect(f.creates.mock.calls).toHaveLength(1);
    blocked(f);
    f.host.emitExit(id, 0);
    await eventually(() => expect(f.projectActions.get(slot)?.status).toBe("completed"));
    expect(f.gate().gate).toBe("blocked");
    await reloaded.dispose();
  });
  it("persists queued turns FIFO and claims each once while waiting for the prior provider turn", async () => {
    const f = await harness();
    const id = await start(f);
    await f.service.queueAutomaticFirstTurn(queued("second-message"));
    await f.service.queueAutomaticFirstTurn(queued("third-message"));
    const firstProvider = deferred();
    const sent: string[] = [];
    f.service.setAutomaticSetupDispatcher({
      dispatch: async (submission) => {
        sent.push(submission.messageId);
        return { completion: sent.length === 1 ? firstProvider.promise : Promise.resolve() };
      },
    });
    try {
      f.host.emitExit(id, 0);
      await eventually(() => expect(f.gate().queuedTurns.map((turn) => turn.state)).toEqual(["dispatched", "released", "released"]));
      expect(sent).toEqual(["first-message"]);
      firstProvider.resolve();
      await eventually(() => expect(f.gate().queuedTurns.map((turn) => turn.state)).toEqual(["dispatched", "dispatched", "dispatched"]));
      expect(sent).toEqual(["first-message", "second-message", "third-message"]);
    } finally {
      firstProvider.resolve();
    }
  });

  it("enforces queued-turn capacity without losing an admitted message", async () => {
    const f = await harness();
    await start(f);
    for (let index = 2; index <= 64; index++) await f.service.queueAutomaticFirstTurn(queued(`message-${index}`));
    await expect(f.service.queueAutomaticFirstTurn(queued("overflow"))).rejects.toMatchObject({ code: "WORKSPACE_ENVIRONMENT_SETUP_CAPACITY" });
    expect(f.gate().queuedTurns).toHaveLength(64);
    expect(f.gate().queuedTurns.at(-1)?.messageId).toBe("message-64");
    expect(f.dispatched).toEqual([]);
  });

  it("keeps an uncertain dispatch claim across restart without sending it twice", async () => {
    const f = await harness();
    const id = await start(f);
    const sent: string[] = [];
    f.service.setAutomaticSetupDispatcher({ dispatch: async (submission) => {
      sent.push(submission.messageId);
      throw new Error("Provider disconnected after acceptance");
    } });
    f.host.emitExit(id, 0);
    await eventually(() => expect(sent).toEqual(["first-message"]));
    expect(f.gate().queuedTurns[0]?.state).toBe("dispatching");
    const reloaded = new WorkspaceEnvironmentService(f.options);
    reloaded.setAutomaticSetupDispatcher({ dispatch: async (submission) => {
      sent.push(submission.messageId);
      return { completion: Promise.resolve() };
    } });
    await reloaded.reconcileAutomaticSetup();
    expect(sent).toEqual(["first-message"]);
    expect(reloaded.getAutomaticSetup({ threadId: ACTION_TEST_THREAD }).queuedTurns[0]?.state).toBe("dispatching");
    await reloaded.dispose();
  });

  it("skips a live sibling in the same normalized worktree", async () => {
    const f = await harness({ managed: false });
    const sibling = NodeCrypto.randomUUID();
    const checkout = f.options.workspaces.findById().path;
    f.owned.db.prepare("INSERT INTO threads (id, workspace_id, title, mode, branch, worktree_managed, worktree_path, provider) VALUES (?, ?, 'Sibling', 'worktree', 'main', 0, ?, 'claude')")
      .run(sibling, ACTION_TEST_WORKSPACE, checkout.toUpperCase().replaceAll("/", "\\") + "\\");
    const service = new WorkspaceEnvironmentService({ ...f.options, runtimePhase: (id) => id === sibling ? "running" : undefined });
    await service.queueAutomaticFirstTurn(queued());
    await eventually(() => expect(service.getAutomaticSetup({ threadId: ACTION_TEST_THREAD }).gate).toBe("not-required"));
    expect(f.startups.get(f.startupId)?.steps.find((step) => step.phase === "setup")).toMatchObject({
      state: "skipped", detail: { skipReason: "thread-running-here" },
    });
    expect(f.projectActions.list(ACTION_TEST_THREAD)).toEqual([]);
    await service.dispose();
  });

  it("fails closed on malformed configuration and accepts the corrected document on Retry", async () => {
    const f = await harness();
    await NodeFSPromises.writeFile(f.file, "{ broken json");
    await f.service.queueAutomaticFirstTurn(queued());
    await eventually(() => expect(f.gate().attempt?.state).toBe("failed"));
    blocked(f);
    expect(f.startups.get(f.startupId)?.block?.code).toBe("SETUP_FAILED");
    await NodeFSPromises.writeFile(f.file, f.bytes);
    await f.service.retryAutomaticSetup({ threadId: ACTION_TEST_THREAD });
    expect(f.projectActions.get(slot)?.status).toBe("running");
  });

  it("does not start a command or dispatch after cancellation precedes admission", async () => {
    const f = await harness();
    await f.startups.cancel(f.startupId);
    await f.startups.markCancelled(f.startupId);
    await f.service.queueAutomaticFirstTurn(queued());
    expect(f.gate()).toMatchObject({ gate: "not-required", queuedTurns: [{ state: "cancelled" }] });
    expect(f.projectActions.list(ACTION_TEST_THREAD)).toEqual([]);
    expect(f.dispatched).toEqual([]);
  });

});
