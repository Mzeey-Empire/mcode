import { Database } from "bun:sqlite";
import * as NodePath from "node:path";
import { resolveDatabasePath } from "../../runtime/persistence/sqlite/database.js";
import { applySQLiteConnectionPolicy } from "../../runtime/persistence/sqlite/sqlite-connection-policy.js";
import { broadcast, registerReplayChannels } from "../../application/transport/push.js";
import { ReplayChannels } from "@mcode/contracts/ws/channels";
import type { ReplayGeneration } from "@mcode/contracts/models/replay";
import { ThreadAttentionSchema } from "@mcode/contracts/models/thread-attention";
import { CanonicalAgentStore } from "../agents/canonical/canonical-agent-store.js";
import { notifyCommittedCanonicalEvents } from "../agents/canonical/committed-canonical-events.js";
import { ReplayEngine } from "./replay-engine.js";
import { ReplayScratchWriter } from "./scratch-writer.js";
import { loadReplayFixtures } from "./fixture-loader.js";
import { routeReplayMessage } from "./replay-rpc.js";

function publishReplayAttention(db: Database, canonical: CanonicalAgentStore, threadId: string): void {
  const row = db.query<{ outcome: string | null; endedAt: string | null; sequence: number | null;
    seenSequence: number | null; seenAt: string | null; changedFileCount: number | null }, [string]>(`
    SELECT last_turn_outcome AS outcome, last_turn_ended_at AS endedAt, last_turn_sequence AS sequence,
      seen_through_sequence AS seenSequence, seen_at AS seenAt,
      (SELECT json_extract(s.file_effects, '$.fileCount') FROM turn_snapshots s JOIN messages m ON m.id = s.message_id
        WHERE s.thread_id = threads.id AND m.sequence = threads.last_turn_sequence LIMIT 1) AS changedFileCount
    FROM threads WHERE id = ? AND deleted_at IS NULL`).get(threadId);
  if (!row) return;
  // Replay has no provider workload; only recorded children can hold its parent open.
  broadcast("thread.attention", ThreadAttentionSchema().parse({ threadId, waiting: null,
    descendants: canonical.loadLiveSubagentChildren(threadId).length > 0 ? "running" : "none",
    lastTurn: row.outcome === null || row.sequence === null ? null : {
      outcome: row.outcome, endedAt: row.endedAt, sequence: row.sequence, changedFileCount: row.changedFileCount,
    }, seen: { sequence: row.seenSequence, at: row.seenAt }, restartFailure: null }));
}

/** Creates no connection, project or fixture reads outside development. */
export async function createReplayRuntime(options: {
  nodeEnv?: string;
  databasePath?: string;
  fixturesDirectory?: string;
  rosterChanged?: (threadId: string, generation: ReplayGeneration) => void;
} = {}) {
  if ((options.nodeEnv ?? process.env.NODE_ENV) !== "development") return undefined;
  const root = process.env.MCODE_WORKTREE_IDENTITY ?? process.cwd();
  const fixtures = await loadReplayFixtures(options.fixturesDirectory ?? NodePath.resolve(root, "fixtures/replays"));
  const db = new Database(options.databasePath ?? resolveDatabasePath(), { strict: true });
  const unregisterChannels = registerReplayChannels(ReplayChannels());
  try {
    applySQLiteConnectionPolicy(db, true);
    const canonical = new CanonicalAgentStore(db, () => {});
    const scratch = new ReplayScratchWriter(db, (generation, events) => {
      const first = events[0];
      if (!first) return;
      const fixture = fixtures.find((candidate) => candidate.threads.some((thread) => engine.threadId(candidate.id, thread.id) === first.routing.threadId));
      if (!fixture) throw new Error("Missing replay publication owner");
      notifyCommittedCanonicalEvents(events, { replay: { fixtureId: fixture.id, generation } });
      for (const thread of fixture.threads) publishReplayAttention(db, canonical, engine.threadId(fixture.id, thread.id));
    }, (fixtureId, generation, threadIds) => {
      for (const threadId of threadIds) {
        options.rosterChanged?.(threadId, { fixtureId, generation });
        publishReplayAttention(db, canonical, threadId);
      }
    }, (frame) => broadcast("agent.canonical", frame));
    const engine = new ReplayEngine(fixtures, scratch, undefined, (status) => broadcast("replay.status", status));
    await engine.initialize();
    return { engine, route: routeReplayMessage, dispose: () => { engine.dispose(); unregisterChannels(); db.close(true); } };
  } catch (error) {
    unregisterChannels();
    db.close(true);
    throw error;
  }
}

/** Optional dev-only router boundary; production imports this type only. */
export type ReplayRuntime = NonNullable<Awaited<ReturnType<typeof createReplayRuntime>>>;
