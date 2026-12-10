import { Database } from "bun:sqlite";
import * as NodePath from "node:path";
import { resolveDatabasePath } from "../../runtime/persistence/sqlite/database.js";
import { applySQLiteConnectionPolicy } from "../../runtime/persistence/sqlite/sqlite-connection-policy.js";
import { broadcast, registerReplayChannels } from "../../application/transport/push.js";
import { ReplayChannels } from "@mcode/contracts/ws/channels";
import type { ReplayGeneration } from "@mcode/contracts/models/replay";
import { notifyCommittedCanonicalEvents } from "../agents/canonical/committed-canonical-events.js";
import { ReplayEngine } from "./replay-engine.js";
import { ReplayScratchWriter } from "./scratch-writer.js";
import { loadReplayFixtures } from "./fixture-loader.js";
import { routeReplayMessage } from "./replay-rpc.js";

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
    const scratch = new ReplayScratchWriter(db, (generation, events) => {
      const first = events[0];
      const last = events.at(-1);
      if (!first || !last) return;
      const fixture = fixtures.find((candidate) => candidate.threads.some((thread) => engine.threadId(candidate.id, thread.id) === first.routing.threadId));
      if (!fixture) throw new Error("Missing replay publication owner");
      broadcast("agent.canonical", { phase: "saved", threadId: first.routing.threadId,
        epoch: `replay:${fixture.id}:${generation}`, through: 0,
        revision: { conversationRevision: last.durableRevision, rosterRevision: last.rosterRevision ?? 0 },
        events: [...events], replay: { fixtureId: fixture.id, generation } });
      notifyCommittedCanonicalEvents(events, { replay: { fixtureId: fixture.id, generation } });
    }, (fixtureId, generation, threadIds) => {
      for (const threadId of threadIds) options.rosterChanged?.(threadId, { fixtureId, generation });
    });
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
