import { Database } from "bun:sqlite";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { z } from "zod";
import { CanonicalAgentEventEnvelopeSchema } from "@mcode/contracts/compat/agent-model";
import { ReplayFixtureV1Schema, type ReplayFixtureV1 } from "@mcode/contracts/models/replay";
import { ThreadStatusSchema } from "@mcode/contracts/models/enums";
import { DelegatedTaskPlanSchema } from "../thread-control/delegation/delegated-task-store.js";

const taskRowSchema = z.object({ task_id: z.string(), coordinator_thread_id: z.string(), client_request_id: z.string(), input_fingerprint: z.string(), plan_json: z.string(), created_at: z.number().int(), notice_delivered: z.string().nullable(), notice_claim: z.string().nullable() }).strict();

const threadRows = z.array(z.object({ id: z.string(), parent_thread_id: z.string().nullable(), delegation_coordinator_thread_id: z.string().nullable(), status: ThreadStatusSchema }).strict());
const eventRows = z.array(z.object({ envelope_json: z.string() }).strict());
const recordSchema = z.record(z.unknown());
const taskRowsSchema = z.array(taskRowSchema);
const planSchema = DelegatedTaskPlanSchema.strict();
const narrativeSchema = z.object({ record: z.object({ message_id: z.string() }).passthrough() }).passthrough();
type ReplayEvents = ReplayFixtureV1["events"];
type ReplayTask = ReplayFixtureV1["delegatedTasks"][number];

function taskStateChange(event: ReplayEvents[number], earliest: number): ReplayTask["stateChanges"][number] | null {
  const payload = event.envelope.payload;
  switch (payload.type) {
    case "turn.started": return { atMs: Date.parse(payload.startedAt) - earliest, state: "running" };
    case "turn.completed": return { atMs: Date.parse(payload.endedAt) - earliest, state: "completed" };
    case "turn.cancelled": return { atMs: Date.parse(payload.endedAt) - earliest, state: "cancelled" };
    case "turn.interrupted": return { atMs: Date.parse(payload.endedAt) - earliest, state: "interrupted" };
    case "turn.errored": return { atMs: Date.parse(payload.endedAt) - earliest, state: "errored" };
    default: return null;
  }
}

function sourceLinks(row: z.infer<typeof taskRowSchema>, plan: z.infer<typeof planSchema>, events: ReplayEvents) {
  const calls = events.flatMap(({ envelope }) => {
    if (envelope.routing.threadId !== row.coordinator_thread_id || envelope.routing.turnId !== plan.creatorTurnId) return [];
    const payload = envelope.payload;
    if (payload.type !== "publication.recorded" || payload.event.type !== "toolUse") return [];
    const input = recordSchema.parse(payload.event.toolInput);
    return input.clientRequestId === row.client_request_id ? [payload.event] : [];
  });
  const call = calls[0];
  if (!call || typeof call.toolCallId !== "string") return { sourceToolCallId: null, sourceMessageId: null };
  const sourceToolCallId = call.toolCallId;
  const item = events.flatMap(({ envelope }) => envelope.payload.type === "item.recorded"
    && envelope.payload.item.id === `toolCall:${sourceToolCallId}` ? [envelope.payload.item] : []).at(-1);
  const narrative = item?.payload.projection === "narrativeRecovery" ? narrativeSchema.parse(item.payload.narrative) : null;
  return { sourceToolCallId, sourceMessageId: narrative?.record.message_id ?? null };
}

function taskAttemptIds(taskId: string, events: ReplayEvents): Set<string> {
  const attemptIds = new Set([taskId]);
  let previousSize = 0;
  while (previousSize !== attemptIds.size) {
    previousSize = attemptIds.size;
    for (const { envelope } of events) {
      const payload = envelope.payload;
      if (payload.type === "turn.created" && payload.turn.attemptOf !== null && attemptIds.has(payload.turn.attemptOf)) {
        attemptIds.add(payload.turn.id);
      }
    }
  }
  return attemptIds;
}

function captureTask(row: z.infer<typeof taskRowSchema>, events: ReplayEvents, earliest: number): ReplayTask {
  const plan = planSchema.parse(JSON.parse(row.plan_json));
  const attemptIds = taskAttemptIds(row.task_id, events);
  const taskEvents = events.filter(({ envelope }) => envelope.routing.turnId !== undefined && attemptIds.has(envelope.routing.turnId));
  const childThreadId = taskEvents[0]?.envelope.routing.threadId ?? null;
  const stateChanges: ReplayTask["stateChanges"] = [{ atMs: row.created_at - earliest, state: "pending" }];
  for (const event of taskEvents) {
    const change = taskStateChange(event, earliest);
    if (change) stateChanges.push(change);
  }
  stateChanges.sort((left, right) => left.atMs - right.atMs);
  const terminal = stateChanges.filter((change) => change.state !== "pending" && change.state !== "running").at(-1);
  return {
    taskId: row.task_id, coordinatorThreadId: row.coordinator_thread_id, childThreadId, clientRequestId: row.client_request_id,
    title: plan.title, prompt: plan.prompt, providerId: plan.providerId, modelId: plan.modelId, reasoningLevel: plan.reasoningLevel ?? null,
    creatorTurnId: plan.creatorTurnId, ...sourceLinks(row, plan, events), createdAtMs: row.created_at - earliest,
    endedAtMs: terminal?.atMs ?? null, stateChanges,
  };
}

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
    const taskRows = rows.flatMap((row) => taskRowsSchema.parse(database.query("SELECT * FROM delegated_tasks WHERE coordinator_thread_id = ? ORDER BY created_at, task_id").all(row.id)));
    const delegatedTasks = taskRows.map((row) => captureTask(row, events, earliest));
    const result = ReplayFixtureV1Schema().parse({
      version: 1, id: "capture", title: "Recorded replay", rootThreadId,
      durationMs: events.at(-1)?.atMs ?? 0,
      threads: rows.map((row) => ({ id: row.id, savedStatus: row.status, parentThreadId: ids.has(row.parent_thread_id ?? "") ? row.parent_thread_id : null,
        delegationCoordinatorThreadId: ids.has(row.delegation_coordinator_thread_id ?? "") ? row.delegation_coordinator_thread_id : null })), events, delegatedTasks,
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
