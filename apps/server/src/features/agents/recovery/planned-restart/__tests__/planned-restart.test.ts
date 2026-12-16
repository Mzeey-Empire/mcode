import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeEvents from "node:events";
import type { Database } from "bun:sqlite";
import { logger } from "@mcode/shared";
import { isBackgroundRestartNotice } from "@mcode/shared/planned-restart";
import { TurnAdmissionError } from "@mcode/shared/turn-admission";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TurnRequest } from "@mcode/contracts/providers/interfaces";
import type { ScriptedProvider } from "../../../orchestration/__tests__/scripted-provider.js";
import { createAgentTestComposition, closeAgentTestComposition } from "../../../__tests__/agent-composition-fixture.js";
import { AgentService } from "../../../orchestration/agent-service.js";
import { BackgroundCommandStore } from "../../../background/background-command-store.js";
import { TurnRecoveryService } from "../../turn-recovery-service.js";
import { sendRecoveryAttempt } from "../../../transport/turn-message-dispatch.js";
import { testModelCatalog } from "../../../__tests__/provider-model-fixture.js";
import type { TurnStopCause } from "@mcode/contracts/compat/agent-model";
import { openWorkerServiceFixture } from "../../../orchestration/__tests__/worker-turn-fixture.js";
import { nativeProviderFixture } from "../../../orchestration/__tests__/native-provider-fixture.js";
import { PlannedRestart } from "../index.js";
import { PlannedRestartStore } from "../planned-restart-store.js";
import { TurnResumeScheduler } from "../../turn-resume-scheduler.js";
import type { SendMessageCommand } from "../../../turns/turn-admission-dispatch-coordinator.js";

// Native ESM namespaces cannot be spied on; retain real filesystem behavior behind configurable exports.
vi.mock("node:fs/promises", async (importOriginal) => ({ ...await importOriginal<typeof NodeFSPromises>() }));

/** Provider dispatches the tests started. Each outlives its admission and writes to the database a test closes. */
const dispatches = new Set<Promise<unknown>>();

/**
 * `sendRecoveryAttempt` resolves once the turn is admitted, while its provider dispatch keeps running git in the
 * test directory and writing to the database. A test that closed under it would fail a later test's setup.
 */
function sendAttempt(service: Pick<AgentService, "sendMessage">, command: SendMessageCommand): Promise<void> {
  return sendRecoveryAttempt({ sendMessage: (sent) => {
    const dispatch = service.sendMessage(sent);
    dispatches.add(dispatch.catch(() => undefined));
    return dispatch;
  } }, command);
}

async function finishDispatches(): Promise<void> {
  while (dispatches.size > 0) {
    const running = [...dispatches];
    dispatches.clear();
    await Promise.all(running);
  }
}

describe("planned restart runtime", () => {
  let directory: string;
  let composition: Awaited<ReturnType<typeof createAgentTestComposition>>;
  let opened = false;
  const dispatched = new Set<string>();

  async function boot(): Promise<void> {
    dispatched.clear();
    composition = await createAgentTestComposition(directory);
    opened = true;
    const provider: ScriptedProvider = Object.assign(new NodeEvents.EventEmitter(), {
      id: "codex" as const, descriptor: { id: "codex" as const, capabilities: [] },
      supportsCompletion: false, maxInputCharactersPerTurn: 16000,
      sendTurn: async (request: TurnRequest) => { dispatched.add(request.threadId); },
      stopSession: async () => undefined, shutdown: () => undefined,
      listModels: testModelCatalog.listModels, setCanonicalTurnDeliveryFailureHandler: () => undefined,
      fenceCanonicalTurnEvents: async () => undefined, retireCanonicalTurnEvents: async () => undefined,
    });
    Object.assign(composition.providerResources.nativeRegistry, nativeProviderFixture({
      resolve: () => provider, resolveAll: () => [provider], shutdown: async () => undefined,
    }));
    vi.spyOn(composition.providerRuntime.availability, "assertUsable").mockReturnValue(undefined);
    await composition.agents.workers.whenReady();
    const publication = composition.agents.publication;
    publication.bind(() => undefined);
    publication.start();
  }

  async function close(): Promise<void> {
    if (!opened) return;
    await finishDispatches();
    await closeAgentTestComposition(composition);
    opened = false;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    await close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (directory) NodeFS.rmSync(directory, { recursive: true, force: true });
  });

  function store(): PlannedRestartStore {
    return new PlannedRestartStore();
  }

  /** Each start is a new process, so it gets its own instance. */
  function nextStart(): PlannedRestart {
    return new PlannedRestart(composition.agents.projections.canonical, composition.agentRecovery.recovery,
      composition.repositories.agents.messages);
  }

  async function open(name: string): Promise<void> {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), `mcode-planned-${name}-`));
    vi.stubEnv("MCODE_DB_PATH", NodePath.join(directory, "app.sqlite"));
    vi.stubEnv("MCODE_DATA_DIR", directory);
    await boot();
  }

  async function createThreads(count: number): Promise<string[]> {
    const workspace = await composition.repositories.projects.workspaces.create("restart", directory);
    const threads = [];
    for (let index = 0; index < count; index++) {
      const thread = await composition.repositories.threads.threads.create(workspace.id, `Restart ${index}`, "direct", "main", true, "codex");
      await composition.agentFacade.sendMessage({ threadId: thread.id, content: "Finish the task", permissionMode: "default" });
      threads.push(thread.id);
    }
    return threads;
  }

  async function stopRunning(threadId: string, stop: TurnStopCause = { by: "user" }): Promise<void> {
    const turn = composition.agents.projections.canonical.loadLatestTurn(threadId);
    await composition.agentFacade.stopSession(threadId, stop);
    if (turn) await vi.waitFor(() => expect(composition.agents.projections.canonical.loadTurn(turn.id)?.status).not.toBe("Running"));
    await vi.waitFor(() => expect(composition.agents.workers.owner.current(threadId)).toBeUndefined());
  }

  async function complete(threadId: string): Promise<void> {
    await vi.waitFor(() => expect(dispatched.has(threadId)).toBe(true));
    const workers = composition.agents.workers;
    const owned = workers.owner.current(threadId)!;
    const { executionId, turnId } = owned.execution;
    const now = new Date().toISOString();
    const eventId = `completed:${executionId}`;
    await composition.providerHost.events.submit({
      ...owned.execution, deliveryAttempt: 1, batchId: eventId, phase: "running", events: [{
        eventId, sourceProviderId: "codex", sourceIdentities: [], sourceSequence: 1,
        providerTimestamp: now, routing: { ...owned.execution, itemId: eventId },
        payload: { type: "item.recorded", item: {
          id: eventId, threadId, turnId, kind: "system", providerIdentities: [], createdAt: now, updatedAt: now,
          payload: { projection: "providerRuntimeEvent", runtimeEvent: {
            event: { type: "ended", threadId, turnExecutionId: executionId, outcome: "completed" },
          } },
        } },
      }],
    });
    await workers.progress!.waitForTerminalSaves(threadId);
    await vi.waitFor(() => expect(workers.owner.current(threadId)).toBeUndefined());
    dispatched.delete(threadId);
  }

  async function restartWith(count: number): Promise<string[]> {
    const threads = await createThreads(count);
    composition.agentFacade.beginShutdown();
    const stop = composition.agentRecovery.plannedRestart;
    stop.beginShutdown();
    await stop.record();
    await composition.agentFacade.stopAll();
    await close();
    await boot();
    await composition.agentRecovery.recovery.reconcileOnStartup();
    return threads;
  }

  function contents(threadId: string): string[] {
    return composition.repositories.agents.messages.listByThread(threadId, 100).messages.map((message) => message.content);
  }

  it("writes only for a planned stop and consumes the file once", async () => {
    await open("file");
    const [threadId] = await createThreads(1);
    expect(await store().read()).toBeNull();
    await composition.agentRecovery.plannedRestart.record();
    const saved = await store().read();
    expect(saved?.stoppedAt).toEqual(expect.any(String));
    expect(saved?.wakes).toEqual([]);
    expect(await store().read()).toEqual(saved);
    await store().clear();
    expect(await store().read()).toBeNull();
    if (threadId) await stopRunning(threadId);
  }, 30_000);

  it("leaves a crash interruption for manual Resume without creating a restart file", async () => {
    await open("crash");
    const [threadId] = await createThreads(1);
    await composition.agentFacade.stopAll();
    await close();
    await boot();
    await composition.agentRecovery.recovery.reconcileOnStartup();
    expect(NodeFS.existsSync(store().filename)).toBe(false);
    const asked: string[] = [];
    await nextStart().continueAtStartup(async (command) => { asked.push(command.threadId); });
    expect(asked).toEqual([]);
    expect(composition.agents.projections.canonical.loadLatestTurn(threadId!)?.ending).toMatchObject({ cause: "app_closed" });
  }, 30_000);

  it.each(['{', '{"version":2,"turns":[],"wakes":[]}', '{"version":1}'])("ignores invalid input %s", async (raw) => {
    await open("invalid");
    NodeFS.writeFileSync(store().filename, raw);
    expect(await store().read()).toBeNull();
    expect(NodeFS.existsSync(store().filename)).toBe(true);
  });

  it("resumes app_closed once and skips a thread the user resumed first silently", async () => {
    await open("resume");
    const threads = await restartWith(2);
    const canonical = composition.agents.projections.canonical;
    const service = composition.agentFacade;
    const start = nextStart();
    await start.load();
    const first = threads[0]!;
    const old = canonical.loadLatestTurn(first)!;
    await composition.agentRecovery.recovery.resumeTurn({ threadId: first, turnId: old.id }, (command) => sendAttempt(service, command));
    const asked: string[] = [];
    await start.continueAtStartup(async (command) => { asked.push(command.threadId); await sendAttempt(service, command); });
    await start.continueAtStartup(async () => { throw new Error("repeated"); });
    expect(asked).toEqual([threads[1]]);
    expect(contents(first).filter((text) => text.startsWith("Could not"))).toEqual([]);
    expect(contents(first)).not.toContain("Resumed after Mcode restarted");
    expect(contents(threads[1]!)).toContain("Resumed after Mcode restarted");
    for (const threadId of threads) await stopRunning(threadId);
  }, 30_000);

  it("keeps a loaded resume through an exit before continuation", async () => {
    await open("unbound");
    const [threadId] = await restartWith(1);
    await nextStart().load();
    await close();
    await boot();
    const asked: string[] = [];
    await nextStart().continueAtStartup(async (command) => { asked.push(command.threadId); });
    expect(asked).toEqual([threadId]);
  }, 30_000);

  it("ignores and logs a directory at the restart path", async () => {
    await open("directory");
    const warning = vi.spyOn(logger, "warn");
    NodeFS.mkdirSync(store().filename);
    const read = vi.spyOn(NodeFSPromises, "readFile");
    const asked: string[] = [];
    await nextStart().continueAtStartup(async (command) => { asked.push(command.threadId); });
    expect(asked).toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(warning.mock.calls.some(([message]) => message.includes("restart"))).toBe(true);
  }, 30_000);

  it("retains the shutdown marker when shutdown overlaps startup loading", async () => {
    await open("overlapping-stop");
    const [threadId] = await restartWith(1);
    const start = nextStart();
    const loading = start.load();
    start.beginShutdown();
    await start.record();
    await loading;

    const saved = await store().read();
    expect(saved?.stoppedAt).toEqual(expect.any(String));
    expect(saved?.resumes.map((turn) => turn.threadId)).toEqual([threadId]);
  }, 30_000);

  it.each(["EBUSY", "EPERM", "EACCES"])("reads a restart record after a transient %s", async (code) => {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-store-"));
    const restartStore = new PlannedRestartStore(NodePath.join(directory, "app.sqlite"));
    const record = { version: 1, resumes: [], wakes: [] } as const;
    NodeFS.writeFileSync(restartStore.filename, JSON.stringify(record));
    const read = vi.spyOn(NodeFSPromises, "readFile").mockImplementationOnce(() => {
      throw Object.assign(new Error("Locked"), { code });
    });
    expect(await restartStore.read()).toEqual(record);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("rejects a failed replacement without losing the previous restart record", async () => {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-store-"));
    const restartStore = new PlannedRestartStore(NodePath.join(directory, "app.sqlite"));
    const original = '{"version":1,"resumes":[],"wakes":[{"threadId":"thread","anchorTurnId":"turn"}]}';
    NodeFS.writeFileSync(restartStore.filename, original);
    NodeFS.mkdirSync(`${restartStore.filename}.tmp`);

    await expect(restartStore.record({ version: 1, resumes: [], wakes: [] })).rejects.toMatchObject({
      code: expect.stringMatching(/EISDIR|EACCES|EPERM/),
    });
    expect(NodeFS.readFileSync(restartStore.filename, "utf8")).toBe(original);
  });

  it("orders overlapping replacements, reads and consumption", async () => {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-store-"));
    const restartStore = new PlannedRestartStore(NodePath.join(directory, "app.sqlite"));
    const first = restartStore.record({ version: 1, resumes: [], wakes: [] });
    const second = restartStore.record({ version: 1, resumes: [], wakes: [{ threadId: "thread", anchorTurnId: "turn" }] });
    const saved = restartStore.read();
    const cleared = restartStore.clear();
    const consumed = restartStore.read();

    await Promise.all([first, second]);
    expect(await saved).toEqual({ version: 1, resumes: [], wakes: [{ threadId: "thread", anchorTurnId: "turn" }] });
    expect(await cleared).toBe(true);
    expect(await consumed).toBeNull();
    expect(NodeFS.existsSync(restartStore.filename)).toBe(false);
  });

  it("gives up after three locked reads with one warning", async () => {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-store-"));
    const restartStore = new PlannedRestartStore(NodePath.join(directory, "app.sqlite"));
    const read = vi.spyOn(NodeFSPromises, "readFile").mockImplementation(() => {
      throw Object.assign(new Error("Locked"), { code: "EBUSY" });
    });
    const warning = vi.spyOn(logger, "warn");
    expect(await restartStore.read()).toBeNull();
    expect(read).toHaveBeenCalledTimes(3);
    expect(warning).toHaveBeenCalledTimes(1);
  });

  it("leaves an overdue startup resume interrupted by a failed refresh for manual Resume", async () => {
    let fixture = await openWorkerServiceFixture("claude");
    try {
      const threadId = fixture.thread.id;
      await fixture.service.sendMessage({ threadId, content: "Finish the task", provider: "claude",
        model: "claude-sonnet-4-6", permissionMode: "default" });
      const limited = fixture.sent[0]!;
      const route = { threadId, turnExecutionId: limited.turnExecutionId };
      await fixture.emit({ type: "error", ...route, error: "Usage limit", failure: { kind: "usage_limit" } });
      await fixture.emit({ type: "ended", ...route });
      await fixture.workers.progress!.waitForTerminalSaves(threadId);
      const now = new Date().toISOString();
      await fixture.composition.repositories.turns.resumes.upsert({ threadId, turnId: limited.turnId,
        executionId: limited.turnExecutionId, runAt: now, createdAt: now });
      const stop = fixture.composition.agentRecovery.plannedRestart;
      stop.beginShutdown();
      await stop.record();
      const fixtureDirectory = fixture.directory;
      await fixture.close({ keepDirectory: true });
      fixture = await openWorkerServiceFixture("claude", { directory: fixtureDirectory, threadId });
      await fixture.composition.agentRecovery.recovery.reconcileOnStartup();
      const scheduler = new TurnResumeScheduler(fixture.composition.repositories.turns.resumes,
        fixture.composition.agentRecovery.recovery, (command) => sendAttempt(fixture.service, command), () => undefined);
      const failure = new Error("refresh write refused");
      const write = vi.spyOn(PlannedRestartStore.prototype, "record").mockImplementationOnce(() => { throw failure; });
      try {
        // This is the startup admission boundary: a failed load must prevent even overdue resumes from starting.
        await expect((async () => {
          await fixture.composition.agentRecovery.plannedRestart.load();
          await scheduler.start();
        })()).rejects.toThrow(failure);
      } finally {
        write.mockRestore();
        await scheduler.shutdown();
      }
      await finishDispatches();
      await fixture.service.stopAll();
      await fixture.close({ keepDirectory: true });
      fixture = await openWorkerServiceFixture("claude", { directory: fixtureDirectory, threadId });
      await fixture.composition.agentRecovery.recovery.reconcileOnStartup();
      const asked: string[] = [];
      await fixture.composition.agentRecovery.plannedRestart.continueAtStartup(async (command) => { asked.push(command.threadId); });
      expect(asked).toEqual([]);
    } finally {
      await finishDispatches();
      await fixture.close();
    }
  }, 30_000);

  it.each(["cancelled", "busy"])("drops a %s admission without a failure notice", async (reason) => {
    await open(reason);
    const [threadId] = await restartWith(1);
    const start = nextStart();
    await start.continueAtStartup(async () => {
      if (reason === "cancelled") await start.cancel(threadId!);
      if (reason === "busy") throw new TurnAdmissionError("busy", "Occupied");
      throw new Error("cancelled admission");
    });
    expect(contents(threadId!).filter((text) => text.startsWith("Could not"))).toEqual([]);
  }, 30_000);

  it("replaces the resumed notice when the fallback fails after the resume was reported", async () => {
    await open("late-failure");
    const [threadId] = await restartWith(1);
    let reportLateFailure: ((error: unknown) => void) | undefined;
    const recovery: Pick<TurnRecoveryService, "resumeTurn" | "wakeParent"> = {
      resumeTurn: async (_turn, _dispatch, context) => {
        reportLateFailure = context?.onLateFailure;
        return { turnId: "native-attempt", mode: "native-session" };
      },
      wakeParent: async () => { throw new Error("not a wake"); },
    };
    const start = new PlannedRestart(composition.agents.projections.canonical, recovery,
      composition.repositories.agents.messages);
    await start.continueAtStartup(async () => {});
    expect(contents(threadId!)).toContain("Resumed after Mcode restarted");
    reportLateFailure?.(new Error("seeded fallback failed"));
    await vi.waitFor(() => expect(contents(threadId!)).toContain("Could not resume after Mcode restarted"));
    expect(contents(threadId!)).not.toContain("Resumed after Mcode restarted");
  }, 30_000);

  it("keeps the failure when the fallback fails before the resume is reported", async () => {
    await open("early-late-failure");
    const [threadId] = await restartWith(1);
    const recovery: Pick<TurnRecoveryService, "resumeTurn" | "wakeParent"> = {
      resumeTurn: async (_turn, _dispatch, context) => {
        context?.onLateFailure?.(new Error("seeded fallback failed"));
        return { turnId: "native-attempt", mode: "native-session" };
      },
      wakeParent: async () => { throw new Error("not a wake"); },
    };
    const start = new PlannedRestart(composition.agents.projections.canonical, recovery,
      composition.repositories.agents.messages);
    await start.continueAtStartup(async () => {});
    await vi.waitFor(() => expect(contents(threadId!)).toContain("Could not resume after Mcode restarted"));
    expect(contents(threadId!)).not.toContain("Resumed after Mcode restarted");
  }, 30_000);

  it("keeps a resume pending while its ended native attempt hands over to the seeded fallback", async () => {
    await open("fallback-handover");
    const [threadId] = await restartWith(1);
    let duringHandover: boolean | undefined;
    let start: PlannedRestart | undefined;
    const recovery: Pick<TurnRecoveryService, "resumeTurn" | "wakeParent"> = {
      resumeTurn: async (_turn, dispatch) => {
        await dispatch({ threadId: threadId!, content: "", permissionMode: "default", sourceTurnId: "native-attempt" });
        duringHandover = start?.hasPendingResume(threadId!, "native-attempt");
        return { turnId: "seeded-attempt", mode: "seeded-session" };
      },
      wakeParent: async () => { throw new Error("not a wake"); },
    };
    start = new PlannedRestart(composition.agents.projections.canonical, recovery, composition.repositories.agents.messages);
    await start.continueAtStartup(async (command) => { command.admissionGuard?.(); });
    expect(duringHandover).toBe(true);
    expect(start.hasPendingResume(threadId!, "native-attempt")).toBe(false);
  }, 30_000);

  it("drops failed starts with one diagnostic notice and never retries", async () => {
    await open("failure");
    const [threadId] = await restartWith(1);
    const start = nextStart();
    await start.continueAtStartup(async () => { throw new Error("provider unavailable"); });
    const retried: string[] = [];
    await start.continueAtStartup(async (command) => { retried.push(command.threadId); });
    await nextStart().continueAtStartup(async (command) => { retried.push(command.threadId); });
    expect(retried).toEqual([]);
    expect(contents(threadId!).filter((text) => text.startsWith("Could not"))).toEqual(["Could not resume after Mcode restarted"]);
    const notice = composition.repositories.agents.messages.listByThread(threadId!, 100).messages.find((message) => message.content.startsWith("Could not"));
    expect(notice?.systemNotice?.kind).toBe("diagnostic");
  }, 30_000);

  it("publishes each written notice with its saved identity so an open thread shows it live", async () => {
    await open("publish");
    const [threadId] = await restartWith(1);
    const canonical = composition.agents.projections.canonical;
    const progress = composition.agents.workers.progress!;
    canonical.bindAcceptedSynthesizedPublications((thread, events) => progress.acceptSynthesizedPublications(thread, events));
    const publish = vi.spyOn(canonical, "recordSynthesizedPublications");
    await nextStart().continueAtStartup(async () => { throw new Error("provider unavailable"); });
    const saved = composition.repositories.agents.messages.listByThread(threadId!, 100).messages.find((message) => message.content.startsWith("Could not"));
    expect(publish).toHaveBeenCalledWith(threadId, [expect.objectContaining({
      type: "system", messageId: saved?.id, sequence: saved?.sequence, message: "Could not resume after Mcode restarted",
    })]);
    expect(publish.mock.results.every((result) => result.type === "return")).toBe(true);
  }, 30_000);

  it("limits starts to four and carries queued work through another shutdown", async () => {
    await open("queue");
    const threads = await restartWith(5);
    const previous = threads.map((threadId) => composition.agents.projections.canonical.loadLatestTurn(threadId)!);
    const start = nextStart();
    const service = composition.agentFacade;
    const asked: Array<{ threadId: string; turnId: string | undefined; executionId: string }> = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const running = start.continueAtStartup(async (command) => {
      await sendAttempt(service, command);
      const owned = composition.agents.workers.owner.current(command.threadId)!;
      await composition.agents.workers.progress!.waitForSaved(command.threadId);
      asked.push({ threadId: command.threadId, turnId: command.sourceTurnId, executionId: owned.execution.executionId });
      await held;
    });
    await vi.waitFor(() => expect(asked).toHaveLength(4));
    start.beginShutdown();
    service.beginShutdown();
    await start.record();
    release();
    await running;
    for (const attempt of asked) {
      const old = previous.find((turn) => turn.threadId === attempt.threadId)!;
      const savedAttempt = composition.agents.projections.canonical.loadLatestTurn(attempt.threadId)!;
      expect(attempt.turnId).toBe(savedAttempt.id);
      expect(attempt.executionId).toBe(savedAttempt.executionId);
      expect(attempt.turnId).not.toBe(old.id);
      expect(attempt.executionId).not.toBe(old.executionId);
    }
    expect(threads.flatMap(contents).filter((text) => text.startsWith("Could not"))).toEqual([]);
    await expect(service.sendMessage({ threadId: threads[0]!, content: "late" })).rejects.toThrow();
    const queued = threads.find((threadId) => !asked.some((attempt) => attempt.threadId === threadId));
    const following: string[] = [];
    await nextStart().continueAtStartup(async (command) => { following.push(command.threadId); });
    expect(following).toEqual([queued]);
  }, 30_000);

  it("does not bring back work this start dropped when it stops again", async () => {
    await open("second-stop");
    const [failed, cancelled, waiting] = await restartWith(3);
    const start = nextStart();
    await start.load();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const running = start.continueAtStartup(async (command) => {
      if (command.threadId === failed) throw new Error("provider unavailable");
      if (command.threadId === cancelled) {
        await start.cancel(cancelled);
        throw new Error("cancelled admission");
      }
      await held;
    });
    await vi.waitFor(() => expect([failed!, cancelled!].some((threadId) => start.isPending(threadId))).toBe(false));
    start.beginShutdown();
    await start.record();
    release();
    await running;
    const following: string[] = [];
    await nextStart().continueAtStartup(async (command) => { following.push(command.threadId); });
    expect(following).toEqual([waiting]);
  }, 30_000);

  it("leaves an earlier crash interruption for manual Resume after a later planned stop", async () => {
    await open("crash-then-stop");
    await createThreads(1);
    await composition.agentFacade.stopAll();
    await close();
    await boot();
    await composition.agentRecovery.recovery.reconcileOnStartup();
    const stop = nextStart();
    stop.beginShutdown();
    await stop.record();
    const asked: string[] = [];
    await nextStart().continueAtStartup(async (command) => { asked.push(command.threadId); });
    expect(asked).toEqual([]);
  }, 30_000);

  it("leaves work started after the planned stop to manual Resume when a crash interrupts it", async () => {
    await open("started-after-stop");
    const stop = nextStart();
    stop.beginShutdown();
    await stop.record();
    await nextStart().load();
    await createThreads(1);
    await composition.agentFacade.stopAll();
    await close();
    await boot();
    await composition.agentRecovery.recovery.reconcileOnStartup();
    const asked: string[] = [];
    await nextStart().continueAtStartup(async (command) => { asked.push(command.threadId); });
    expect(asked).toEqual([]);
  }, 30_000);

  it.each([0, 1])("resumes work committed %i ms at or after the stop", async (offset) => {
    await open("in-flight-stop");
    const [threadId] = await createThreads(1);
    const turn = composition.agents.projections.canonical.loadLatestTurn(threadId!)!;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(new Date(turn.createdAt).getTime() - offset));
    const stop = nextStart();
    stop.beginShutdown();
    await stop.record();
    vi.useRealTimers();
    await composition.agentFacade.stopAll();
    await close();
    await boot();
    await composition.agentRecovery.recovery.reconcileOnStartup();
    const asked: string[] = [];
    await nextStart().continueAtStartup(async (command) => { asked.push(command.threadId); });
    expect(asked).toEqual([threadId]);
  }, 30_000);

  it("starts nothing when the restart file cannot be removed, so nothing can repeat", async () => {
    await open("locked");
    await restartWith(1);
    vi.spyOn(PlannedRestartStore.prototype, "clear").mockResolvedValue(false);
    const asked: string[] = [];
    await nextStart().continueAtStartup(async (command) => { asked.push(command.threadId); });
    expect(asked).toEqual([]);
  }, 30_000);

  it("releases every dropped wake when one stopped-command warning fails to write", async () => {
    const fixture = await openWorkerServiceFixture("claude");
    try {
      await new PlannedRestartStore().record({ version: 1, resumes: [], wakes: [
        { threadId: "dropped-a", anchorTurnId: "turn-a", commandIds: ["call-a"] },
        { threadId: "dropped-b", anchorTurnId: "turn-b", commandIds: ["call-b"] },
      ] });
      const noteRestartOrphans = vi.fn(async (threadId: string) => {
        if (threadId === "dropped-a") throw new Error("Database writer admission is full");
      });
      const start = new PlannedRestart(fixture.canonical, fixture.composition.agentRecovery.recovery, fixture.messages, { noteRestartOrphans });
      await start.load();
      vi.spyOn(PlannedRestartStore.prototype, "clear").mockResolvedValueOnce(false);

      await expect(start.continueAtStartup(async () => {})).rejects.toThrow("Could not record background restart warnings");
      expect(noteRestartOrphans.mock.calls.map(([threadId]) => threadId)).toEqual(["dropped-a", "dropped-b"]);
      expect([start.isPending("dropped-a"), start.isPending("dropped-b")]).toEqual([false, false]);
    } finally {
      await fixture.close();
    }
  }, 30_000);

  it("rechecks the admission guard after an ordinary turn finishes during wake preparation", async () => {
    await open("race");
    const [threadId] = await createThreads(1);
    await complete(threadId!);
    const anchor = composition.agents.projections.canonical.loadLatestTurn(threadId!)!;
    await store().record({ version: 1, stoppedAt: new Date().toISOString(), resumes: [],
      wakes: [{ threadId: threadId!, anchorTurnId: anchor.id }] });
    const service = composition.agentFacade;
    let hidden = 0;
    await nextStart().continueAtStartup(async (command) => {
      await service.sendMessage({ threadId: threadId!, content: "ordinary competing work" });
      await complete(threadId!);
      await sendAttempt(service, command);
      hidden += 1;
    });
    expect(hidden).toBe(0);
    expect(contents(threadId!).filter((text) => text.startsWith("Could not"))).toEqual([]);
  }, 30_000);

  it("refuses a seeded fallback after a newer turn finishes", async () => {
    await open("fallback-race");
    const [threadId] = await restartWith(1);
    const service = composition.agentFacade;
    let attempts = 0;
    const recovery: Pick<TurnRecoveryService, "resumeTurn" | "wakeParent"> = {
      resumeTurn: async (_turn, dispatch) => {
        const native = { threadId: threadId!, content: "native", sourceTurnId: "native-attempt" };
        await dispatch(native);
        await complete(threadId!);
        await service.sendMessage({ threadId: threadId!, content: "newer" });
        await complete(threadId!);
        await dispatch({ threadId: threadId!, content: "fallback", sourceTurnId: "fallback-attempt" });
        return { turnId: "fallback-attempt", mode: "seeded-session" };
      },
      wakeParent: async () => { throw new Error("not a wake"); },
    };
    const start = new PlannedRestart(composition.agents.projections.canonical, recovery, composition.repositories.agents.messages);
    await start.continueAtStartup(async (command) => { await sendAttempt(service, command); attempts += 1; });
    expect(attempts).toBe(1);
    expect(contents(threadId!).filter((text) => text.startsWith("Could not"))).toEqual([]);
  }, 30_000);

  it("skips moved-on and non app_closed turns without a notice", async () => {
    await open("stale");
    const threads = await createThreads(2);
    await composition.agentRecovery.plannedRestart.record();
    for (const threadId of threads) await stopRunning(threadId);
    const asked: string[] = [];
    await nextStart().continueAtStartup(async (command) => { asked.push(command.threadId); });
    expect(asked).toEqual([]);
    expect(threads.flatMap(contents).filter((text) => text.startsWith("Could not"))).toEqual([]);
  }, 30_000);

  it("wakes only a current idle anchor and drops failed wakes with one notice", async () => {
    await open("wake");
    const threads = await createThreads(3);
    const canonical = composition.agents.projections.canonical;
    const wakes = threads.map((threadId) => ({ threadId, anchorTurnId: canonical.loadLatestTurn(threadId)!.id }));
    await complete(threads[0]!);
    await stopRunning(threads[1]!);
    // A newer finished turn also leaves the thread idle and completed, so only the saved anchor tells them apart.
    await composition.agentFacade.sendMessage({ threadId: threads[1]!, content: "moved on" });
    await complete(threads[1]!);
    await store().record({ version: 1, stoppedAt: new Date().toISOString(), resumes: [], wakes });
    const asked: string[] = [];
    const start = nextStart();
    await start.continueAtStartup(async (command) => { asked.push(command.threadId); throw new Error("unavailable"); });
    await start.continueAtStartup(async () => { throw new Error("retry"); });
    expect(asked).toEqual([threads[0]]);
    expect(contents(threads[0]!).filter((text) => text.startsWith("Could not"))).toEqual(["Could not wake after Mcode restarted"]);
    expect(contents(threads[0]!)).not.toContain("Woke after Mcode restarted");
    expect(threads.slice(1).flatMap(contents).filter((text) => text.startsWith("Could not"))).toEqual([]);
    await stopRunning(threads[2]!);
  }, 30_000);
});


describe("planned restart capture of held work", () => {
  function restartCommands(fixture: Awaited<ReturnType<typeof openWorkerServiceFixture>>) {
    return new BackgroundCommandStore(fixture.composition.db, fixture.composition.databaseWriter);
  }

  it("aborts a failed refresh before settlement and preserves the wake for the following start", async () => {
    let fixture = await openWorkerServiceFixture("claude");
    try {
      await fixture.service.sendMessage({ threadId: fixture.thread.id, content: "Review in the background",
        provider: "claude", model: "claude-sonnet-4-6", permissionMode: "default" });
      const turn = fixture.sent[0]!;
      const route = { threadId: fixture.thread.id, turnExecutionId: turn.turnExecutionId };
      await fixture.emit({ type: "toolUse", ...route, toolCallId: "review", toolName: "Agent", toolInput: { description: "Review" } });
      await fixture.emit({ type: "toolBackgrounded", ...route, toolCallId: "review", kind: "subagent", label: "Review" });
      const restart = fixture.composition.agentRecovery.plannedRestart;
      restart.beginShutdown();
      await restart.record();
      await endWork(fixture, "completed");
      await fixture.workers.progress!.waitForTerminalSaves(fixture.thread.id);
      const directory = fixture.directory;
      const threadId = fixture.thread.id;
      await fixture.close({ keepDirectory: true });
      fixture = await openWorkerServiceFixture("claude", { directory, threadId });
      const store = new PlannedRestartStore();
      const original = await store.read();
      const failure = new Error("refresh write refused");
      vi.spyOn(PlannedRestartStore.prototype, "record").mockImplementationOnce(() => { throw failure; });
      try {
        await expect(fixture.composition.agentRecovery.plannedRestart.load(fixture.canonical.listHeldBackgroundToolCalls())).rejects.toThrow(failure);
        expect(await store.read()).toEqual(original);
      } finally {
        vi.restoreAllMocks();
      }
      await fixture.close({ keepDirectory: true });
      fixture = await openWorkerServiceFixture("claude", { directory, threadId });
      await fixture.composition.agentRecovery.recovery.reconcileOnStartup();
      const settlement = fixture.composition.turnServices.background;
      settlement.bindAcceptedProgress(fixture.workers.progress!);
      const start = fixture.composition.agentRecovery.plannedRestart;
      await start.load(fixture.canonical.listHeldBackgroundToolCalls());
      await settlement.settleOrphansAtStartup(restartCommands(fixture), (id) => start.hasPendingWake(id));
      const asked: string[] = [];
      await start.continueAtStartup(async (command) => { asked.push(command.threadId); });
      expect(asked).toEqual([threadId]);
    } finally {
      await finishDispatches();
      await fixture.close();
    }
  }, 30_000);

  async function endWork(fixture: Awaited<ReturnType<typeof openWorkerServiceFixture>>, status: string): Promise<void> {
    const turn = fixture.sent.at(-1);
    if (!turn) throw new Error("Expected a dispatched turn");
    const route = { threadId: fixture.thread.id, turnExecutionId: turn.turnExecutionId };
    if (status === "completed" || status === "crash") {
      await fixture.emit({ type: "turnComplete", ...route, reason: "end_turn",
        costUsd: null, tokensIn: 1, tokensOut: 1, providerId: "claude" });
      await fixture.emit({ type: "ended", ...route });
    } else if (status === "running") {
      vi.mocked(fixture.provider.stopSession).mockImplementation(async () => {
        await fixture.emit({ type: "ended", ...route, outcome: "interrupted" });
      });
      await fixture.service.stopAll();
    } else if (status === "usage_limit") {
      await fixture.emit({ type: "error", ...route, error: "Usage limit", failure: { kind: "usage_limit" } });
      await fixture.emit({ type: "ended", ...route });
    } else {
      await fixture.stop();
    }
  }

  async function recoverHeldCommands(fixture: Awaited<ReturnType<typeof openWorkerServiceFixture>>, status: string) {
    await fixture.composition.agentRecovery.recovery.reconcileOnStartup();
    const settlement = fixture.composition.turnServices.background;
    settlement.bindAcceptedProgress(fixture.workers.progress!);
    const start = fixture.composition.agentRecovery.plannedRestart;
    const held = fixture.canonical.listHeldBackgroundToolCalls();
    const threadId = fixture.thread.id;
    const willContinue = ["running", "completed"].includes(status);
    if (willContinue) expect(held).toMatchObject([{ threadId, toolCallId: "review", kind: "command" }]);
    await start.load(held);
    expect(start.hasPendingWake(threadId)).toBe(status === "completed");
    await settlement.settleOrphansAtStartup(restartCommands(fixture), (id) => start.hasPendingWake(id));
    if (willContinue) {
      expect(fixture.messages.listByThread(threadId, 100).messages.filter(isBackgroundRestartNotice))
        .toHaveLength(status === "running" ? 1 : 0);
    }
    return start;
  }

  it.each(["invalid anchor", "failed clear", "shutdown"])("keeps the stopped-command warning when a wake is dropped by %s", async (reason) => {
    const fixture = await openWorkerServiceFixture("claude");
    try {
      const threadId = fixture.thread.id;
      await fixture.service.sendMessage({ threadId, content: "Build in the background",
        provider: "claude", model: "claude-sonnet-4-6", permissionMode: "default" });
      const route = { threadId, turnExecutionId: fixture.sent[0]!.turnExecutionId };
      await fixture.emit({ type: "toolUse", ...route, toolCallId: "build", toolName: "Bash", toolInput: { command: "bun run build" } });
      await fixture.emit({ type: "toolBackgrounded", ...route, toolCallId: "build", kind: "command", label: "bun run build" });
      await endWork(fixture, "completed");
      await fixture.workers.progress!.waitForTerminalSaves(threadId);
      await vi.waitFor(() => expect(fixture.workers.owner.current(threadId)).toBeUndefined());

      const start = fixture.composition.agentRecovery.plannedRestart;
      await new PlannedRestartStore().record({ version: 1, resumes: [], wakes: [] });
      await start.load(fixture.canonical.listHeldBackgroundToolCalls());
      expect(start.hasPendingWake(threadId)).toBe(true);
      const settlement = fixture.composition.turnServices.background;
      settlement.bindAcceptedProgress(fixture.workers.progress!);
      await settlement.settleOrphansAtStartup(restartCommands(fixture), (id) => start.hasPendingWake(id));
      expect(fixture.messages.listByThread(threadId, 100).messages.filter(isBackgroundRestartNotice)).toEqual([]);
      if (reason === "invalid anchor") {
        await fixture.service.sendMessage({ threadId, content: "I moved on" });
        await endWork(fixture, "completed");
        await fixture.workers.progress!.waitForTerminalSaves(threadId);
      } else if (reason === "failed clear") {
        vi.spyOn(PlannedRestartStore.prototype, "clear").mockResolvedValueOnce(false);
      } else {
        start.beginShutdown();
        await start.record();
      }

      const asked: string[] = [];
      await start.continueAtStartup(async (command) => { asked.push(command.threadId); });
      expect(asked).toEqual([]);
      expect(fixture.messages.listByThread(threadId, 100).messages.filter(isBackgroundRestartNotice)
        .map((message) => message.content)).toEqual(["Background commands were stopped when Mcode restarted."]);
    } finally {
      await finishDispatches();
      await fixture.close();
    }
  }, 30_000);

  it.each(["running", "completed", "usage_limit", "cancelled", "crash"] as const)(
    "decides from saved work after shutdown begins: %s", async (status) => {
      let fixture = await openWorkerServiceFixture("claude");
      try {
        const message = { threadId: fixture.thread.id, provider: "claude", model: "claude-sonnet-4-6", permissionMode: "default" } as const;
        await fixture.service.sendMessage({ ...message, content: "Review in the background" });
        const turn = fixture.sent[0]!;
        const route = { threadId: fixture.thread.id, turnExecutionId: turn.turnExecutionId };
        await fixture.emit({ type: "toolUse", ...route, toolCallId: "review", toolName: "Bash", toolInput: { command: "bun run review" } });
        await fixture.emit({ type: "toolBackgrounded", ...route, toolCallId: "review", kind: "command", label: "bun run review" });
        if (status === "running") {
          // A command held by an earlier turn can survive the newer turn's interruption.
          await endWork(fixture, "completed");
          await fixture.workers.progress!.waitForTerminalSaves(fixture.thread.id);
          await vi.waitFor(() => expect(fixture.workers.owner.current(fixture.thread.id)).toBeUndefined());
          await fixture.service.sendMessage({ ...message, content: "Keep working while the review runs" });
        }
        const latest = fixture.sent.at(-1);
        if (!latest) throw new Error("Expected a dispatched turn");
        const restart = fixture.composition.agentRecovery.plannedRestart;
        if (status !== "crash") {
          fixture.service.beginShutdown();
          restart.beginShutdown();
          await restart.record();
        }
        await endWork(fixture, status);
        await fixture.workers.progress!.waitForTerminalSaves(fixture.thread.id);
        await fixture.workers.progress!.waitForSaved(fixture.thread.id);
        if (status === "running") expect(restart.hasPendingResume(fixture.thread.id, latest.turnId)).toBe(true);
        const directory = fixture.directory;
        const threadId = fixture.thread.id;
        await fixture.close({ keepDirectory: true });
        fixture = await openWorkerServiceFixture("claude", { directory, threadId });
        const start = await recoverHeldCommands(fixture, status);
        const asked: SendMessageCommand[] = [];
        if (status === "completed") {
          // The settled calls are gone by the next launch; the rewritten wakes must survive without them.
          await fixture.close({ keepDirectory: true });
          fixture = await openWorkerServiceFixture("claude", { directory, threadId });
        }
        const following = status === "completed"
          ? new PlannedRestart(fixture.canonical, fixture.composition.agentRecovery.recovery, fixture.messages, restartCommands(fixture)) : start;
        await following.continueAtStartup(async (command) => { asked.push(command); });
        expect(asked.map((command) => command.threadId))
          .toEqual(status === "running" || status === "completed" ? [threadId] : []);
        expect(asked.every((command) => command.internalUserMessage === true)).toBe(true);
      } finally {
        await finishDispatches();
        await fixture.close();
      }
    }, 30_000);
});

