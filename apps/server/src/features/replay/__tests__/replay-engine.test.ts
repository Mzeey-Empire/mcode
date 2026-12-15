import "reflect-metadata";
import { WS_METHODS } from "@mcode/contracts/ws/methods";
import { REPLAY_METHOD_ACCESS } from "../../../application/transport/replay-method-access.js";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { FileService } from "../../projects/files/file-service.js";
import { GitWorktreeService } from "../../projects/git/git-worktree-service.js";
import { RealGitExecutor } from "../../projects/git/execution/real-git-executor.js";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { PlanService } from "../../agents/planning/plan-service.js";
import { PlanFileWriter } from "../../agents/planning/plan-file-writer.js";
import { TurnSnapshotRepo } from "../../agents/turns/persistence/turn-snapshot-repo.js";
import { TurnSnapshotRangeReader } from "../../projects/diffs/snapshots/turn-snapshot-range.js";
import { GoalLifecycleService } from "../../agents/goals/goal-lifecycle-service.js";
import { DelegatedTaskStore } from "../../thread-control/delegation/delegated-task-store.js";
import { AgentRuntimeCommandPort } from "../../agents/orchestration/agent-turn-command-port.js";
import * as NodeURL from "node:url";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockMessage } from "@mcode/contracts/testing";
import { ParentNarrativeRecoveryItemSchema } from "@mcode/contracts/models/narrative-recovery";
import type { CanonicalAgentEvent, CanonicalAgentEventEnvelope } from "@mcode/contracts/compat/agent-model";
import { ReplayFixtureV1Schema, type ReplayStatus } from "@mcode/contracts/models/replay";
import { openAgentStorageTestDatabase, agentStorageTestWriter, closeAgentStorageTestDatabases } from "../../agents/__tests__/agent-storage-fixture.js";
import { CanonicalAgentBoundary } from "../../agents/canonical/canonical-agent-boundary.js";
import { CanonicalAgentStore } from "../../agents/canonical/canonical-agent-store.js";
import { CanonicalAgentWriterClient } from "../../agents/canonical/canonical-agent-writer-client.js";
import { NarrativeStore } from "../../agents/conversation/narrative/narrative-store.js";
import { MessageRepo } from "../../agents/conversation/persistence/message-repo.js";
import { ToolCallRecordRepo } from "../../agents/tools/persistence/tool-call-record-repo.js";
import { ThoughtSegmentRepo } from "../../agents/conversation/narrative/persistence/thought-segment-repo.js";
import { HookExecutionRepo } from "../../agents/events/persistence/hook-execution-repo.js";
import { SubagentRosterService } from "../../agents/collaboration/subagent-roster-service.js";
import { ProviderRegistry } from "../../providers/composition/provider-registry.js";
import { ReplayEngine, type ReplayClock } from "../replay-engine.js";
import { ReplayScratchWriter } from "../scratch-writer.js";
import { loadReplayFixtures } from "../fixture-loader.js";
import { notifyCommittedCanonicalEvents, subscribeCommittedCanonicalEvents } from "../../agents/canonical/committed-canonical-events.js";
import { createReplayRuntime } from "../replay-runtime.js";
import { routeReplayMessage } from "../replay-rpc.js";
import { routeMessage } from "../../../application/transport/ws-router.js";
import { TurnDiffService } from "../../agents/turns/turn-diff-service.js";
import { TurnDiffRepo } from "../../agents/turns/persistence/turn-diff-repo.js";
import type { WebSocketRequest, WebSocketResponse } from "@mcode/contracts/ws/protocol";
import * as push from "../../../application/transport/push.js";
import { routePushSubscriptionRpc } from "../../../application/transport/push-subscription-rpc.js";
import { CanonicalAgentProgressFrameSchema, type CanonicalAgentProgressFrame } from "@mcode/contracts/models/canonical-agent-progress";
import type { WebSocket } from "ws";

const NOW = "2000-01-01T00:00:00.000Z";

function contents(canonical: CanonicalAgentStore, threadId: string): unknown[] {
  const recovery = canonical.recoverThread(threadId, { conversationRevision: Number.MAX_SAFE_INTEGER, rosterRevision: 0 });
  if (recovery.mode !== "snapshot") throw new Error("Expected authoritative snapshot");
  return Object.values(recovery.snapshot.state.items).filter((item) => item.threadId === threadId).map((item) => item.payload.content);
}

class Clock implements ReplayClock {
  time = 0;
  delays: number[] = [];
  callbacks: (() => void)[] = [];
  now = () => this.time;
  wallNow = () => this.time;
  schedule = (callback: () => void, delayMs: number) => {
    this.delays.push(delayMs);
    this.callbacks.push(callback);
    return () => { this.callbacks = this.callbacks.filter((entry) => entry !== callback); };
  };
  advance(ms: number): void {
    this.time += ms;
    const callbacks = this.callbacks.splice(0);
    for (const callback of callbacks) callback();
  }
}

// endAtMs ends both children and the recording at one instant, so the last events tie at durationMs.
function fixture(endAtMs?: number) {
  const events: { atMs: number; order: number; envelope: CanonicalAgentEventEnvelope }[] = [];
  const sequences = new Map<string, number>();
  function add(threadId: string, atMs: number, payload: CanonicalAgentEvent, turnId?: string) {
    const sequence = (sequences.get(threadId) ?? 0) + 1;
    sequences.set(threadId, sequence);
    const executionId = `00000000-0000-4000-8000-00000000000${["parent", "left", "right"].indexOf(threadId)}`;
    events.push({ atMs, order: events.length, envelope: {
      eventId: `event-${events.length}`, routing: { threadId, executionId, turnId,
        ...(payload.type === "item.recorded" ? { itemId: payload.item.id } : {}) },
      sourceProviderId: "codex", sourceIdentities: [], acceptedSequence: sequence, durableRevision: sequence,
      serverTimestamps: { acceptedAt: NOW }, payload,
    } });
  }
  function start(id: string, atMs: number) {
    const thread = { id, workspaceId: "workspace", rootThreadId: "parent", providerId: "codex",
      providerIdentities: [], activityState: "Idle", conversationRevision: 0, rosterRevision: 0,
      createdAt: NOW, updatedAt: NOW, ...(id === "parent" ? {} : { parentThreadId: "parent", owningParentThreadId: "parent" }),
    } satisfies Extract<CanonicalAgentEvent, { type: "thread.recorded" }>["thread"];
    if (id === "parent") add(id, atMs, { type: "thread.recorded", thread });
    else add("parent", atMs, { type: "child-thread.recorded", parentThreadId: "parent", childThread: thread });
    add(id, atMs, { type: "turn.created", turn: {
      id: `turn-${id}`, threadId: id, status: "Pending", trigger: { kind: "user" }, attemptOf: null,
      permissionMode: "full", approvalReviewMode: "manual", approvalReviewReason: "fixture",
      providerIdentities: [], startedAt: null, providerStartedAt: null, endedAt: null, ending: null,
      createdAt: NOW, updatedAt: NOW,
    } }, `turn-${id}`);
    add(id, atMs, { type: "turn.started", startedAt: NOW }, `turn-${id}`);
    add(id, atMs, { type: "item.recorded", item: {
      id: `item-${id}`, threadId: id, turnId: `turn-${id}`, kind: "message", providerIdentities: [],
      payload: { role: "assistant", content: id, projection: "message", message: createMockMessage({
        id: `message-${id}`, thread_id: id, role: "assistant", content: id, timestamp: NOW, sequence: 1,
      }) }, createdAt: NOW, updatedAt: NOW,
    } }, `turn-${id}`);
  }
  start("parent", 0);
  start("left", 100);
  start("right", 200);
  add("left", endAtMs ?? 300, { type: "turn.completed", endedAt: NOW }, "turn-left");
  add("right", endAtMs ?? 400, { type: "turn.interrupted", endedAt: NOW, reason: "fixture" }, "turn-right");
  return ReplayFixtureV1Schema().parse({ version: 1, id: "synthetic", title: "Synthetic replay",
    rootThreadId: "parent", durationMs: endAtMs ?? 500,
    threads: ["parent", "left", "right"].map((id) => ({ id, parentThreadId: id === "parent" ? null : "parent",
      delegationCoordinatorThreadId: null, savedStatus: "interrupted" })), events,
    delegatedTasks: [{ taskId: "left-task", coordinatorThreadId: "parent", childThreadId: "left", clientRequestId: "request",
      title: "Child task", prompt: "Synthetic", providerId: "codex", modelId: "gpt-test", reasoningLevel: null,
      creatorTurnId: "turn-parent", sourceToolCallId: null, sourceMessageId: null, createdAtMs: 75, endedAtMs: endAtMs ?? 300,
      stateChanges: [{ atMs: 75, state: "pending" }, { atMs: 100, state: "running" },
        { atMs: endAtMs ?? 300, state: "interrupted" }] }],
  });
}

const engines: ReplayEngine[] = [];
const unsubscribe: (() => void)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const stop of unsubscribe.splice(0)) stop();
  for (const engine of engines.splice(0)) engine.dispose();
  await closeAgentStorageTestDatabases();
});

async function harness(onPublication: (clock: Clock) => void = () => {}, endAtMs?: number, recording = fixture(endAtMs)) {
  const db = openAgentStorageTestDatabase();
  const clock = new Clock();
  const statuses: ReplayStatus[] = [];
  const publications: { generation: number; events: readonly CanonicalAgentEventEnvelope[] }[] = [];
  const rosterChanges: { generation: number; threadIds: readonly string[] }[] = [];
  const frames: CanonicalAgentProgressFrame[] = [];
  const scratch = new ReplayScratchWriter(db, (generation, events) => {
    publications.push({ generation, events });
    onPublication(clock);
    notifyCommittedCanonicalEvents(events, { replay: { fixtureId: "synthetic", generation } });
  }, (_fixtureId, generation, threadIds) => rosterChanges.push({ generation, threadIds }),
  (frame: CanonicalAgentProgressFrame) => frames.push(CanonicalAgentProgressFrameSchema().parse(frame)));
  const engine = new ReplayEngine([recording], scratch, clock, (status) => statuses.push(status));
  engines.push(engine);
  await engine.initialize();
  const writer = agentStorageTestWriter(db);
  const canonical = new CanonicalAgentBoundary(db, writer, new CanonicalAgentWriterClient(writer), () => {});
  const messageRepo = new MessageRepo(db, writer);
  const toolCallRecordRepo = new ToolCallRecordRepo(db, writer);
  const thoughtSegmentRepo = new ThoughtSegmentRepo(db, writer);
  const hookExecutionRepo = new HookExecutionRepo(db, writer);
  const narrative = new NarrativeStore(messageRepo, toolCallRecordRepo, thoughtSegmentRepo, hookExecutionRepo, db);
  const roster = new SubagentRosterService(canonical, new ProviderRegistry([]), narrative, db);
  const workspaces = new WorkspaceRepo(db, writer);
  const threads = new ThreadRepo(db, writer);
  const executor = new RealGitExecutor();
  const worktrees = new GitWorktreeService(workspaces, executor, hostRuntime);
  const snapshots = new TurnSnapshotRepo(db, writer);
  const deps = {
    replay: { engine, route: routeReplayMessage, dispose: () => engine.dispose() },
    messageRepo, toolCallRecordRepo, thoughtSegmentRepo, hookExecutionRepo, narrativeStore: narrative,
    workspaceService: workspaces, workspaceRepo: workspaces, threadService: threads, threadRepo: threads,
    fileService: new FileService(workspaces, threads, worktrees, executor, hostRuntime),
    planService: new PlanService(writer, undefined, new PlanFileWriter(() => [])),
    goalLifecycleService: new GoalLifecycleService(threads, new ProviderRegistry([]), writer, new AgentRuntimeCommandPort(), canonical),
    turnSnapshotRanges: new TurnSnapshotRangeReader(db, snapshots),
    turnDiffs: new TurnDiffService(new TurnDiffRepo(db, writer)),
  };
  async function request(request: WebSocketRequest): Promise<WebSocketResponse> {
    return Reflect.apply(routeMessage, undefined, [JSON.stringify(request), deps]);
  }
  const recover = (threadId: string) => routePushSubscriptionRpc("push.setThreadSubscriptions", { threadIds: [threadId] },
    { replay: deps.replay, canonicalSink: canonical }, {} as WebSocket);
  return { db, engine, clock, statuses, publications, rosterChanges, scratch, request, recover, frames, canonical: new CanonicalAgentStore(db, () => {}), roster };
}

describe("server replay engine", () => {
  it("recovers a populated snapshot at a seek cursor", async () => {
    const { engine, recover } = await harness();
    const status = await engine.command("synthetic", { type: "seek", offsetMs: 150 });
    const response = recover(engine.threadId("synthetic", "parent"));
    expect(response).toMatchObject({ canonicalRecoveries: [{ epoch: `replay:synthetic:${status.generation}`,
      acceptedThrough: 0, savedThrough: 0, retained: [], durable: { mode: "snapshot" } }] });
    const recovery = (response as { canonicalRecoveries: unknown[] }).canonicalRecoveries[0];
    const parsed = CanonicalAgentProgressFrameSchema().parse(recovery);
    if (parsed.phase !== "recovery" || parsed.durable.mode !== "snapshot") throw new Error("Expected snapshot recovery");
    expect(Object.keys(parsed.durable.snapshot.state.turns)).toHaveLength(2);
    expect(Object.keys(parsed.durable.snapshot.state.items)).toHaveLength(2);
  });

  it("loads recorded replay providers in the roster without accepting unknown providers", async () => {
    const { engine, db, roster } = await harness();
    await engine.command("synthetic", { type: "seek", offsetMs: 150 });
    const parent = engine.threadId("synthetic", "parent");
    const child = engine.threadId("synthetic", "left");
    db.query("UPDATE canonical_agent_threads SET provider_id = 'replay' WHERE id = ?").run(child);
    expect(roster.loadRoster({ owningParentThreadId: parent }).entries.map((entry) => entry.provider)).toEqual(["replay"]);
    db.query("UPDATE canonical_agent_threads SET provider_id = 'unknown-provider' WHERE id = ?").run(child);
    expect(() => roster.loadRoster({ owningParentThreadId: parent })).toThrow();
  });

  it("does not publish running descendants for a recorded child without a recorded turn", async () => {
    const recording = fixture();
    recording.events = recording.events.filter((event) => event.envelope.routing.threadId !== "left")
      .map((event, order) => ({ ...event, order }));
    const { runtime } = await replayRuntime(recording, new Clock());
    const broadcast = vi.spyOn(push, "broadcast");
    try {
      await runtime.engine.command("synthetic", { type: "seek", offsetMs: 150 });
      expect(attentions(broadcast).filter((attention) => attention.threadId === runtime.engine.threadId("synthetic", "parent"))
        .map((attention) => attention.descendants)).toEqual(["none"]);
    } finally {
      runtime.dispose();
    }
    const { engine, roster } = await harness(() => {}, undefined, recording);
    const parent = engine.threadId("synthetic", "parent");
    await engine.command("synthetic", { type: "seek", offsetMs: 150 });
    expect(roster.loadRoster({ owningParentThreadId: parent }).entries.map((entry) => entry.status)).toEqual(["finished"]);
    expect(roster.loadLiveStatuses(parent)).toEqual([]);
    await engine.command("synthetic", { type: "seek", offsetMs: 250 });
    expect(roster.loadRoster({ owningParentThreadId: parent }).entries.map((entry) => entry.status)).toEqual(["running", "finished"]);
    expect(roster.loadLiveStatuses(parent)).toEqual(["running"]);
  });

  it("publishes accepted then saved with contiguous independent thread positions", async () => {
    const { engine, clock, frames } = await harness();
    await engine.command("synthetic", { type: "play" });
    clock.advance(250);
    await engine.idle();
    expect(frames.map((frame) => frame.phase)).toEqual(["accepted", "saved", "accepted", "saved", "accepted", "saved", "accepted", "saved"]);
    for (const original of ["parent", "left", "right"]) {
      const accepted = frames.filter((frame) => frame.phase === "accepted" && frame.threadId === engine.threadId("synthetic", original));
      expect(accepted.flatMap((frame) => frame.events.map((event) => event.progressPosition?.sequence)))
        .toEqual(original === "parent" ? [1, 2, 3, 4, 5, 6] : [1, 2, 3]);
    }
  });

  it.each([false, true])("streams word pieces before the append checkpoint with response binding %s", async (bound) => {
    const recording = fixture();
    const item = recording.events[3];
    if (!item || item.envelope.payload.type !== "item.recorded") throw new Error("Missing synthetic item");
    const itemId = `assistant-response-text:${item.envelope.routing.executionId}`;
    item.envelope.routing.itemId = itemId;
    item.envelope.payload.item.id = itemId;
    item.envelope.payload.item.payload = { projection: "assistantText", content: "", isStreaming: true };
    recording.events.push({ atMs: 500, order: 14, envelope: { ...item.envelope, eventId: "append", acceptedSequence: 7,
      payload: { type: "item.content-appended", text: "one two three four", offset: 0, updatedAt: NOW } } });
    if (bound) {
      recording.events.push({ atMs: 500, order: 15, envelope: { ...item.envelope, eventId: "response-bound", acceptedSequence: 8,
        payload: { type: "turn.response-bound", messageId: "response", outcome: "completed", endedAt: NOW } } });
    }
    const { engine, clock, frames } = await harness(undefined, undefined, recording);
    await engine.command("synthetic", { type: "play" });
    clock.advance(450);
    await engine.idle();
    expect(frames.filter((frame) => frame.phase === "live")).toMatchObject([
      { after: 6, events: [{ type: "textDelta", delta: "one ", isFinalResponse: bound, textItemId: expect.stringMatching(/^assistant-text:[a-f0-9]{64}$/) }] },
      { after: 6, events: [{ type: "textDelta", delta: "two ", isFinalResponse: bound, textItemId: expect.stringMatching(/^assistant-text:[a-f0-9]{64}$/) }] },
    ]);
    expect(clock.delays.at(-1)).toBe(25);
    clock.advance(50);
    await engine.idle();
    expect(frames.slice(-3).map((frame) => frame.phase)).toEqual(["live", "accepted", "saved"]);
    expect(frames.filter((frame) => frame.phase === "live").flatMap((frame) => frame.events)
      .map((event) => event.type === "textDelta" ? event.delta : "").join("")).toBe("one two three four");
  });

  /** Two text items in one execution: narration recorded with content, then the response item appended and bound. */
  function textRecording(narration: string, response: string, bound = true) {
    const recording = fixture();
    const first = recording.events[3];
    if (!first || first.envelope.payload.type !== "item.recorded") throw new Error("Missing synthetic item");
    const item = first.envelope.payload.item;
    const narrationId = "assistant-text:narration";
    const responseId = `assistant-response-text:${first.envelope.routing.executionId}`;
    first.envelope.routing.itemId = narrationId;
    first.envelope.payload.item = { ...item, id: narrationId, payload: { projection: "assistantText", content: narration, isStreaming: true } };
    const routing = { ...first.envelope.routing, itemId: responseId };
    recording.events.push(
      { atMs: 450, order: 14, envelope: { ...first.envelope, eventId: "response-item", acceptedSequence: 7, routing,
        payload: { type: "item.recorded", item: { ...item, id: responseId, payload: { projection: "assistantText", content: "", isStreaming: true } } } } },
      { atMs: 500, order: 15, envelope: { ...first.envelope, eventId: "response-append", acceptedSequence: 8, routing,
        payload: { type: "item.content-appended", text: response, offset: 0, updatedAt: NOW } } },
    );
    if (bound) {
      recording.events.push({ atMs: 500, order: 16, envelope: { ...first.envelope, eventId: "response-bound", acceptedSequence: 9, routing,
        payload: { type: "turn.response-bound", messageId: "response", outcome: "completed", endedAt: NOW } } });
    }
    return recording;
  }

  async function liveDeltas(recording: ReturnType<typeof fixture>) {
    const { engine, clock, frames } = await harness(undefined, undefined, recording);
    await engine.command("synthetic", { type: "play" });
    clock.advance(500);
    await engine.idle();
    return frames.filter((frame) => frame.phase === "live").flatMap((frame) => frame.events)
      .flatMap((event) => event.type === "textDelta" ? [event] : []);
  }

  it("marks only the item bound as the response final while narration streams as non-final", async () => {
    const deltas = await liveDeltas(textRecording("alpha beta", "gamma delta"));
    expect(deltas.map((delta) => [delta.delta, delta.isFinalResponse])).toEqual([
      ["alpha ", false], ["beta", false], ["gamma ", true], ["delta", true]]);
    expect(new Set(deltas.map((delta) => delta.textItemId)).size).toBe(2);
  });

  it("streams no final response text when the execution never binds a response", async () => {
    const deltas = await liveDeltas(textRecording("alpha beta", "gamma delta", false));
    expect(deltas.map((delta) => delta.isFinalResponse)).toEqual([false, false, false, false]);
  });

  it("classifies narration a clear removes apart from the answer later written to the same item", async () => {
    const recording = fixture();
    const first = recording.events[3];
    if (!first || first.envelope.payload.type !== "item.recorded") throw new Error("Missing synthetic item");
    const item = first.envelope.payload.item;
    const itemId = `assistant-response-text:${first.envelope.routing.executionId}`;
    const routing = { ...first.envelope.routing, itemId };
    first.envelope.routing = routing;
    first.envelope.payload.item = { ...item, id: itemId, payload: { projection: "assistantText", content: "", isStreaming: true } };
    const recorded = (content: string, isStreaming: boolean) =>
      ({ type: "item.recorded" as const, item: { ...item, id: itemId, payload: { projection: "assistantText", content, isStreaming } } });
    const at = (atMs: number, order: number, payload: CanonicalAgentEvent) =>
      ({ atMs, order, envelope: { ...first.envelope, eventId: `same-item-${order}`, acceptedSequence: order - 7, routing, payload } });
    // One execution's response item: narration, a non-final clear, then the answer opened by a whole write and bound.
    recording.events.push(
      at(420, 14, { type: "item.content-appended", text: "alpha beta", offset: 0, updatedAt: NOW }),
      at(440, 15, recorded("", false)),
      at(460, 16, recorded("gamma delta", true)),
      at(480, 17, { type: "item.content-appended", text: " epsilon", offset: 11, updatedAt: NOW }),
      at(500, 18, { type: "turn.response-bound", messageId: "response", outcome: "completed", endedAt: NOW }),
    );
    const deltas = await liveDeltas(recording);
    expect(deltas.map((delta) => [delta.delta, delta.isFinalResponse])).toEqual([
      ["alpha ", undefined], ["beta", undefined], ["gamma ", true], ["delta", true], [" epsilon", true]]);
    expect(new Set(deltas.map((delta) => delta.textItemId)).size).toBe(1);
  });

  it.each([[21, 11], [100, 20], [401, 20]])("splits %i words into %i pieces at most 20 and keeps every character", async (count, pieces) => {
    const separators = [" ", "  ", "\n\n", "\t"];
    const text = `  ${Array.from({ length: count }, (_, index) => `w${index}${separators[index % separators.length]}`).join("")}`;
    const deltas = await liveDeltas(textRecording("", text));
    expect(deltas).toHaveLength(pieces);
    expect(deltas.map((delta) => delta.delta).join("")).toBe(text);
  });

  it("resets positions silently on seek and recovers a mid-play subscriber at the committed cut", async () => {
    const { engine, clock, frames, recover } = await harness();
    await engine.command("synthetic", { type: "play" });
    clock.advance(250);
    await engine.idle();
    const parent = engine.threadId("synthetic", "parent");
    expect(recover(parent)).toMatchObject({ canonicalRecoveries: [{ acceptedThrough: 6, savedThrough: 6, retained: [] }] });
    const count = frames.length;
    const sought = await engine.command("synthetic", { type: "seek", offsetMs: 0 });
    expect(frames).toHaveLength(count);
    expect(recover(parent)).toMatchObject({ canonicalRecoveries: [{ acceptedThrough: 0, savedThrough: 0 }] });
    await engine.command("synthetic", { type: "play" });
    clock.advance(100);
    await engine.idle();
    expect(frames[count]).toMatchObject({ phase: "accepted", epoch: `replay:synthetic:${sought.generation}`, from: 0, through: 1 });
  });

  it("pauses at the elapsed offset without publishing, and the next play commits what came due", async () => {
    const { engine, clock, frames } = await harness();
    await engine.command("synthetic", { type: "play" });
    clock.advance(1);
    await engine.idle();
    const count = frames.length;
    const before = await engine.status("synthetic");
    clock.time = 250;
    const paused = await engine.command("synthetic", { type: "pause" });
    expect(frames).toHaveLength(count);
    expect(paused).toMatchObject({ playing: false, offsetMs: 250, cursor: before.cursor });
    expect(Date.parse(paused.replayTime) - Date.parse(before.replayTime)).toBe(249);
    await engine.command("synthetic", { type: "play" });
    clock.advance(1);
    await engine.idle();
    expect(frames.length).toBeGreaterThan(count);
    expect(await engine.status("synthetic")).toMatchObject({ offsetMs: 251 });
  });

  it("keeps the committed position, epoch and frames when a rebuild fails", async () => {
    const { engine, clock, frames, db, recover } = await harness();
    await engine.command("synthetic", { type: "play" });
    clock.advance(250);
    await engine.idle();
    const parent = engine.threadId("synthetic", "parent");
    const playing = await engine.status("synthetic");
    const epoch = `replay:synthetic:${playing.generation}`;
    const count = frames.length;
    db.exec("CREATE TRIGGER fail_progress_rebuild BEFORE INSERT ON canonical_agent_events BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
    expect(await engine.command("synthetic", { type: "seek", offsetMs: 400 }))
      .toMatchObject({ error: "Replay write failed", generation: playing.generation, cursor: playing.cursor });
    expect(frames).toHaveLength(count);
    expect(engine.positionForThread(parent)).toBe(6);
    expect(recover(parent)).toMatchObject({ canonicalRecoveries: [{ epoch, acceptedThrough: 6, savedThrough: 6, retained: [] }] });
    db.exec("DROP TRIGGER fail_progress_rebuild");
    await engine.command("synthetic", { type: "play" });
    clock.advance(250);
    await engine.idle();
    expect(frames.slice(count).find((frame) => frame.phase === "accepted" && frame.threadId === engine.threadId("synthetic", "left")))
      .toMatchObject({ epoch, from: 3, through: 4 });
  });

  it("pushes descendants from recorded children and ignores an unfinished background tool", async () => {
    const db = openAgentStorageTestDatabase();
    const directory = NodePath.join(NodePath.dirname(db.filename), "synthetic-replay-fixtures");
    NodeFS.mkdirSync(directory, { recursive: true });
    const recording = fixture();
    const background = recording.events[3];
    if (!background) throw new Error("Missing synthetic event");
    background.envelope.payload = { type: "publication.recorded", publicationId: "1", event: {
      type: "toolBackgrounded", threadId: "parent", toolCallId: "background-call", turnExecutionId: background.envelope.routing.executionId,
    } };
    NodeFS.writeFileSync(NodePath.join(directory, "synthetic.json"), JSON.stringify(recording));
    const broadcast = vi.spyOn(push, "broadcast");
    const runtime = await createReplayRuntime({ nodeEnv: "development", databasePath: db.filename, fixturesDirectory: directory });
    if (!runtime) throw new Error("Missing development replay runtime");
    try {
      await runtime.engine.command("synthetic", { type: "seek", offsetMs: 250 });
      expect(broadcast.mock.calls.filter(([channel]) => channel === "thread.attention").map(([, attention]) => attention))
        .toContainEqual(expect.objectContaining({ threadId: runtime.engine.threadId("synthetic", "parent"), descendants: "running" }));
      broadcast.mockClear();
      await runtime.engine.command("synthetic", { type: "seek", offsetMs: 400 });
      expect(broadcast.mock.calls.filter(([channel]) => channel === "thread.attention").map(([, attention]) => attention))
        .toContainEqual(expect.objectContaining({ threadId: runtime.engine.threadId("synthetic", "parent"), descendants: "none" }));
    } finally {
      runtime.dispose();
    }
  });

  async function replayRuntime(recording: ReturnType<typeof fixture>, clock: ReplayClock) {
    const db = openAgentStorageTestDatabase();
    const directory = NodePath.join(NodePath.dirname(db.filename), "synthetic-replay-fixtures");
    NodeFS.mkdirSync(directory, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(directory, "synthetic.json"), JSON.stringify(recording));
    const runtime = await createReplayRuntime({ nodeEnv: "development", databasePath: db.filename, fixturesDirectory: directory, clock });
    if (!runtime) throw new Error("Missing development replay runtime");
    return { runtime, db };
  }

  function attentions(broadcast: { mock: { calls: unknown[][] } }) {
    return broadcast.mock.calls.filter(([channel]) => channel === "thread.attention")
      .map(([, attention]) => attention as { threadId: string; descendants: string });
  }

  it("pushes attention only for threads a committed batch touched and the owner of a child", async () => {
    const clock = new Clock();
    const { runtime } = await replayRuntime(fixture(), clock);
    const broadcast = vi.spyOn(push, "broadcast");
    try {
      await runtime.engine.command("synthetic", { type: "play" });
      clock.advance(150);
      await runtime.engine.idle();
      const threadId = (original: string) => runtime.engine.threadId("synthetic", original);
      const pushed = attentions(broadcast);
      expect(pushed.length).toBeGreaterThan(0);
      expect(new Set(pushed.map((attention) => attention.threadId))).toEqual(new Set([threadId("parent"), threadId("left")]));
      expect(pushed.at(-1)).toMatchObject({ threadId: threadId("parent"), descendants: "running" });
    } finally {
      runtime.dispose();
    }
  });

  it("counts a child toward descendants only when the roster would call its status live", async () => {
    const clock = new Clock();
    const { runtime, db } = await replayRuntime(fixture(), clock);
    // The SQL filter keeps any turn without an end time, but the roster reads an interrupted one as stopped.
    for (const event of ["INSERT", "UPDATE"]) {
      db.exec(`CREATE TRIGGER interrupted_open_turn_${event.toLowerCase()} AFTER ${event} ON canonical_agent_turns
        WHEN NEW.ended_at IS NULL AND NEW.status = 'Running'
        BEGIN UPDATE canonical_agent_turns SET status = 'Interrupted' WHERE id = NEW.id; END`);
    }
    const broadcast = vi.spyOn(push, "broadcast");
    try {
      expect(await runtime.engine.command("synthetic", { type: "seek", offsetMs: 150 })).toMatchObject({ error: null });
      expect(attentions(broadcast)).toContainEqual(expect.objectContaining({
        threadId: runtime.engine.threadId("synthetic", "parent"), descendants: "none" }));
    } finally {
      runtime.dispose();
    }
  });

  it.each(["seek", "play"])("keeps a staged delegate message after its user message during %s", async (mode) => {
    const db = openAgentStorageTestDatabase();
    const recordings = await loadReplayFixtures(NodeURL.fileURLToPath(new URL("../../../../../../fixtures/replays", import.meta.url)));
    const recording = recordings.find((candidate) => candidate.id === "codex-luna-repo-scan");
    if (!recording) throw new Error("Missing committed recording");
    const delegateIndex = recording.events.findIndex(({ envelope }) => {
      if (envelope.payload.type !== "item.recorded") return false;
      const narrative = ParentNarrativeRecoveryItemSchema().safeParse(envelope.payload.item.payload.narrative);
      return narrative.success && narrative.data.kind === "toolCall" && narrative.data.record.tool_name === "mcp:mcode/delegate_task";
    });
    expect(delegateIndex).toBeGreaterThan(0);
    const scratch = new ReplayScratchWriter(db, () => {});
    const generation = scratch.claim(recording);
    const cursor = delegateIndex + 1;
    scratch.rebuild(recording, generation, mode === "seek" ? cursor : 0, 0, 0);
    if (mode === "play") scratch.advance(recording, generation, 0, cursor, 0, 0);
    const rows = db.query<{ role: string; sequence: number }, [string]>(`SELECT role, sequence FROM messages
      WHERE thread_id IN (SELECT thread_id FROM dev_replay_threads WHERE fixture_id = ?)
      ORDER BY sequence, id`).all(recording.id);
    expect(rows).toEqual([{ role: "user", sequence: 1 }, { role: "assistant", sequence: 2 }]);
    expect(db.query(`SELECT messages.sequence FROM tool_call_records
      JOIN messages ON messages.id = tool_call_records.message_id
      WHERE tool_name = 'mcp:mcode/delegate_task'`).values()).toEqual([[2]]);
  });

  it("restores compatibility rows and their generation when a seek fails during display projection", async () => {
    const db = openAgentStorageTestDatabase();
    const recording = fixture();
    for (const { envelope } of recording.events) {
      if (envelope.payload.type !== "item.recorded") continue;
      const item = envelope.payload.item;
      const content = `display:${item.threadId}`;
      item.payload = { role: "user", content, projection: "message", message: createMockMessage({
        id: `display-${item.id}`, thread_id: item.threadId, role: "user", content, timestamp: NOW, sequence: 1,
      }) };
    }
    const rosterChanges: number[] = [];
    const scratch = new ReplayScratchWriter(db, () => {}, (_fixtureId, generation) => rosterChanges.push(generation));
    const engine = new ReplayEngine([recording], scratch, new Clock());
    engines.push(engine);
    await engine.initialize();
    const canonical = new CanonicalAgentStore(db, () => {});
    await engine.command("synthetic", { type: "seek", offsetMs: 150 });
    const previous = await engine.status("synthetic");
    const parent = engine.threadId("synthetic", "parent");
    const messagesBefore = db.query("SELECT id, content FROM messages ORDER BY id").all();
    expect(db.query<{ content: string }, []>("SELECT content FROM messages ORDER BY content").all())
      .toEqual([{ content: "display:left" }, { content: "display:parent" }]);
    const changesBefore = rosterChanges.length;
    db.exec(`CREATE TRIGGER fail_replay_display BEFORE INSERT ON messages
      WHEN NEW.content = 'display:right' BEGIN SELECT RAISE(ABORT, 'synthetic display failure'); END`);
    expect(await engine.command("synthetic", { type: "seek", offsetMs: 400 })).toMatchObject({
      generation: previous.generation, cursor: previous.cursor, error: "Replay write failed",
    });
    expect(db.query("SELECT id, content FROM messages ORDER BY id").all()).toEqual(messagesBefore);
    expect(contents(canonical, parent)).toEqual(["display:parent"]);
    expect(rosterChanges).toHaveLength(changesBefore);
  });

  it("moves persisted replay ownership to a UUID workspace before rebuilding after restart", async () => {
    const { db, engine } = await harness();
    engine.dispose();
    db.exec(`INSERT INTO workspaces (id, name, path) VALUES ('dev:recorded-replays', 'Replays', '.dev/replays');
      UPDATE threads SET workspace_id = 'dev:recorded-replays';
      DELETE FROM workspaces WHERE id IN (SELECT workspace_id FROM dev_replay_projects);
      DELETE FROM dev_replay_projects;
      INSERT INTO dev_replay_projects VALUES ('dev:recorded-replays')`);
    const next = new ReplayEngine([fixture()], new ReplayScratchWriter(db, () => {}), new Clock());
    engines.push(next);
    await next.initialize();
    expect(await next.command("synthetic", { type: "seek", offsetMs: 250 })).toMatchObject({ error: null, generation: 3 });
    expect(db.query<{ id: string }, []>("SELECT id FROM workspaces").all()).toEqual([{ id: "e1b6c159-2602-43ee-80aa-fdf6b019d3a9" }]);
  });

  it("advances delegated tasks between canonical events and rolls them back with a failed rebuild", async () => {
    const { engine, clock, db, rosterChanges } = await harness();
    const tasks = new DelegatedTaskStore(db);
    const parent = engine.threadId("synthetic", "parent");
    await engine.command("synthetic", { type: "play" });
    clock.advance(1);
    await engine.idle();
    clock.advance(79);
    await engine.idle();
    expect(tasks.listByCoordinator(parent).map((task) => task.plan.replay?.state)).toEqual(["pending"]);
    clock.advance(70);
    await engine.idle();
    expect(tasks.listByCoordinator(parent).map((task) => task.plan.replay?.state)).toEqual(["running"]);
    expect(rosterChanges.at(-1)).toEqual({ generation: 1, threadIds: [parent] });
    db.exec("CREATE TRIGGER fail_replay BEFORE INSERT ON canonical_agent_events WHEN (SELECT count(*) FROM canonical_agent_events) = 5 BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
    const changes = rosterChanges.length;
    expect(await engine.command("synthetic", { type: "seek", offsetMs: 400 })).toMatchObject({ generation: 1, error: "Replay write failed" });
    expect(tasks.listByCoordinator(parent).map((task) => task.plan.replay?.state)).toEqual(["running"]);
    expect(rosterChanges).toHaveLength(changes);
    db.exec("DROP TRIGGER fail_replay");
    await engine.command("synthetic", { type: "seek", offsetMs: 400 });
    expect(tasks.listByCoordinator(parent).map((task) => task.plan.replay?.state)).toEqual(["interrupted"]);
    await engine.command("synthetic", { type: "seek", offsetMs: 50 });
    expect(tasks.listByCoordinator(parent)).toEqual([]);
  });

  it("classifies every registered RPC before it can touch replay state", () => {
    expect(Object.keys(REPLAY_METHOD_ACCESS).sort()).toEqual(Object.keys(WS_METHODS()).sort());
  });

  it("loads replay read-only panels and rejects send and child-stop mutations", async () => {
    const { engine, db, request } = await harness();
    const status = await engine.command("synthetic", { type: "seek", offsetMs: 250 });
    const threadId = status.rootThreadId;
    const workspaceId = db.query<{ workspace_id: string }, [string]>("SELECT workspace_id FROM threads WHERE id = ?").get(threadId)?.workspace_id;
    for (const [method, extra, expected] of [
      ["thread.goal.get", {}, { goal: null, authoritative: true, source: "unsupported", reason: "unsupported-provider" }],
      ["plan.snapshot", {}, { versions: [], comments: [], pendingImplement: null }],
      ["git.reviewComparison", { workspaceId, view: "uncommitted" }, { status: "unavailable", reason: "no-base" }],
      ["git.reviewState", { workspaceId }, { isGitRepo: false }],
      ["git.branchComparison", { workspaceId }, { base: null, compare: null, isUnborn: false, isComparisonAvailable: false }],
      ["snapshot.listByThread", {}, []],
    ] satisfies [string, object, unknown][]) {
      const response = await request({ id: method, method, params: { threadId, ...extra } });
      expect(response.error, method).toBeUndefined();
      expect(response.result, method).toMatchObject(expected);
    }
    const refresh = await request({ id: "refresh", method: "file.refresh", params: { threadId, workspaceId } });
    expect(refresh.error).toBeUndefined();
    const turns = await request({ id: "turns", method: "turnDiff.listTurns", params: { threadId } });
    expect(turns.error).toBeUndefined();
    expect(turns.result).toEqual([]);
    const send = await request({ id: "send", method: "agent.send", params: { threadId, content: "Synthetic" } });
    expect(send.error).toMatchObject({ code: "INTERNAL_ERROR", message: "Replay threads are read-only" });
    const stop = await request({ id: "stop", method: "agent.child.stop", params: {
      owningParentThreadId: threadId, childThreadId: engine.threadId("synthetic", "left"),
    } });
    expect(stop.error).toMatchObject({ code: "INTERNAL_ERROR", message: "Replay threads are read-only" });
  });

  it("anchors rebuilt thread and event times to the injected wall clock", async () => {
    const { engine, clock, db } = await harness();
    clock.time = Date.parse("2026-12-09T12:00:00.000Z");
    const status = await engine.command("synthetic", { type: "seek", offsetMs: 250 });
    const root = db.query<{ updated_at: string; workspace_id: string }, [string]>(
      "SELECT updated_at, workspace_id FROM threads WHERE id = ?").get(status.rootThreadId);
    expect(root?.updated_at).toBe("2026-12-09T11:59:59.950Z");
    expect(status.replayTime).toBe("2026-12-09T12:00:00.000Z");
    expect(root?.workspace_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    clock.advance(1_000);
    expect((await engine.status("synthetic")).replayTime).toBe(status.replayTime);
  });

  it("preserves time spent writing and publishing while playback is running", async () => {
    let writeTime = 0;
    const { engine, clock } = await harness((clock) => {
      clock.time += writeTime;
      writeTime = 0;
    });
    await engine.command("synthetic", { type: "play" });
    clock.advance(1);
    await engine.idle();
    writeTime = 20;
    clock.advance(99);
    await engine.idle();
    clock.advance(50);
    await engine.idle();
    expect(await engine.status("synthetic")).toMatchObject({ offsetMs: 170, cursor: 8, playing: true });
  });

  it("tags delayed roster pushes with the generation that created the child before a seek", async () => {
    vi.useFakeTimers();
    const broadcast = vi.spyOn(push, "broadcast");
    const { engine, clock, roster } = await harness();
    unsubscribe.push(roster.observeCommittedEvents());
    const generation = (await engine.status("synthetic")).generation;
    await engine.command("synthetic", { type: "play" });
    clock.advance(100);
    await engine.idle();
    const sought = await engine.command("synthetic", { type: "seek", offsetMs: 50 });
    expect(sought.generation).toBe(generation + 1);
    vi.advanceTimersByTime(250);
    const parentPushes = broadcast.mock.calls.filter(([channel, data]) => channel === "subagents.changed"
      && typeof data === "object" && data !== null && "threadId" in data
      && data.threadId === engine.threadId("synthetic", "parent"));
    expect(parentPushes).toHaveLength(1);
    expect(parentPushes[0]?.[1]).toMatchObject({ replay: { fixtureId: "synthetic", generation } });
  });

  it("excludes normal turn observers from replay publication", () => {
    const ordinaryEvents: string[] = [];
    unsubscribe.push(subscribeCommittedCanonicalEvents((events) => ordinaryEvents.push(...events.map((event) => event.payload.type))));
    notifyCommittedCanonicalEvents(fixture().events.map((event) => event.envelope), { replay: { fixtureId: "synthetic", generation: 1 } });
    expect(ordinaryEvents).toEqual([]);
  });

  it("rebuilds beyond 256 events with writer-allocated contiguous sequences and fresh generation identities", async () => {
    const db = openAgentStorageTestDatabase();
    const original = fixture();
    const first = original.events[0];
    if (!first) throw new Error("Missing fixture event");
    const large = ReplayFixtureV1Schema().parse({ ...original, threads: original.threads.slice(0, 1), delegatedTasks: [], durationMs: 100,
      events: [...original.events.slice(0, 4), ...Array.from({ length: 600 }, (_, index) => ({
        atMs: 50, order: index + 4, envelope: { ...first.envelope, eventId: `append-${index}`, acceptedSequence: index + 5,
          routing: { ...first.envelope.routing, turnId: "turn-parent", itemId: "item-parent" },
          payload: { type: "item.content-appended", offset: index + 6, text: "x", updatedAt: NOW },
        },
      }))],
    });
    const frames: CanonicalAgentProgressFrame[] = [];
    const clock = new Clock();
    const engine = new ReplayEngine([large], new ReplayScratchWriter(db, () => {}, undefined,
      (frame: CanonicalAgentProgressFrame) => frames.push(frame)), clock);
    engines.push(engine);
    await engine.initialize();
    await engine.command(large.id, { type: "play" });
    clock.advance(100);
    await engine.idle();
    expect(frames.filter((frame) => frame.phase === "accepted").map((frame) => frame.events.length)).toEqual([256, 256, 92]);
    expect(await engine.command(large.id, { type: "seek", offsetMs: 100 })).toMatchObject({ cursor: 604, error: null });
    const rows = db.query<{ event_id: string; execution_id: string; accepted_sequence: number }, []>(
      "SELECT event_id, execution_id, accepted_sequence FROM canonical_agent_events ORDER BY accepted_sequence").all();
    expect(rows.map((row) => row.accepted_sequence)).toEqual(Array.from({ length: 604 }, (_, index) => index + 1));
    const canonical = new CanonicalAgentStore(db, () => {});
    expect(contents(canonical, engine.threadId(large.id, "parent"))).toEqual([`parent${"x".repeat(600)}`]);
    await engine.command(large.id, { type: "seek", offsetMs: 100 });
    const fresh = db.query<{ event_id: string; execution_id: string }, []>("SELECT event_id, execution_id FROM canonical_agent_events").all();
    expect(fresh.some((row) => rows.some((old) => old.event_id === row.event_id || old.execution_id === row.execution_id))).toBe(false);
  });

  it("loads the committed recording and rebuilds its complete family without provider sessions", async () => {
    const db = openAgentStorageTestDatabase();
    const recordings = await loadReplayFixtures(NodeURL.fileURLToPath(new URL("../../../../../../fixtures/replays", import.meta.url)));
    const recording = recordings.find((candidate) => candidate.id === "codex-luna-repo-scan");
    if (!recording) throw new Error("Missing committed recording");
    expect([recording.threads.length, recording.events.length]).toEqual([4, 1327]);
    const scratch = new ReplayScratchWriter(db, () => {});
    const engine = new ReplayEngine(recordings, scratch, new Clock());
    engines.push(engine);
    await engine.initialize();
    expect(await engine.command(recording.id, { type: "seek", offsetMs: recording.durationMs }))
      .toMatchObject({ cursor: 1327, playing: false, error: null });
    expect(db.query("SELECT count(*) FROM canonical_agent_events").values()).toEqual([[1327]]);
  });

  it.each(["scan-haiku", "hey-claude"])("rebuilds the committed %s recording to its end", async (id) => {
    const db = openAgentStorageTestDatabase();
    const recordings = await loadReplayFixtures(NodeURL.fileURLToPath(new URL("../../../../../../fixtures/replays", import.meta.url)));
    const recording = recordings.find((candidate) => candidate.id === id);
    if (!recording) throw new Error("Missing committed recording");
    const engine = new ReplayEngine(recordings, new ReplayScratchWriter(db, () => {}), new Clock());
    engines.push(engine);
    await engine.initialize();
    expect(await engine.command(recording.id, { type: "seek", offsetMs: recording.durationMs }))
      .toMatchObject({ cursor: recording.events.length, playing: false, error: null });
    expect(db.query("SELECT count(*) FROM canonical_agent_events").values()).toEqual([[recording.events.length]]);
  });

  it("rebuilds the complete family across child creation with stable visible ids and the real roster", async () => {
    const { engine, clock, roster, canonical, publications, statuses } = await harness();
    const initial = await engine.status("synthetic");
    const [parent, left, right] = initial.threadIds;
    if (!parent || !left || !right) throw new Error("Missing fixture family");
    await engine.command("synthetic", { type: "play" });
    clock.advance(250);
    await engine.idle();
    expect(roster.loadRoster({ owningParentThreadId: parent }).entries.map((row) => row.childThreadId).sort()).toEqual([left, right].sort());
    expect(canonical.loadTurn(engine.turnId("synthetic", "turn-left"))?.status).toBe("Running");
    expect(contents(canonical, left)).toEqual(["left"]);
    const previousGeneration = (await engine.status("synthetic")).generation;
    const before = publications.length;
    await engine.command("synthetic", { type: "seek", offsetMs: 50 });
    expect(roster.loadRoster({ owningParentThreadId: parent }).entries).toEqual([]);
    expect(contents(canonical, left)).toEqual([]);
    expect(publications).toHaveLength(before);
    expect(statuses.filter((status) => status.generation > previousGeneration)).toHaveLength(1);
    const back = await engine.status("synthetic");
    expect(back.threadIds).toEqual(initial.threadIds);
    await engine.command("synthetic", { type: "seek", offsetMs: 250 });
    expect(roster.loadRoster({ owningParentThreadId: parent }).entries.map((row) => row.status)).toEqual(["running", "running"]);
    expect(contents(canonical, parent)).toEqual(["parent"]);
    expect(contents(canonical, right)).toEqual(["right"]);
    clock.advance(150);
    await engine.idle();
    expect(await engine.status("synthetic")).toMatchObject({ cursor: 14, offsetMs: 400, playing: false });
    await engine.command("synthetic", { type: "seek", offsetMs: 500 });
    expect(canonical.loadTurn(engine.turnId("synthetic", "turn-right"))?.status).toBe("Interrupted");
    expect((await engine.status("synthetic")).playing).toBe(false);
  });

  it("steps one ordinal across ties, changes paused speed, and serializes two clients", async () => {
    const { engine, clock } = await harness();
    const clientA = engine;
    const clientB = engine;
    const [first, second] = await Promise.all([
      routeReplayMessage({ id: "client-a", method: "replay.command", params: { fixtureId: "synthetic", command: { type: "step", direction: 1 } } }, clientA),
      routeReplayMessage({ id: "client-b", method: "replay.command", params: { fixtureId: "synthetic", command: { type: "step", direction: 1 } } }, clientB),
    ]);
    expect(first.result).toMatchObject({ cursor: 1, offsetMs: 0 });
    expect(second.result).toMatchObject({ cursor: 2, offsetMs: 0 });
    await engine.command("synthetic", { type: "setSpeed", speed: 8 });
    clock.advance(1000);
    expect(await engine.status("synthetic")).toMatchObject({ cursor: 2, offsetMs: 0, playing: false, speed: 8 });
    expect(await engine.command("synthetic", { type: "step", direction: -1 })).toMatchObject({ cursor: 1, offsetMs: 0 });
    await expect(engine.command("synthetic", { type: "setSpeed", speed: 9 })).rejects.toThrow();
  });

  it("resumes the remaining tied final events on play instead of restarting", async () => {
    const { engine, clock } = await harness(undefined, 400);
    await engine.command("synthetic", { type: "seek", offsetMs: 399 });
    const stepped = await engine.command("synthetic", { type: "step", direction: 1 });
    expect(stepped).toMatchObject({ cursor: 13, offsetMs: 400, durationMs: 400 });
    expect(await engine.command("synthetic", { type: "play" })).toMatchObject({ generation: stepped.generation, cursor: 13, playing: true });
    clock.advance(1);
    await engine.idle();
    expect(await engine.status("synthetic")).toMatchObject({ generation: stepped.generation, cursor: 14, playing: false });
  });

  it("loops at an exclusive tied cursor and ignores a timer captured before restart", async () => {
    const { engine, clock, publications } = await harness();
    await engine.command("synthetic", { type: "seek", offsetMs: 50 });
    await engine.command("synthetic", { type: "setLoop", a: { cursor: 4, offsetMs: 0 }, b: { cursor: 9, offsetMs: 200 } });
    await engine.command("synthetic", { type: "play" });
    clock.advance(200);
    await engine.idle();
    expect(await engine.status("synthetic")).toMatchObject({ cursor: 4, offsetMs: 0, playing: true });
    expect(publications.flatMap((batch) => batch.events).filter((event) => event.payload.type === "child-thread.recorded"
      && event.payload.childThread.id === engine.threadId("synthetic", "right"))).toEqual([]);
    expect(publications.flatMap((batch) => batch.events).filter((event) => event.payload.type === "item.recorded")
      .map((event) => event.routing.threadId)).toEqual([engine.threadId("synthetic", "left")]);
    const stale = [...clock.callbacks];
    await engine.command("synthetic", { type: "restart" });
    const generation = (await engine.status("synthetic")).generation;
    for (const callback of stale) callback();
    await engine.idle();
    expect(await engine.status("synthetic")).toMatchObject({ generation, cursor: 0, offsetMs: 0, playing: false });
    await engine.command("synthetic", { type: "clearLoop" });
    expect((await engine.status("synthetic")).loop).toBeNull();
  });

  it("publishes events before a tied loop boundary on every pass", async () => {
    const { engine, clock, publications } = await harness();
    await engine.command("synthetic", { type: "setLoop", a: { cursor: 0, offsetMs: 0 }, b: { cursor: 4, offsetMs: 0 } });
    await engine.command("synthetic", { type: "play" });
    for (let pass = 0; pass < 2; pass++) {
      clock.advance(1);
      await engine.idle();
      expect(await engine.status("synthetic")).toMatchObject({ cursor: 0, playing: true, offsetMs: 0 });
    }
    expect(publications.flatMap((batch) => batch.events).map((event) => event.payload.type)).toEqual([
      "thread.recorded", "turn.created", "turn.started", "thread.recorded", "turn.created", "turn.started",
    ]);
  });

  it.each(["workspace.delete", "workspace.forceDelete"])("rejects %s before replay project teardown", async (method) => {
    const { engine, db, request, clock, canonical } = await harness();
    const workspaceId = db.query<{ id: string }, []>("SELECT workspace_id AS id FROM dev_replay_projects").get()?.id;
    db.query("UPDATE workspaces SET name = 'Renamed', path = 'synthetic' WHERE id = ?").run(workspaceId ?? "");
    const response = await request({ id: "delete", method, params: { id: workspaceId } });
    expect(response).toMatchObject({ error: { code: "INTERNAL_ERROR", message: expect.stringMatching(/read-only/) } });
    expect(db.query<{ count: number }, []>("SELECT count(*) AS count FROM workspaces WHERE id = ?").get(workspaceId ?? "")?.count).toBe(1);
    await engine.command("synthetic", { type: "play" });
    clock.advance(250);
    await engine.idle();
    expect(contents(canonical, engine.threadId("synthetic", "left"))).toEqual(["left"]);
    expect(await engine.command("synthetic", { type: "seek", offsetMs: 400 })).toMatchObject({ error: null, cursor: 14 });
  });

  it.each(["narrative.list", "toolCallRecord.list", "toolCallRecord.listByParent"])("captures the generation before %s dispatch across a seek", async (method) => {
    const { engine, db, request } = await harness();
    await engine.command("synthetic", { type: "seek", offsetMs: 250 });
    const threadId = engine.threadId("synthetic", "parent");
    function seedNarrative() {
      db.query("INSERT INTO messages (id, thread_id, role, content, sequence) VALUES ('synthetic-message', ?, 'assistant', 'Synthetic', 1)").run(threadId);
      db.query("INSERT INTO tool_call_records (id, message_id, tool_name) VALUES ('synthetic-tool', 'synthetic-message', 'Read')").run();
    }
    seedNarrative();
    const generation = (await engine.status("synthetic")).generation;
    const params = method === "toolCallRecord.listByParent" ? { parentToolCallId: "synthetic-tool" } : { messageId: "synthetic-message" };
    const pending = request({ id: "before", method, params });
    await engine.command("synthetic", { type: "seek", offsetMs: 0 });
    expect(await pending).toMatchObject({ replay: { fixtureId: "synthetic", generation } });
    await engine.command("synthetic", { type: "seek", offsetMs: 250 });
    seedNarrative();
    const next = await request({ id: "after", method, params });
    expect(next.error).toBeUndefined();
    expect(next.replay).toEqual({ fixtureId: "synthetic", generation: generation + 2 });
  });

  it("rolls back every projection and leaves the previous generation readable after a mid-rebuild failure", async () => {
    const { engine, db, canonical } = await harness();
    await engine.command("synthetic", { type: "seek", offsetMs: 250 });
    const previous = await engine.status("synthetic");
    const parent = engine.threadId("synthetic", "parent");
    const before = canonical.recoverThread(parent, { conversationRevision: Number.MAX_SAFE_INTEGER, rosterRevision: 0 });
    db.exec("CREATE TRIGGER fail_replay BEFORE INSERT ON canonical_agent_events WHEN (SELECT count(*) FROM canonical_agent_events) = 5 BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
    const failed = await engine.command("synthetic", { type: "seek", offsetMs: 400 });
    expect(failed).toMatchObject({ generation: previous.generation, cursor: previous.cursor, playing: false, error: "Replay write failed" });
    expect(canonical.recoverThread(parent, { conversationRevision: Number.MAX_SAFE_INTEGER, rosterRevision: 0 })).toEqual(before);
    expect(contents(canonical, engine.threadId("synthetic", "right"))).toEqual(["right"]);
  });

  it("rejects guessed replay RPCs in production without opening a database or discovering fixtures", async () => {
    const runtime = await createReplayRuntime({ nodeEnv: "production", databasePath: "missing.sqlite", fixturesDirectory: "missing" });
    expect(runtime).toBeUndefined();
    expect(await routeReplayMessage({ id: "guess", method: "replay.list", params: {} }, runtime?.engine))
      .toEqual({ id: "guess", error: { code: "METHOD_NOT_FOUND", message: "Unknown method" } });
  });

  it("protects replay-owned threads while allowing normal threads with the same title", async () => {
    const { engine, db } = await harness();
    const id = engine.threadId("synthetic", "parent");
    expect(() => engine.assertMutable(id)).toThrow(/read-only/);
    db.query("INSERT INTO threads (id, workspace_id, title, branch, provider) SELECT 'ordinary', workspace_id, 'Synthetic replay', 'main', 'codex' FROM dev_replay_projects").run();
    expect(() => engine.assertMutable("ordinary")).not.toThrow();
  });
});
