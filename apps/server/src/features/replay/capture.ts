import { Database } from "bun:sqlite";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { z } from "zod";
import { CanonicalAgentEventEnvelopeSchema } from "@mcode/contracts/compat/agent-model";
import { ReplayFixtureV1Schema, type ReplayFixtureV1 } from "@mcode/contracts/models/replay";
import { ThreadStatusSchema } from "@mcode/contracts/models/enums";

const threadRows = z.array(z.object({ id: z.string(), parent_thread_id: z.string().nullable(), delegation_coordinator_thread_id: z.string().nullable(), status: ThreadStatusSchema }).strict());
const eventRows = z.array(z.object({ envelope_json: z.string() }).strict());

/** Captures a deduplicated family from a single read-only SQLite snapshot transaction. */
export function captureReplay(snapshotPath: string, rootThreadId: string): ReplayFixtureV1 {
  const database = new Database(snapshotPath, { readonly: true, strict: true });
  try {
    database.exec("BEGIN");
    const rows = threadRows.parse(database.query(`WITH RECURSIVE family(id) AS (
      SELECT id FROM threads WHERE id = ?
      UNION SELECT child.id FROM threads child JOIN family
        ON child.parent_thread_id = family.id OR child.delegation_coordinator_thread_id = family.id
    ) SELECT id, parent_thread_id, delegation_coordinator_thread_id, status FROM threads WHERE id IN (SELECT id FROM family) ORDER BY id`).all(rootThreadId));
    if (rows.length === 0) throw new Error("Missing replay root");
    rows.sort((left, right) => Number(right.id === rootThreadId) - Number(left.id === rootThreadId) || left.id.localeCompare(right.id));
    const ids = new Set(rows.map((row) => row.id));
    const envelopes = rows.flatMap((row) => eventRows.parse(database.query("SELECT envelope_json FROM canonical_agent_events WHERE thread_id = ?").all(row.id))
      .map((event) => CanonicalAgentEventEnvelopeSchema.parse(JSON.parse(event.envelope_json))));
    const threadOrder = new Map(rows.map((row, index) => [row.id, index]));
    // Accepted sequence resolves ties inside an execution; fixture-local thread order resolves independent streams.
    envelopes.sort((left, right) => Date.parse(left.serverTimestamps.acceptedAt) - Date.parse(right.serverTimestamps.acceptedAt)
      || (threadOrder.get(left.routing.threadId) ?? 0) - (threadOrder.get(right.routing.threadId) ?? 0)
      || left.routing.executionId.localeCompare(right.routing.executionId) || left.acceptedSequence - right.acceptedSequence);
    const earliest = envelopes[0] ? Date.parse(envelopes[0].serverTimestamps.acceptedAt) : 0;
    const events = envelopes.map((envelope, order) => ({ order, atMs: Date.parse(envelope.serverTimestamps.acceptedAt) - earliest, envelope }));
    const result = ReplayFixtureV1Schema().parse({
      version: 1, id: "capture", title: "Recorded replay", rootThreadId,
      durationMs: events.at(-1)?.atMs ?? 0,
      threads: rows.map((row) => ({ id: row.id, savedStatus: row.status, parentThreadId: ids.has(row.parent_thread_id ?? "") ? row.parent_thread_id : null,
        delegationCoordinatorThreadId: ids.has(row.delegation_coordinator_thread_id ?? "") ? row.delegation_coordinator_thread_id : null })), events,
    });
    database.exec("COMMIT");
    return result;
  } catch {
    throw new Error("Replay capture failed validation");
  } finally {
    database.close();
  }
}

if (import.meta.main) {
  try {
    const [snapshot, root, name] = process.argv.slice(2);
    if (!snapshot || !root || !name || !/^[a-z0-9-]+$/.test(name)) throw new Error("Invalid capture arguments");
    const fixture = captureReplay(snapshot, root);
    const directory = NodePath.resolve(".dev/replay-raw");
    NodeFS.mkdirSync(directory, { recursive: true });
    NodeFS.writeFileSync(NodePath.resolve(directory, `${name}.json`), JSON.stringify(fixture));
    console.log(`Captured ${fixture.threads.length} threads, ${fixture.events.length} events`);
  } catch {
    console.error("Replay capture failed");
    process.exitCode = 1;
  }
}
