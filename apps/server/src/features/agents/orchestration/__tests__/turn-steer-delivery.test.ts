import "reflect-metadata";
import { Effect } from "effect";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Database } from "bun:sqlite";
import type { MessageMention } from "@mcode/contracts/models/mention";
import type { ProviderId, TurnSteerOutcome } from "@mcode/contracts/providers/interfaces";
import type { TurnSteerParams } from "@mcode/contracts/models/turn-steer";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../../../../runtime/persistence/sqlite/database.js";
import { ApplicationDatabaseWriter } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import type { AcceptedSteerMessage } from "../../canonical/canonical-accepted-progress.js";
import { FileService } from "../../../projects/files/file-service.js";
import { FakeGitExecutor } from "../../../projects/git/execution/fake-git-executor.js";
import { GitWorktreeService } from "../../../projects/git/git-worktree-service.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { SessionOccupancyRegistry } from "../../../session-occupancy/session-occupancy-registry.js";
import { TurnSteerRepo } from "../../steering/persistence/turn-steer-repo.js";
import { TurnSteerStore } from "../../steering/persistence/turn-steer-store.js";
import type { SteerableTurn, TurnSteerMessage, TurnSteerRuntime } from "../../steering/turn-steer-runtime-port.js";
import { TURN_STEER_SAVE_TIMEOUT_MS, TurnSteerFaultStop, TurnSteerService } from "../../steering/turn-steer-service.js";

const NOW = "2026-10-11T09:00:00.000Z";
const THREAD = "thread-steer";
const EXECUTION = "execution-running";
const STEER_ID = "6f1c2b8e-3d4a-4c5b-9e7f-0a1b2c3d4e5f";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const steerParams = (overrides: Partial<TurnSteerParams> = {}): TurnSteerParams => ({
  threadId: THREAD, turnExecutionId: EXECUTION, messageId: STEER_ID, content: "Use the staging database instead.",
  ...overrides,
});

/** The turn runtime as steering sees it: a running turn, a provider answer, and the transcript save. */
class FakeTurnRuntime implements TurnSteerRuntime {
  running: { turnExecutionId: string; steerable: boolean } | null = { turnExecutionId: EXECUTION, steerable: true };
  providerId: ProviderId = "claude";
  respond: (input: TurnSteerMessage) => Promise<TurnSteerOutcome> = async () => ({ outcome: "accepted" });
  saveFails = false;
  /** When set, the transcript save waits on this instead of landing at once. */
  saveGate: Promise<void> | null = null;
  readonly saveStarted = deferred<void>();
  readonly sent: TurnSteerMessage[] = [];
  readonly saved: AcceptedSteerMessage[] = [];

  constructor(private readonly repo: TurnSteerRepo) {}

  runningTurn(threadId: string): SteerableTurn | null {
    if (threadId !== THREAD || !this.running) return null;
    return {
      turnExecutionId: this.running.turnExecutionId,
      workspaceId: "workspace",
      providerId: this.providerId,
      holdsDelegationLease: false,
      steer: this.running.steerable ? (input) => Effect.tryPromise({
        try: () => { this.sent.push(input); return this.respond(input); }, catch: (cause) => cause,
      }) : null,
    };
  }

  async recordDelivered(message: AcceptedSteerMessage): Promise<void> {
    if (this.saveFails) throw new Error("transcript write failed");
    this.saveStarted.resolve();
    if (this.saveGate) await this.saveGate;
    this.saved.push(message);
    await this.repo.markDelivered(message.messageId);
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("durable Send now", () => {
  let directory: string;
  let workspaceDir: string;
  let dbPath: string;
  let db: Database;
  let writer: ApplicationDatabaseWriter;
  let repo: TurnSteerRepo;
  let runtime: FakeTurnRuntime;
  let service: TurnSteerService;
  let occupancy: SessionOccupancyRegistry;
  let occupancyNow: number;

  beforeEach(async () => {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-turn-steer-"));
    dbPath = NodePath.join(directory, "app.sqlite");
    workspaceDir = NodePath.join(directory, "repo");
    NodeFS.mkdirSync(workspaceDir);
    db = openDatabase({ dbPath });
    db.prepare("INSERT INTO workspaces (id, name, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run("workspace", "Workspace", workspaceDir, NOW, NOW);
    db.prepare("INSERT INTO threads (id, workspace_id, title, branch, provider, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(THREAD, "workspace", "Thread", "main", "codex", NOW, NOW);
    writer = new ApplicationDatabaseWriter(dbPath);
    await writer.whenReady();
    repo = new TurnSteerRepo(db, writer);
    runtime = new FakeTurnRuntime(repo);
    occupancyNow = 100;
    occupancy = new SessionOccupancyRegistry({ now: () => occupancyNow });
    occupancy.openSession({ providerId: "claude", threadId: THREAD });
    service = new TurnSteerService(repo, runtime, files(), occupancy);
  });

  afterEach(async () => {
    await writer.close();
    db.close(true);
    NodeFS.rmSync(directory, { recursive: true, force: true });
  });

  it.each(["user", "server"] as const)("records only user-authored steer activity: %s", async (sentBy) => {
    const key = { providerId: "claude", threadId: THREAD };
    await service.steer(steerParams(), { sentBy });
    const first = occupancy.read(key, Date.now()).lastUserTurnAt;
    expect(first).toBe(sentBy === "server" ? null : 100);
    occupancyNow = 200;
    await service.steer(steerParams(), { sentBy });
    expect(occupancy.read(key, Date.now()).lastUserTurnAt).toBe(first);
    expect(runtime.sent).toHaveLength(1);
  });

  it("ignores a delivery accepted after the session closes and reopens", async () => {
    const key = { providerId: "claude", threadId: THREAD };
    const answer = deferred<TurnSteerOutcome>();
    runtime.respond = () => answer.promise;
    const delivery = service.steer(steerParams(), { sentBy: "user" });
    await vi.waitFor(() => expect(runtime.sent).toHaveLength(1));
    occupancy.closeSession(key, occupancy.openSession(key));
    occupancy.openSession(key);
    answer.resolve({ outcome: "accepted" });
    await delivery;
    expect(occupancy.read(key, Date.now()).lastUserTurnAt).toBeNull();
  });


  /** A new process on the same database file: new writer, repo, runtime and service, then startup reconcile. */
  async function restart() {
    await writer.close();
    writer = new ApplicationDatabaseWriter(dbPath);
    repo = new TurnSteerRepo(db, writer);
    runtime = new FakeTurnRuntime(repo);
    occupancy = new SessionOccupancyRegistry({ now: Date.now });
    occupancy.openSession({ providerId: "codex", threadId: THREAD });
    service = new TurnSteerService(repo, runtime, files(), occupancy);
    return service.reconcileAtStartup();
  }

  function files(): FileService {
    const workspaces = new WorkspaceRepo(db, writer);
    const git = new FakeGitExecutor();
    return new FileService(workspaces, new ThreadRepo(db, writer), new GitWorktreeService(workspaces, git, hostRuntime),
      git, hostRuntime);
  }

  async function steerUncertain() {
    runtime.respond = async () => ({ outcome: "unknown", detail: "socket closed" });
    await expect(service.steer(steerParams(), { sentBy: "user" })).resolves.toEqual({ status: "delivery_unknown", messageId: STEER_ID });
  }

  it("delivers once and answers a replay after a lost response without calling the provider again", async () => {
    await expect(service.steer(steerParams(), { sentBy: "user" })).resolves.toEqual({ status: "delivered", messageId: STEER_ID });
    await expect(service.steer(steerParams(), { sentBy: "user" })).resolves.toEqual({ status: "delivered", messageId: STEER_ID });

    expect(runtime.sent).toEqual([{ steerId: STEER_ID, message: "Use the staging database instead." }]);
    expect(runtime.saved).toEqual([{ threadId: THREAD, turnExecutionId: EXECUTION, messageId: STEER_ID,
      content: "Use the staging database instead." }]);
    expect(repo.find(STEER_ID)?.state).toBe("delivered");
    expect(service.listHeldSteers()).toEqual([]);
  });

  it("retains server notice attribution on delivered and uncertain steers", async () => {
    const options = { sentBy: "server", systemNotice: { kind: "delegated-task", presentation: "timeline", delegatedTasks: [
      { taskId: "task-review", threadId: "child-review", title: "Review", providerId: "codex", status: "completed" },
    ] } } satisfies Parameters<TurnSteerService["steer"]>[1];
    await service.steer(steerParams(), options);
    expect(runtime.saved[0]?.systemNotice).toEqual({ kind: "delegated-task", presentation: "timeline", delegatedTasks: [
      { taskId: "task-review", threadId: "child-review", title: "Review", providerId: "codex", status: "completed" },
    ] });
    runtime.respond = async () => ({ outcome: "unknown", detail: "Connection lost" });
    const uncertain = "00000000-0000-4000-8000-000000000099";
    await expect(service.steer({ ...steerParams(), messageId: uncertain }, options))
      .resolves.toEqual({ status: "delivery_unknown", messageId: uncertain });
    expect(repo.find(uncertain)?.payload.systemNotice).toEqual({ kind: "delegated-task", presentation: "timeline", delegatedTasks: [
      { taskId: "task-review", threadId: "child-review", title: "Review", providerId: "codex", status: "completed" },
    ] });
    await expect(service.steer(steerParams(), { sentBy: "user", systemNotice: { kind: "warning", presentation: "timeline" } }))
      .rejects.toMatchObject({ code: "INVALID_PARAMS" });
  });

  it("answers a steer whose transcript save hangs as delivered, so it is never offered again", async () => {
    const activity = vi.spyOn(occupancy, "userMessaged");
    const save = deferred<void>();
    runtime.saveGate = save.promise;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const result = service.steer(steerParams(), { sentBy: "user" });
      const duplicate = service.steer(steerParams(), { sentBy: "user" });
      await runtime.saveStarted.promise;
      await vi.advanceTimersByTimeAsync(TURN_STEER_SAVE_TIMEOUT_MS);
      await expect(result).resolves.toEqual({ status: "delivered", messageId: STEER_ID });
      await expect(duplicate).resolves.toEqual({ status: "delivered", messageId: STEER_ID });
      expect(occupancy.read({ providerId: "claude", threadId: THREAD }, Date.now()).lastUserTurnAt).toBe(100);
    } finally {
      vi.useRealTimers();
    }
    expect(repo.find(STEER_ID)?.state).toBe("delivered");
    expect(service.listHeldSteers()).toEqual([]);
    await expect(service.settleUnknownSteer({ messageId: STEER_ID, action: "send-again" }))
      .resolves.toEqual({ status: "closed" });

    save.resolve();
    await expect.poll(() => runtime.saved.length).toBe(1);
    expect(repo.find(STEER_ID)?.state).toBe("delivered");
    await expect(service.steer(steerParams(), { sentBy: "user" })).resolves.toEqual({ status: "delivered", messageId: STEER_ID });
    expect(runtime.sent).toHaveLength(1);
    expect(activity).toHaveBeenCalledTimes(1);
  });

  describe("mentions", () => {
    const content = "Follow @notes.md for the rollout.";
    const fileMention = (path: string): MessageMention => ({
      id: "mention-notes", kind: "file", label: "notes.md", path, range: { start: 7, end: 16 },
    });

    beforeEach(() => {
      NodeFS.writeFileSync(NodePath.join(workspaceDir, "notes.md"), "Roll out region by region.");
      NodeFS.writeFileSync(NodePath.join(directory, "notes.md"), "outside the workspace");
    });

    it("gives a provider without native mentions the file contents a new turn would get", async () => {
      const mentions = [fileMention("notes.md")];
      await expect(service.steer(steerParams({ content, mentions }), { sentBy: "user" }))
        .resolves.toEqual({ status: "delivered", messageId: STEER_ID });

      expect(runtime.sent).toEqual([{ steerId: STEER_ID, mentions,
        message: `${content}

---
<file path="notes.md">
Roll out region by region.
</file>` }]);
      expect(runtime.saved).toEqual([{ threadId: THREAD, turnExecutionId: EXECUTION, messageId: STEER_ID, content, mentions }]);
    });

    it("passes mentions to Codex as they are, since it reads them natively", async () => {
      runtime.providerId = "codex";
      const mentions = [fileMention("notes.md")];
      await expect(service.steer(steerParams({ content, mentions }), { sentBy: "user" }))
        .resolves.toEqual({ status: "delivered", messageId: STEER_ID });

      expect(runtime.sent).toEqual([{ steerId: STEER_ID, message: content, mentions }]);
    });

    it.each([
      ["a range that does not cover its label", { ...fileMention("notes.md"), range: { start: 0, end: 9 } }],
      ["a path outside the workspace", fileMention("../notes.md")],
      ["a file that does not exist", fileMention("missing.md")],
      ["an agent mention on a provider without them",
        { id: "mention-agent", kind: "agent", label: "notes.md", name: "notes", path: "agents/notes.md", range: { start: 7, end: 16 } }],
    ] satisfies Array<[string, MessageMention]>)("refuses %s before writing a row or calling the provider", async (_, mention) => {
      const steering = service.steer(steerParams({ content, mentions: [mention] }), { sentBy: "user" });

      await expect(steering).rejects.toMatchObject({ name: "TurnSteerMentionError", code: "INVALID_PARAMS" });
      expect(runtime.sent).toEqual([]);
      expect(repo.find(STEER_ID)).toBeNull();
    });
  });

  it("joins a duplicate that arrives while the provider call is in flight", async () => {
    const answer = deferred<TurnSteerOutcome>();
    runtime.respond = () => answer.promise;

    const first = service.steer(steerParams(), { sentBy: "user" });
    const duplicate = service.steer(steerParams(), { sentBy: "user" });
    await expect(service.steer(steerParams({ content: "Something else." }), { sentBy: "user" })).rejects.toMatchObject({ code: "INVALID_PARAMS" });
    answer.resolve({ outcome: "accepted" });

    await expect(Promise.all([first, duplicate])).resolves.toEqual([
      { status: "delivered", messageId: STEER_ID }, { status: "delivered", messageId: STEER_ID }]);
    expect(runtime.sent).toHaveLength(1);
  });

  it("refuses a settled id reused with different inputs", async () => {
    await service.steer(steerParams(), { sentBy: "user" });

    await expect(service.steer(steerParams({ content: "Different text." }), { sentBy: "user" }))
      .rejects.toMatchObject({ name: "TurnSteerConflictError", code: "INVALID_PARAMS" });
    await expect(service.steer(steerParams({ turnExecutionId: "execution-other" }), { sentBy: "user" }))
      .rejects.toMatchObject({ name: "TurnSteerConflictError" });
    expect(runtime.sent).toHaveLength(1);
  });

  it("holds a steer the provider took when the server died before saving it, and never resends it", async () => {
    await expect(service.steer(steerParams(), { sentBy: "user", stopAt: "after-provider-accepted" })).rejects.toBeInstanceOf(TurnSteerFaultStop);
    expect(repo.find(STEER_ID)?.state).toBe("pending");

    await expect(restart()).resolves.toEqual({ unknown: 1, deleted: 0 });

    expect(service.listHeldSteers()).toEqual([{ messageId: STEER_ID, threadId: THREAD,
      content: "Use the staging database instead.", state: "delivery_unknown" }]);
    await expect(service.steer(steerParams(), { sentBy: "user" })).resolves.toEqual({ status: "delivery_unknown", messageId: STEER_ID });
    expect(runtime.sent).toEqual([]);
  });

  it("returns delivery_unknown when the provider gives no answer or the call throws", async () => {
    await steerUncertain();
    // Held rows sort by time, then ID; give the older row a distinct fixture timestamp.
    db.prepare("UPDATE turn_steers SET created_at = ? WHERE message_id = ?").run(NOW, STEER_ID);

    runtime.respond = async () => { throw new Error("connection reset"); };
    const other = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
    await expect(service.steer(steerParams({ messageId: other }), { sentBy: "user" })).resolves.toEqual({ status: "delivery_unknown", messageId: other });

    expect(service.listHeldSteers().map((held) => [held.messageId, held.state])).toEqual([
      [STEER_ID, "delivery_unknown"], [other, "delivery_unknown"]]);
  });

  it("answers a steer whose transcript save failed as delivered, since the provider holds it", async () => {
    runtime.saveFails = true;
    await expect(service.steer(steerParams(), { sentBy: "user" })).resolves.toEqual({ status: "delivered", messageId: STEER_ID });

    expect(repo.find(STEER_ID)?.state).toBe("delivered");
    expect(service.listHeldSteers()).toEqual([]);
    await expect(service.steer(steerParams(), { sentBy: "user" })).resolves.toEqual({ status: "delivered", messageId: STEER_ID });
    expect(runtime.sent).toHaveLength(1);
  });

  it("stores a provider refusal and rethrows it on replay, so nothing is held", async () => {
    runtime.respond = async () => ({ outcome: "rejected", reason: "turn_not_running", detail: "turn finished" });
    await expect(service.steer(steerParams(), { sentBy: "user" })).rejects.toMatchObject({ name: "TurnSteerError", code: "turn_not_running" });
    await expect(service.steer(steerParams(), { sentBy: "user" })).rejects.toMatchObject({ name: "TurnSteerError", code: "turn_not_running" });

    const refused = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
    runtime.respond = async () => ({ outcome: "rejected", reason: "provider", detail: "input too large" });
    await expect(service.steer(steerParams({ messageId: refused }), { sentBy: "user" }))
      .rejects.toMatchObject({ code: "steer_rejected", detail: "input too large" });
    await expect(service.steer(steerParams({ messageId: refused }), { sentBy: "user" }))
      .rejects.toMatchObject({ code: "steer_rejected", detail: "input too large" });

    expect(runtime.sent).toHaveLength(2);
    expect(service.listHeldSteers()).toEqual([]);
  });

  it("checks the running turn before storing anything", async () => {
    runtime.running = null;
    await expect(service.steer(steerParams(), { sentBy: "user" })).rejects.toMatchObject({ code: "turn_not_running" });

    runtime.running = { turnExecutionId: "execution-next", steerable: true };
    await expect(service.steer(steerParams(), { sentBy: "user" })).rejects.toMatchObject({ code: "turn_not_running" });

    runtime.running = { turnExecutionId: EXECUTION, steerable: false };
    await expect(service.steer(steerParams(), { sentBy: "user" })).rejects.toMatchObject({ code: "steer_unsupported" });

    expect(repo.find(STEER_ID)).toBeNull();
    runtime.running = { turnExecutionId: EXECUTION, steerable: true };
    await expect(service.steer(steerParams(), { sentBy: "user" })).resolves.toEqual({ status: "delivered", messageId: STEER_ID });
  });

  it("removes an uncertain steer once across windows and replays", async () => {
    await steerUncertain();

    await expect(service.settleUnknownSteer({ messageId: STEER_ID, action: "remove" })).resolves.toEqual({ status: "removed" });
    await expect(service.settleUnknownSteer({ messageId: STEER_ID, action: "remove" })).resolves.toEqual({ status: "closed" });
    await expect(service.settleUnknownSteer({ messageId: STEER_ID, action: "send-again" })).resolves.toEqual({ status: "closed" });
    await expect(service.steer(steerParams(), { sentBy: "user" })).resolves.toEqual({ status: "closed", messageId: STEER_ID });
    expect(service.listHeldSteers()).toEqual([]);
    expect(runtime.sent).toHaveLength(1);
  });

  it("queues one resend under a fresh id that survives a restart and is admitted once", async () => {
    await steerUncertain();

    const queued = await service.settleUnknownSteer({ messageId: STEER_ID, action: "send-again" });
    if (queued.status !== "requeued") throw new Error(`expected requeued, got ${queued.status}`);
    const replacement = queued.replacementMessageId;
    expect(replacement).toMatch(UUID);
    expect(replacement).not.toBe(STEER_ID);
    await expect(service.settleUnknownSteer({ messageId: STEER_ID, action: "send-again" }))
      .resolves.toEqual({ status: "requeued", replacementMessageId: replacement });

    await expect(restart()).resolves.toEqual({ unknown: 0, deleted: 0 });
    expect(service.listHeldSteers()).toEqual([{ messageId: STEER_ID, threadId: THREAD,
      content: "Use the staging database instead.", state: "resend_queued", replacementMessageId: replacement }]);
    await expect(service.steer(steerParams(), { sentBy: "user" })).resolves.toEqual({ status: "closed", messageId: STEER_ID });
    await expect(service.steer(steerParams({ messageId: replacement }), { sentBy: "user" })).rejects.toMatchObject({ code: "steer_unsupported" });

    // Turn admission runs this claim inside the transaction that starts the resend's turn.
    const admission = new TurnSteerStore(db);
    expect(admission.claimResend(STEER_ID, "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f")).toBe(false);
    expect(admission.claimResend(STEER_ID, replacement)).toBe(true);
    expect(admission.claimResend(STEER_ID, replacement)).toBe(false);

    expect(service.listHeldSteers()).toEqual([]);
    await expect(service.settleUnknownSteer({ messageId: STEER_ID, action: "send-again" })).resolves.toEqual({ status: "closed" });
    await expect(service.settleUnknownSteer({ messageId: STEER_ID, action: "remove" })).resolves.toEqual({ status: "closed" });
    await expect(service.steer(steerParams({ messageId: replacement }), { sentBy: "user" })).rejects.toMatchObject({ code: "steer_unsupported" });
    expect(runtime.sent).toEqual([]);
  });

  it("deletes settled steers past retention at startup and keeps held ones", async () => {
    await service.steer(steerParams(), { sentBy: "user" });
    const held = "4d5e6f7a-8b9c-4d0e-8f1a-2b3c4d5e6f7a";
    runtime.respond = async () => ({ outcome: "unknown", detail: "socket closed" });
    await service.steer(steerParams({ messageId: held }), { sentBy: "user" });
    db.prepare("UPDATE turn_steers SET updated_at = ?").run("2020-01-01T00:00:00.000Z");

    await expect(restart()).resolves.toEqual({ unknown: 0, deleted: 1 });
    expect(repo.find(STEER_ID)).toBeNull();
    expect(service.listHeldSteers().map((steer) => steer.messageId)).toEqual([held]);
  });
});
