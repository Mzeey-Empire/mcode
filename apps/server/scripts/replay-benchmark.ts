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
import { ProviderRegistry } from "../src/features/providers/composition/provider-registry.js";
import { notifyCommittedCanonicalEvents } from "../src/features/agents/canonical/committed-canonical-events.js";
import { loadReplayFixtures } from "../src/features/replay/fixture-loader.js";
import { ReplayEngine, type ReplayClock } from "../src/features/replay/replay-engine.js";
import { ReplayScratchWriter } from "../src/features/replay/scratch-writer.js";

// This opt-in script keeps the real recording and machine timing out of the normal test gate.
const root = NodePath.resolve(import.meta.dir, "../../..");
process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = NodePath.join(root, "apps/server/drizzle");
const directory = NodePath.join(root, ".dev/replay-benchmark");
NodeFS.mkdirSync(directory, { recursive: true });
process.env.TMP = directory;
process.env.TEMP = directory;
const profile = process.argv.includes("--profile");
const phases = new Map<string, { calls: number; ms: number }>();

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
  now() { return this.time; }
  wallNow() { return Date.UTC(2030, 0, 1) + this.time; }
  schedule(callback: () => void, delayMs: number) {
    const pending = { at: this.time + delayMs, callback };
    this.pending = pending;
    return () => { if (this.pending === pending) this.pending = undefined; };
  }
}

const fixture = (await loadReplayFixtures(NodePath.join(root, "fixtures/replays")))
  .find((candidate) => candidate.events.length === 1327);
if (!fixture) throw new Error("Benchmark recording is missing");
async function runTrial(trial: number) {
    const db = openAgentStorageTestDatabase();
    const writer = agentStorageTestWriter(db);
    const boundary = new CanonicalAgentBoundary(db, writer, new CanonicalAgentWriterClient(writer), () => {});
    const narrative = new NarrativeStore(new MessageRepo(db, writer), new ToolCallRecordRepo(db, writer),
      new ThoughtSegmentRepo(db, writer), new HookExecutionRepo(db, writer), db);
    const roster = new SubagentRosterService(boundary, new ProviderRegistry([]), narrative, db);
    const stopObserving = roster.observeCommittedEvents();
    let notificationMs = 0;
    let publications = 0;
    const clock = new Clock();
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
      if (count !== cursor) throw new Error("Benchmark canonical prefix mismatch");
      const states = db.query<{ state: string }, []>("SELECT json_extract(plan_json, '$.replay.state') AS state FROM delegated_tasks ORDER BY created_at").all();
      const expected = fixture.delegatedTasks.filter((task) => task.createdAtMs <= offsetMs)
        .sort((a, b) => a.createdAtMs - b.createdAtMs)
        .map((task) => task.stateChanges.filter((change) => change.atMs <= offsetMs).at(-1)?.state ?? "pending");
      if (JSON.stringify(states.map((row) => row.state)) !== JSON.stringify(expected)) throw new Error("Benchmark task states mismatch");
    }
    try {
      await engine.initialize();
      const rebuildStart = NodePerfHooks.performance.now();
      const rebuildCpu = process.cpuUsage();
      const sought = await engine.command(fixture.id, { type: "seek", offsetMs: fixture.durationMs * 0.68 });
      const rebuildMs = NodePerfHooks.performance.now() - rebuildStart;
      const cpu = process.cpuUsage(rebuildCpu);
      const rebuildCpuMs = (cpu.user + cpu.system) / 1000;
      if (sought.error) throw new Error("Benchmark seek failed");
      verify(sought.cursor, sought.offsetMs);
      const start = await engine.command(fixture.id, { type: "seek", offsetMs: 473000 });
      if (start.error) throw new Error("Benchmark window setup failed");
      await engine.command(fixture.id, { type: "play" });
      let batchMaxMs = 0;
      let batchMaxCpuMs = 0;
      let rosterMaxMs = 0;
      let batches = 0;
      let rosterRefreshes = 0;
      const publicationStart = publications;
      const notificationStart = notificationMs;
      while (clock.pending && (await engine.status(fixture.id)).offsetMs < 516000) {
        const pending = clock.pending;
        clock.pending = undefined;
        clock.time = pending.at;
        const started = NodePerfHooks.performance.now();
        const batchCpu = process.cpuUsage();
        const previousPublications = publications;
        const previousNotifications = notificationMs;
        pending.callback();
        await engine.idle();
        batchMaxMs = Math.max(batchMaxMs, NodePerfHooks.performance.now() - started);
        const usedCpu = process.cpuUsage(batchCpu);
        batchMaxCpuMs = Math.max(batchMaxCpuMs, (usedCpu.user + usedCpu.system) / 1000);
        const status = await engine.status(fixture.id);
        if (status.error) throw new Error("Benchmark advance failed");
        verify(status.cursor, status.offsetMs);
        if (publications !== previousPublications || notificationMs !== previousNotifications) {
          const rosterStart = NodePerfHooks.performance.now();
          for (const threadId of status.threadIds) roster.loadRoster({ owningParentThreadId: threadId });
          rosterMaxMs = Math.max(rosterMaxMs, NodePerfHooks.performance.now() - rosterStart);
          rosterRefreshes++;
        }
        batches++;
      }
      const end = await engine.status(fixture.id);
      const result = { trial: trial + 1, rebuildMs, rebuildCpuMs, rebuildCursor: sought.cursor,
        batchMaxMs, batchMaxCpuMs, rosterMaxMs, notificationMs: notificationMs - notificationStart,
        batches, rosterRefreshes, publications: publications - publicationStart, events: end.cursor - start.cursor };
      results.push(result);
      process.stdout.write(`${JSON.stringify(result)}\n`);
      if (rebuildMs >= 500 || batchMaxMs >= 50) process.exitCode = 1;
    } finally {
      engine.dispose();
      stopObserving();
      await closeAgentStorageTestDatabases();
    }
}

const results: object[] = [];
try {
  for (let trial = 0; trial < (profile || process.argv.includes("--single") ? 1 : 5); trial++) await runTrial(trial);
  if (profile) process.stdout.write(`${JSON.stringify({ phases: Object.fromEntries(phases) })}\n`);
  NodeFS.writeFileSync(NodePath.join(directory, profile ? "profile.json" : "latest.json"), JSON.stringify(results, null, 2));
} catch {
  process.stderr.write("Replay benchmark failed before completing its checks\n");
  process.exitCode = 1;
}
process.exit(process.exitCode ?? 0);
