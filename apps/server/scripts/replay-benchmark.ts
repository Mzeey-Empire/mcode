import "reflect-metadata";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import { openAgentStorageTestDatabase, agentStorageTestWriter, closeAgentStorageTestDatabases } from "../src/features/agents/__tests__/agent-storage-fixture.js";
import { CanonicalAgentBoundary } from "../src/features/agents/canonical/canonical-agent-boundary.js";
import { CanonicalAgentWriterClient } from "../src/features/agents/canonical/canonical-agent-writer-client.js";
import { CanonicalAgentStore } from "../src/features/agents/canonical/canonical-agent-store.js";
import { NarrativeStore } from "../src/features/agents/conversation/narrative/narrative-store.js";
import { MessageRepo } from "../src/features/agents/conversation/persistence/message-repo.js";
import { ToolCallRecordRepo } from "../src/features/agents/tools/persistence/tool-call-record-repo.js";
import { ThoughtSegmentRepo } from "../src/features/agents/conversation/narrative/persistence/thought-segment-repo.js";
import { HookExecutionRepo } from "../src/features/agents/events/persistence/hook-execution-repo.js";
import { SubagentRosterService } from "../src/features/agents/collaboration/subagent-roster-service.js";
import { DelegatedTaskService } from "../src/features/thread-control/delegation/delegated-task-service.js";
import { DelegatedTaskRepo } from "../src/features/thread-control/delegation/delegated-task-repo.js";
import { ThreadRepo } from "../src/features/thread-control/persistence/thread-repo.js";
import { WorkspaceRepo } from "../src/features/projects/persistence/workspace-repo.js";
import { ThreadControlApprovalRepo } from "../src/features/thread-control/authority/persistence/thread-control-approval-repo.js";
import { TurnResumeScheduleStore } from "../src/features/agents/recovery/turn-resume-schedule-store.js";
import { ProviderRegistry } from "../src/features/providers/composition/provider-registry.js";
import { notifyCommittedCanonicalEvents } from "../src/features/agents/canonical/committed-canonical-events.js";
import { loadReplayFixtures } from "../src/features/replay/fixture-loader.js";
import { ReplayEngine, type ReplayClock } from "../src/features/replay/replay-engine.js";
import { ReplayScratchWriter } from "../src/features/replay/scratch-writer.js";
import type { ReplayStatus } from "@mcode/contracts/models/replay";

// This opt-in script keeps the real recording and machine timing out of the normal test gate.
const root = NodePath.resolve(import.meta.dir, "../../..");
process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = NodePath.join(root, "apps/server/drizzle");
const directory = NodePath.join(root, ".dev/replay-benchmark");
NodeFS.mkdirSync(directory, { recursive: true });
process.env.TMP = directory;
process.env.TEMP = directory;
const profile = process.argv.includes("--profile");
const phases = new Map<string, { calls: number; ms: number }>();

class BenchmarkFailure extends Error {}

function trace(prototype: object, name: string) {
  const original = Reflect.get(prototype, name);
  if (typeof original !== "function") throw new Error("Unknown benchmark phase");
  Reflect.set(prototype, name, function (this: unknown, ...args: unknown[]) {
    const start = NodePerfHooks.performance.now();
    try { return Reflect.apply(original, this, args); }
    finally {
      const total = phases.get(name) ?? { calls: 0, ms: 0 };
      total.calls++;
      total.ms += NodePerfHooks.performance.now() - start;
      phases.set(name, total);
    }
  });
}

if (profile) {
  for (const name of ["apply", "writeTasks"]) trace(ReplayScratchWriter.prototype, name);
  for (const name of ["appendAcceptedInsideTransaction", "loadCommitState", "persistState", "materializeRecordedItems", "loadState"])
    trace(CanonicalAgentStore.prototype, name);
}

class Clock implements ReplayClock {
  time = 0;
  pending: { at: number; callback: () => void } | undefined;
  notificationMs = 0;
  private readonly notifications = new Set<{ at: number; callback: () => void }>();
  now() { return this.time; }
  wallNow() { return Date.UTC(2030, 0, 1) + this.time; }
  schedule(callback: () => void, delayMs: number) {
    const pending = { at: this.time + delayMs, callback };
    this.pending = pending;
    return () => { if (this.pending === pending) this.pending = undefined; };
  }
  scheduleNotification = (callback: () => void, delayMs: number) => {
    const pending = { at: this.time + delayMs, callback };
    this.notifications.add(pending);
    return () => { this.notifications.delete(pending); };
  };
  drainNotifications(until: number) {
    for (;;) {
      const next = [...this.notifications].sort((a, b) => a.at - b.at)[0];
      if (!next || next.at > until) break;
      this.notifications.delete(next);
      this.time = next.at;
      const started = NodePerfHooks.performance.now();
      next.callback();
      this.notificationMs += NodePerfHooks.performance.now() - started;
    }
    this.time = until;
  }
}

const fixture = (await loadReplayFixtures(NodePath.join(root, "fixtures/replays")))
  .find((candidate) => candidate.events.length === 1327);
if (!fixture) throw new Error("Benchmark recording is missing");
function assertReplaySucceeded(status: ReplayStatus): void {
  if (status.error) throw new Error("Benchmark replay write failed");
}

function rejectLiveWork(): never {
  throw new Error("Benchmark attempted live provider work");
}

async function runTrial(trial: number) {
  const db = openAgentStorageTestDatabase();
  const writer = agentStorageTestWriter(db);
  const boundary = new CanonicalAgentBoundary(db, writer, new CanonicalAgentWriterClient(writer), () => {});
  const narrative = new NarrativeStore(new MessageRepo(db, writer), new ToolCallRecordRepo(db, writer),
    new ThoughtSegmentRepo(db, writer), new HookExecutionRepo(db, writer), db);
  const clock = new Clock();
  const roster = new SubagentRosterService(boundary, new ProviderRegistry([]), narrative, db, undefined, clock.scheduleNotification);
  const delegatedTasks = new DelegatedTaskService({
    tasks: new DelegatedTaskRepo(db, writer), threads: new ThreadRepo(db, writer),
    workspaces: new WorkspaceRepo(db, writer), approvals: new ThreadControlApprovalRepo(db, writer),
    canonical: boundary, resumes: new TurnResumeScheduleStore(db, writer),
    startups: { get: rejectLiveWork }, targets: { resolve: rejectLiveWork }, git: { resolveHeadCommit: rejectLiveWork },
    control: { threadStop: rejectLiveWork, publishThreadApproval: rejectLiveWork, cancelDelegationApproval: rejectLiveWork },
    approvalService: { listPendingApprovals: rejectLiveWork }, commands: { createAndSend: rejectLiveWork },
    plannedRestart: { onReleased: () => () => {}, hasPendingResume: rejectLiveWork,
      pendingResumeTurnIds: () => new Set(), cancel: rejectLiveWork },
    cancellation: { threadStartupService: { cancel: rejectLiveWork, markCancelled: rejectLiveWork },
      threadStartupFetchDecisions: { cancel: rejectLiveWork }, workspaceEnvironmentService: { stopAutomaticSetup: rejectLiveWork },
      agentService: { stopSession: rejectLiveWork } },
  });
  const stopDelegatedTasks = roster.bindDelegatedTasks(delegatedTasks);
  const stopObserving = roster.observeCommittedEvents();
  let deliveredNotifications = 0;
  let replayOffsetMs = 0;
  let rosterMaxMs = 0;
  const stopListening = roster.onChanged((threadId) => {
    const started = NodePerfHooks.performance.now();
    const entries = roster.loadRoster({ owningParentThreadId: threadId }).entries;
    rosterMaxMs = Math.max(rosterMaxMs, NodePerfHooks.performance.now() - started);
    verifyRoster(threadId, entries);
    deliveredNotifications++;
  });
  let notificationMs = 0;
  let publications = 0;
  const scratch = new ReplayScratchWriter(db, (generation, events) => {
    const started = NodePerfHooks.performance.now();
    JSON.stringify(events);
    notifyCommittedCanonicalEvents(events, { replay: { fixtureId: fixture.id, generation } });
    notificationMs += NodePerfHooks.performance.now() - started;
    publications++;
  }, (fixtureId, generation, ids) => {
    const started = NodePerfHooks.performance.now();
    for (const id of ids) roster.replayChanged(id, { fixtureId, generation });
    notificationMs += NodePerfHooks.performance.now() - started;
  });
  const engine = new ReplayEngine([fixture], scratch, clock);
  function verify(cursor: number, offsetMs: number) {
    const count = db.query<{ count: number }, []>("SELECT count(*) AS count FROM canonical_agent_events").get()?.count;
    if (count !== cursor) throw new BenchmarkFailure("Benchmark canonical prefix mismatch");
    const states = db.query<{ state: string }, []>("SELECT json_extract(plan_json, '$.replay.state') AS state FROM delegated_tasks ORDER BY created_at").all();
    const expected = fixture.delegatedTasks.filter((task) => task.createdAtMs <= offsetMs)
      .sort((a, b) => a.createdAtMs - b.createdAtMs)
      .map((task) => task.stateChanges.filter((change) => change.atMs <= offsetMs).at(-1)?.state ?? "pending");
    if (JSON.stringify(states.map((row) => row.state)) !== JSON.stringify(expected)) throw new BenchmarkFailure("Benchmark task states mismatch");
  }
  function verifyRoster(threadId: string, entries: ReturnType<SubagentRosterService["loadRoster"]>["entries"]) {
    const statusByState = { pending: "setting-up", running: "running", completed: "finished",
      errored: "failed", cancelled: "stopped", interrupted: "stopped" };
    const expected = fixture.delegatedTasks.filter((task) => task.createdAtMs <= replayOffsetMs
      && engine.threadId(fixture.id, task.coordinatorThreadId) === threadId)
      .map((task) => ({ childThreadId: task.childThreadId ? engine.threadId(fixture.id, task.childThreadId) : null,
        status: statusByState[task.stateChanges.filter((change) => change.atMs <= replayOffsetMs).at(-1)?.state ?? "pending"], canStop: false }))
      .sort((a, b) => (a.childThreadId ?? "").localeCompare(b.childThreadId ?? ""));
    const actual = entries.filter((entry) => entry.id.startsWith("task:"))
      .map(({ childThreadId, status, canStop }) => ({ childThreadId, status, canStop }))
      .sort((a, b) => (a.childThreadId ?? "").localeCompare(b.childThreadId ?? ""));
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new BenchmarkFailure("Benchmark delegated roster entries mismatch");
  }
  try {
    await engine.initialize();
    const rebuildStart = NodePerfHooks.performance.now();
    const rebuildCpu = process.cpuUsage();
    const sought = await engine.command(fixture.id, { type: "seek", offsetMs: fixture.durationMs * 0.68 });
    assertReplaySucceeded(sought);
    replayOffsetMs = sought.offsetMs;
    clock.drainNotifications(clock.time + 250);
    const rebuildMs = NodePerfHooks.performance.now() - rebuildStart;
    const cpu = process.cpuUsage(rebuildCpu);
    const rebuildCpuMs = (cpu.user + cpu.system) / 1000;
    verify(sought.cursor, sought.offsetMs);
    if (deliveredNotifications !== fixture.threads.length) throw new BenchmarkFailure("Benchmark rebuild notifications were not delivered");
    const rebuildNotificationMs = clock.notificationMs;
    const rebuildRosterMaxMs = rosterMaxMs;
    const start = await engine.command(fixture.id, { type: "seek", offsetMs: 473000 });
    assertReplaySucceeded(start);
    replayOffsetMs = start.offsetMs;
    clock.drainNotifications(clock.time + 250);
    await engine.command(fixture.id, { type: "play" });
    let batchMaxMs = 0;
    let batchMaxCpuMs = 0;
    rosterMaxMs = 0;
    let batches = 0;
    let batchRosterRefreshes = 0;
    const rosterRefreshStart = deliveredNotifications;
    const publicationStart = publications;
    const notificationStart = notificationMs;
    const deferredStart = clock.notificationMs;
    while (clock.pending && (await engine.status(fixture.id)).offsetMs < 516000) {
      const pending = clock.pending;
      clock.pending = undefined;
      const started = NodePerfHooks.performance.now();
      const batchCpu = process.cpuUsage();
      const previousPublications = publications;
      clock.drainNotifications(pending.at);
      pending.callback();
      await engine.idle();
      const status = await engine.status(fixture.id);
      assertReplaySucceeded(status);
      replayOffsetMs = status.offsetMs;
      if (publications !== previousPublications) {
        const rosterStarted = NodePerfHooks.performance.now();
        const rosters = status.threadIds.map((threadId) => roster.loadRoster({ owningParentThreadId: threadId }));
        rosterMaxMs = Math.max(rosterMaxMs, NodePerfHooks.performance.now() - rosterStarted);
        for (const roster of rosters) verifyRoster(roster.owningParentThreadId, roster.entries);
        batchRosterRefreshes++;
      }
      batchMaxMs = Math.max(batchMaxMs, NodePerfHooks.performance.now() - started);
      const usedCpu = process.cpuUsage(batchCpu);
      batchMaxCpuMs = Math.max(batchMaxCpuMs, (usedCpu.user + usedCpu.system) / 1000);
      verify(status.cursor, status.offsetMs);
      batches++;
    }
    const finalDrainStart = NodePerfHooks.performance.now();
    clock.drainNotifications(clock.time + 250);
    batchMaxMs = Math.max(batchMaxMs, NodePerfHooks.performance.now() - finalDrainStart);
    const end = await engine.status(fixture.id);
    const result = { trial: trial + 1, rebuildMs, rebuildCpuMs, rebuildCursor: sought.cursor,
      rebuildNotificationMs, rebuildRosterMaxMs,
      batchMaxMs, batchMaxCpuMs, rosterMaxMs,
      notificationMs: notificationMs - notificationStart + clock.notificationMs - deferredStart,
      deferredNotificationMs: clock.notificationMs - deferredStart,
      batches, batchRosterRefreshes, rosterRefreshes: deliveredNotifications - rosterRefreshStart,
      publications: publications - publicationStart, events: end.cursor - start.cursor };
    results.push(result);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (rebuildMs >= 500 || batchMaxMs >= 50) process.exitCode = 1;
  } finally {
    engine.dispose();
    stopObserving();
    stopListening();
    stopDelegatedTasks();
    await closeAgentStorageTestDatabases();
  }
}

const results: object[] = [];
try {
  for (let trial = 0; trial < (profile || process.argv.includes("--single") ? 1 : 5); trial++) await runTrial(trial);
  if (profile) process.stdout.write(`${JSON.stringify({ phases: Object.fromEntries(phases) })}\n`);
  NodeFS.writeFileSync(NodePath.join(directory, profile ? "profile.json" : "latest.json"), JSON.stringify(results, null, 2));
} catch (error) {
  process.stderr.write(`${error instanceof BenchmarkFailure ? error.message : "Replay benchmark failed before completing its checks"}\n`);
  process.exitCode = 1;
}
process.exit(process.exitCode ?? 0);
