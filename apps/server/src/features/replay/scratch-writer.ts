import type { Database } from "bun:sqlite";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { z } from "zod";
import { CanonicalAgentEventEnvelopeSchema, type AgentItem, type CanonicalAgentEventEnvelope, type AcceptedCanonicalAgentEventEnvelope } from "@mcode/contracts/compat/agent-model";
import type { ReplayFixtureV1 } from "@mcode/contracts/models/replay";
import type { CanonicalAgentProgressFrame } from "@mcode/contracts/models/canonical-agent-progress";
import type { AgentEvent } from "@mcode/contracts/events/agent-event";
import { CanonicalAgentStore, type CanonicalAgentEventDraft } from "../agents/canonical/canonical-agent-store.js";
import { DelegatedTaskPlanSchema } from "../thread-control/delegation/delegated-task-store.js";

const PROJECT_ID = "e1b6c159-2602-43ee-80aa-fdf6b019d3a9";
const narrativeReference = z.object({ record: z.object({ message_id: z.string().min(1) }) });
const directReference = z.object({ message_id: z.string().min(1) });
const messageSequence = z.object({ sequence: z.number().int().nonnegative() });

function digest(...parts: (string | number)[]): string {
  return NodeCrypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** Stable visible identities cannot collide with normal application-generated ids. */
export function replayIdentity(fixtureId: string, original: string): string {
  return `replay:${digest(fixtureId, original)}`;
}

function generationIdentity(fixtureId: string, generation: number, original: string): string {
  return digest(fixtureId, generation, original);
}

function executionIdentity(fixtureId: string, generation: number, original: string): string {
  const hex = generationIdentity(fixtureId, generation, original);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function isReferenceField(field: string): boolean {
  if (["providerId", "sourceProviderId", "publicationId"].includes(field)) return false;
  return field === "id" || field.endsWith("Id") || field.endsWith("Ids") || field === "lineage";
}

function mapIdentity(fixtureId: string, generation: number, executionIds: ReadonlySet<string>, value: string, originalField: string): string {
  const field = originalField.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());
  if (value.startsWith("assistant-response-text:")) {
    return `assistant-response-text:${executionIdentity(fixtureId, generation, value.slice("assistant-response-text:".length))}`;
  }
  if (value.startsWith("assistant-text:")) return `assistant-text:${generationIdentity(fixtureId, generation, value)}`;
  if (field === "workspaceId") return PROJECT_ID;
  if (field === "eventId") return `replay-event:${generationIdentity(fixtureId, generation, value)}`;
  // Execution identities are validated UUIDs; prose need not be hashed for membership.
  if (field === "executionId" || (value.length === 36 && executionIds.has(value))) return executionIdentity(fixtureId, generation, value);
  return isReferenceField(field) ? replayIdentity(fixtureId, value) : value;
}

function envelopeMapper(fixture: ReplayFixtureV1, generation: number, anchor: number) {
  const executionIds = new Set(fixture.events.map((event) => event.envelope.routing.executionId));
  const first = fixture.events[0];
  const recordedAnchor = first ? Date.parse(first.envelope.serverTimestamps.acceptedAt) - first.atMs : 0;
  const identities = new Map<string, string>();
  function mapReference(value: string, field: string): string {
    const normalizedField = field.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());
    if (!isReferenceField(normalizedField) && !value.startsWith("assistant-text:")
      && !(value.length === 36 && executionIds.has(value))) return value;
    const key = JSON.stringify([field, value]);
    const cached = identities.get(key);
    if (cached !== undefined) return cached;
    const mapped = mapIdentity(fixture.id, generation, executionIds, value, field);
    if (mapped !== value) identities.set(key, mapped);
    return mapped;
  }

  function map(value: unknown, field: string): unknown {
    if (Array.isArray(value)) return value.map((entry) => map(entry, field));
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, map(entry, key)]));
    }
    if (typeof value !== "string") return value;
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value)
      && (field.endsWith("At") || field.endsWith("_at") || field === "timestamp")) {
      return new Date(anchor + Date.parse(value) - recordedAnchor).toISOString();
    }
    return mapReference(value, field);
  }
  return (event: ReplayFixtureV1["events"][number], acceptedSequence: number, progressSequence: number): AcceptedCanonicalAgentEventEnvelope => {
    const mapped = CanonicalAgentEventEnvelopeSchema.parse(map(event.envelope, ""));
    return { eventId: mapped.eventId, routing: mapped.routing, sourceProviderId: mapped.sourceProviderId,
      sourceIdentities: mapped.sourceIdentities, sourceSequence: mapped.sourceSequence, payload: mapped.payload,
      acceptedSequence, serverTimestamps: { acceptedAt: new Date(anchor + event.atMs).toISOString() },
      progressPosition: { epoch: `replay:${fixture.id}:${generation}`, sequence: progressSequence } };
  };
}

function sameExecution(first: ReplayFixtureV1["events"][number], next: ReplayFixtureV1["events"][number] | undefined): boolean {
  return next !== undefined && next.envelope.routing.threadId === first.envelope.routing.threadId
    && next.envelope.routing.executionId === first.envelope.routing.executionId && next.envelope.routing.turnId === first.envelope.routing.turnId;
}

function endsTurn(payload: CanonicalAgentEventDraft["payload"]): boolean {
  if (payload.type === "collaboration.observed") return payload.changes.some((change) => change.kind === "turn-terminal");
  return payload.type === "turn.completed" || payload.type === "turn.cancelled" || payload.type === "turn.interrupted"
    || payload.type === "turn.errored" || payload.type === "ingest.overflow";
}

function batchEnd(fixture: ReplayFixtureV1, first: ReplayFixtureV1["events"][number], start: number, to: number): number {
  let end = start + 1;
  if (endsTurn(first.envelope.payload)) return end;
  while (end < to && end - start < 256 && sameExecution(first, fixture.events[end])) {
    // Display materialization must see pending messages before terminal visibility rules take effect.
    const next = fixture.events[end];
    if (next && endsTurn(next.envelope.payload)) break;
    end++;
  }
  return end;
}

function recordedItems(payload: CanonicalAgentEventDraft["payload"]): AgentItem[] {
  if (payload.type === "item.recorded") return [payload.item];
  if (payload.type !== "collaboration.observed") return [];
  return payload.changes.flatMap((change) => {
    if (change.kind === "item-recorded" || change.kind === "diagnostic") return [change.item];
    return [];
  });
}

interface LiveTextSpan {
  readonly itemId: string;
  readonly text: string;
  /** Unset while open or once a later clear removes the text; set when its execution binds a response or the recording ends. */
  isFinalResponse?: boolean;
}

type FixtureRouting = ReplayFixtureV1["events"][number]["envelope"]["routing"];

function commonPrefixLength(left: string, right: string): number {
  let length = 0;
  while (length < left.length && length < right.length && left[length] === right[length]) length++;
  return length;
}

/**
 * Classifies the text each event adds to an assistant-text item by what later happens to it on that item.
 * Executions reuse one response item: narration is written, cleared by a non-final boundary, then the answer is
 * written to the same id and bound. Classification therefore follows each stretch, not the item identity.
 */
class LiveTextSpans {
  readonly spans = new Map<number, LiveTextSpan>();
  private readonly items = new Map<string, { content: string; open: { index: number; end: number }[] }>();
  private readonly textItemsByExecution = new Map<string, string[]>();

  record(routing: FixtureRouting, item: AgentItem, index: number): void {
    const state = this.items.get(item.id) ?? this.track(routing, item.id);
    const content = typeof item.payload.content === "string" ? item.payload.content : "";
    this.write(item.id, state, index, commonPrefixLength(state.content, content), content);
  }

  append(itemId: string, index: number, offset: number, text: string): void {
    const state = this.items.get(itemId);
    if (state) this.write(itemId, state, index, offset, state.content.slice(0, offset) + text);
  }

  /** Only the item the binding names holds the answer; its sibling text items were narration. */
  bind(routing: FixtureRouting): void {
    const texts = this.textItemsByExecution.get(executionKey(routing)) ?? [];
    const responseId = `assistant-response-text:${routing.executionId}`;
    const bound = texts.includes(responseId) ? responseId : texts.at(-1);
    for (const itemId of texts) this.close(itemId, itemId === bound);
  }

  /** Text never bound stays narration; text a clear removed keeps no classification, as an unknown live delta. */
  finish(): void {
    for (const itemId of this.items.keys()) this.close(itemId, false);
  }

  private track(routing: FixtureRouting, itemId: string) {
    const state = { content: "", open: [] as { index: number; end: number }[] };
    this.items.set(itemId, state);
    const key = executionKey(routing);
    this.textItemsByExecution.set(key, [...(this.textItemsByExecution.get(key) ?? []), itemId]);
    return state;
  }

  private write(itemId: string, state: { content: string; open: { index: number; end: number }[] }, index: number, keep: number,
    content: string): void {
    // A stretch the item no longer holds was never the answer, whichever item is bound later.
    state.open = state.open.filter((span) => span.end <= keep);
    if (content.length > keep) {
      this.spans.set(index, { itemId, text: content.slice(keep) });
      state.open.push({ index, end: content.length });
    }
    state.content = content;
  }

  private close(itemId: string, isFinalResponse: boolean): void {
    const state = this.items.get(itemId);
    if (!state) return;
    for (const open of state.open) {
      const span = this.spans.get(open.index);
      if (span) span.isFinalResponse = isFinalResponse;
    }
    state.open = [];
  }
}

function executionKey(routing: FixtureRouting): string {
  return JSON.stringify([routing.threadId, routing.turnId, routing.executionId]);
}

const liveTextSpanCache = new WeakMap<ReplayFixtureV1, ReadonlyMap<number, LiveTextSpan>>();

function liveTextSpans(fixture: ReplayFixtureV1): ReadonlyMap<number, LiveTextSpan> {
  const cached = liveTextSpanCache.get(fixture);
  if (cached) return cached;
  const classifier = new LiveTextSpans();
  fixture.events.forEach((event, index) => {
    const { payload, routing } = event.envelope;
    if (payload.type === "item.recorded" && payload.item.payload.projection === "assistantText") classifier.record(routing, payload.item, index);
    else if (payload.type === "item.content-appended" && routing.itemId) classifier.append(routing.itemId, index, payload.offset, payload.text);
    else if (payload.type === "turn.response-bound") classifier.bind(routing);
  });
  classifier.finish();
  liveTextSpanCache.set(fixture, classifier.spans);
  return classifier.spans;
}

function liveTextPieces(fixture: ReplayFixtureV1, index: number): string[] {
  const text = liveTextSpans(fixture).get(index)?.text;
  if (text === undefined) return [];
  const words = text.match(/\s*\S+\s*|\s+$/g) ?? [];
  const size = Math.max(1, Math.ceil(words.length / 20));
  const pieces: string[] = [];
  for (let start = 0; start < words.length; start += size) pieces.push(words.slice(start, start + size).join(""));
  return pieces;
}

/** Pieces spread evenly between the previous event and the one whose checkpoint holds the text. */
function livePieceAt(fixture: ReplayFixtureV1, index: number, piece: number, count: number): number {
  const previous = fixture.events[index - 1]?.atMs ?? 0;
  const at = fixture.events[index]?.atMs ?? previous;
  return previous + (at - previous) * (piece + 1) / count;
}

function sequencesBefore(fixture: ReplayFixtureV1, cursor: number): Map<string, number> {
  const sequences = new Map<string, number>();
  for (const event of fixture.events.slice(0, cursor)) {
    const executionId = event.envelope.routing.executionId;
    sequences.set(executionId, (sequences.get(executionId) ?? 0) + 1);
  }
  return sequences;
}

/** Owns the only destructive replay boundary; SQLite isolation stages a complete thread family. */
export class ReplayScratchWriter {
  private readonly positions = new Map<string, number>();
  private readonly livePieces = new Map<string, Map<number, number>>();
  private readonly liveSequences = new Map<string, number>();

  constructor(private readonly db: Database,
    private readonly publish: (generation: number, events: readonly CanonicalAgentEventEnvelope[]) => void,
    private readonly rosterChanged: (fixtureId: string, generation: number, threadIds: readonly string[]) => void = () => {},
    private readonly publishProgress: (frame: CanonicalAgentProgressFrame) => void = () => {}) {
    const directory = NodePath.resolve(NodePath.dirname(db.filename), "replays");
    NodeFS.mkdirSync(directory, { recursive: true });
    const now = new Date().toISOString();
    db.exec(`CREATE TABLE IF NOT EXISTS dev_replay_projects (workspace_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS dev_replay_families (fixture_id TEXT PRIMARY KEY, generation INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS dev_replay_threads (thread_id TEXT PRIMARY KEY, fixture_id TEXT NOT NULL)`);
    db.transaction(() => {
      const owned = db.query("SELECT workspace_id FROM dev_replay_projects WHERE workspace_id = ?").get(PROJECT_ID);
      if (!owned && db.query("SELECT id FROM workspaces WHERE id = ?").get(PROJECT_ID)) throw new Error("Replay project identity collision");
      db.query("INSERT OR IGNORE INTO workspaces (id, name, path, created_at, updated_at, is_git_repo) VALUES (?, 'Replays', ?, ?, ?, 0)")
        .run(PROJECT_ID, directory, now, now);
      db.query("INSERT OR IGNORE INTO dev_replay_projects VALUES (?)").run(PROJECT_ID);
      const legacy = db.query("SELECT workspace_id FROM dev_replay_projects WHERE workspace_id = 'dev:recorded-replays'").get();
      if (legacy) {
        db.query(`UPDATE threads SET workspace_id = ? WHERE workspace_id = 'dev:recorded-replays'
          AND id IN (SELECT thread_id FROM dev_replay_threads)`).run(PROJECT_ID);
        db.query(`DELETE FROM workspaces WHERE id = 'dev:recorded-replays'
          AND NOT EXISTS (SELECT 1 FROM threads WHERE workspace_id = 'dev:recorded-replays')`).run();
        db.query("DELETE FROM dev_replay_projects WHERE workspace_id = 'dev:recorded-replays'").run();
      }
    }).immediate();
  }

  /** Claims a fixture family and advances past any previous server's generation. */
  claim(fixture: ReplayFixtureV1): number {
    return this.db.transaction(() => {
      for (const thread of fixture.threads) {
        const id = replayIdentity(fixture.id, thread.id);
        const owner = this.db.query<{ fixture_id: string }, [string]>("SELECT fixture_id FROM dev_replay_threads WHERE thread_id = ?").get(id);
        if ((owner && owner.fixture_id !== fixture.id) || (!owner && this.db.query("SELECT id FROM threads WHERE id = ?").get(id))) {
          throw new Error("Replay thread identity collision");
        }
        this.db.query("INSERT OR IGNORE INTO dev_replay_threads VALUES (?, ?)").run(id, fixture.id);
      }
      const previous = this.db.query<{ generation: number }, [string]>("SELECT generation FROM dev_replay_families WHERE fixture_id = ?").get(fixture.id);
      return (previous?.generation ?? 0) + 1;
    }).immediate();
  }

  /** True only for persisted replay ownership, regardless of title or path. */
  owns(threadId: string): boolean {
    return this.db.query("SELECT thread_id FROM dev_replay_threads WHERE thread_id = ?").get(threadId) !== null;
  }

  /** Project ownership survives user-visible name and path changes. */
  ownsProject(workspaceId: string): boolean {
    return this.db.query("SELECT workspace_id FROM dev_replay_projects WHERE workspace_id = ?").get(workspaceId) !== null;
  }

  /** Resolves compatibility message reads to their owning thread before dispatch. */
  threadForMessage(messageId: string): string | undefined {
    return this.db.query<{ thread_id: string }, [string]>("SELECT thread_id FROM messages WHERE id = ?").get(messageId)?.thread_id;
  }

  /** Parent tool reads belong to the thread that owns the parent record's message. */
  threadForToolCall(toolCallId: string): string | undefined {
    return this.db.query<{ thread_id: string }, [string]>(
      "SELECT messages.thread_id FROM tool_call_records JOIN messages ON messages.id = tool_call_records.message_id WHERE tool_call_records.id = ?",
    ).get(toolCallId)?.thread_id;
  }

  /** Recovery reads the same committed cut used by accepted and saved frames. */
  positionForThread(threadId: string): number {
    return this.positions.get(threadId) ?? 0;
  }

  /** Wake playback for a text piece even when its checkpoint is farther away. */
  nextLiveAt(fixture: ReplayFixtureV1, index: number): number | undefined {
    const pieces = liveTextPieces(fixture, index);
    const delivered = this.livePieces.get(fixture.id)?.get(index) ?? 0;
    if (delivered >= pieces.length) return undefined;
    return livePieceAt(fixture, index, delivered, pieces.length);
  }

  /** Atomically replaces all family projections; a throw restores the old readable generation. */
  rebuild(fixture: ReplayFixtureV1, generation: number, cursor: number, offsetMs: number, anchor: number): void {
    this.db.transaction(() => {
      for (const thread of fixture.threads) {
        const id = replayIdentity(fixture.id, thread.id);
        const owner = this.db.query<{ fixture_id: string }, [string]>("SELECT fixture_id FROM dev_replay_threads WHERE thread_id = ?").get(id);
        if (owner?.fixture_id !== fixture.id) throw new Error("Replay reset requires family ownership");
        this.db.query("DELETE FROM canonical_collaboration_actions WHERE source_thread_id = ? OR target_thread_id = ?").run(id, id);
        this.db.query("DELETE FROM threads WHERE id = ? AND workspace_id = ?").run(id, PROJECT_ID);
      }
      for (const thread of fixture.threads) {
        this.db.query("INSERT INTO threads (id, workspace_id, title, branch, provider, created_at, updated_at) VALUES (?, ?, ?, 'replay', 'codex', ?, ?)")
          .run(replayIdentity(fixture.id, thread.id), PROJECT_ID, thread.id === fixture.rootThreadId ? fixture.title : "Replay child",
            new Date(anchor).toISOString(), new Date(anchor).toISOString());
      }
      for (const thread of fixture.threads) {
        this.db.query("UPDATE threads SET parent_thread_id = ?, delegation_coordinator_thread_id = ? WHERE id = ?")
          .run(thread.parentThreadId ? replayIdentity(fixture.id, thread.parentThreadId) : null,
            thread.delegationCoordinatorThreadId ? replayIdentity(fixture.id, thread.delegationCoordinatorThreadId) : null,
            replayIdentity(fixture.id, thread.id));
      }
      const store = new CanonicalAgentStore(this.db, () => {});
      this.apply(store, fixture, generation, 0, cursor, anchor);
      this.writeTasks(fixture, offsetMs, anchor);
      this.db.query("INSERT INTO dev_replay_families VALUES (?, ?) ON CONFLICT(fixture_id) DO UPDATE SET generation = excluded.generation")
        .run(fixture.id, generation);
      this.savedStatuses(fixture, cursor);
    }).immediate();
    for (const thread of fixture.threads) this.positions.delete(replayIdentity(fixture.id, thread.id));
    this.livePieces.set(fixture.id, new Map());
    this.liveSequences.set(fixture.id, 0);
    this.rosterChanged(fixture.id, generation, fixture.threads.map((thread) => replayIdentity(fixture.id, thread.id)));
  }

  /** Forward writes use ordinary canonical publication after each committed bounded batch. */
  advance(fixture: ReplayFixtureV1, generation: number, from: number, to: number, offsetMs: number, anchor: number): void {
    let changed: string[] = [];
    const committed: CanonicalAgentEventEnvelope[] = [];
    this.db.transaction(() => {
      if (from < to) {
        const store = new CanonicalAgentStore(this.db, () => {});
        this.apply(store, fixture, generation, from, to, anchor, committed);
      }
      changed = this.writeTasks(fixture, offsetMs, anchor);
      this.savedStatuses(fixture, to);
    }).immediate();
    if (changed.length) this.rosterChanged(fixture.id, generation, changed);
    // Publication follows the outer commit so a failed later batch cannot leak a partial prefix.
    this.publishCommitted(fixture, generation, from, committed, anchor);
    this.publishLive(fixture, generation, to, offsetMs, anchor);
  }

  private publishCommitted(fixture: ReplayFixtureV1, generation: number, from: number,
    committed: readonly CanonicalAgentEventEnvelope[], anchor: number): void {
    for (let start = 0; start < committed.length;) {
      const first = committed[start];
      if (!first) break;
      let end = start + 1;
      while (end < committed.length && end - start < 256 && committed[end]?.routing.threadId === first.routing.threadId) end++;
      for (let index = start; index < end; index++) this.publishLive(fixture, generation, from + index, Number.POSITIVE_INFINITY, anchor);
      this.publishBatch(fixture, generation, committed.slice(start, end));
      start = end;
    }
  }

  private publishBatch(fixture: ReplayFixtureV1, generation: number, events: CanonicalAgentEventEnvelope[]): void {
    const first = events[0];
    const last = events.at(-1);
    if (!first || !last?.progressPosition) throw new Error("Missing replay progress batch");
    const through = last.progressPosition.sequence;
    const threadId = first.routing.threadId;
    const epoch = `replay:${fixture.id}:${generation}`;
    const replay = { fixtureId: fixture.id, generation };
    this.publishProgress({ phase: "accepted", threadId, epoch, replay, from: this.positionForThread(threadId), through,
      events: events.map((event) => {
        if (!event.progressPosition) throw new Error("Missing replay progress position");
        const { durableRevision: _revision, rosterRevision: _roster, ...accepted } = event;
        return { ...accepted, progressPosition: event.progressPosition };
      }) });
    this.positions.set(threadId, through);
    this.publishProgress({ phase: "saved", threadId, epoch, replay, through,
      revision: { conversationRevision: last.durableRevision, rosterRevision: last.rosterRevision ?? 0 }, events });
    this.publish(generation, events);
  }

  private publishLive(fixture: ReplayFixtureV1, generation: number, index: number, offsetMs: number, anchor: number): void {
    const source = fixture.events[index];
    const span = liveTextSpans(fixture).get(index);
    if (!source || !span) return;
    const pieces = liveTextPieces(fixture, index);
    const delivered = this.livePieces.get(fixture.id);
    if (!delivered) throw new Error("Replay live generation is not initialized");
    const mapped = envelopeMapper(fixture, generation, anchor)(source, 1, 1);
    const classification = span.isFinalResponse === undefined ? {} : { isFinalResponse: span.isFinalResponse };
    let piece = delivered.get(index) ?? 0;
    for (const delta of pieces.slice(piece)) {
      if (livePieceAt(fixture, index, piece, pieces.length) > offsetMs) break;
      this.publishLivePiece(fixture.id, generation, { type: "textDelta", threadId: mapped.routing.threadId, turnExecutionId: mapped.routing.executionId,
          textItemId: `assistant-text:${generationIdentity(fixture.id, generation, span.itemId)}`, delta, ...classification });
      delivered.set(index, ++piece);
    }
  }

  private publishLivePiece(fixtureId: string, generation: number, event: Extract<AgentEvent, { type: "textDelta" }>): void {
    const liveSequence = (this.liveSequences.get(fixtureId) ?? 0) + 1;
    this.liveSequences.set(fixtureId, liveSequence);
    this.publishProgress({ phase: "live", threadId: event.threadId, epoch: `replay:${fixtureId}:${generation}`,
      after: this.positionForThread(event.threadId), liveSequence, events: [event], replay: { fixtureId, generation } });
  }

  private apply(store: CanonicalAgentStore, fixture: ReplayFixtureV1, generation: number, from: number, to: number, anchor: number,
    committed?: CanonicalAgentEventEnvelope[]): void {
    const mapEnvelope = envelopeMapper(fixture, generation, anchor);
    const sequences = sequencesBefore(fixture, from);
    const progressSequences = committed ? new Map(this.positions) : new Map<string, number>();
    for (let start = from; start < to;) {
      const first = fixture.events[start];
      if (!first) throw new Error("Replay cursor outside fixture");
      const end = batchEnd(fixture, first, start, to);
      const drafts = fixture.events.slice(start, end).map((event) => {
        const executionId = event.envelope.routing.executionId;
        const sequence = (sequences.get(executionId) ?? 0) + 1;
        sequences.set(executionId, sequence);
        const threadId = replayIdentity(fixture.id, event.envelope.routing.threadId);
        const progressSequence = (progressSequences.get(threadId) ?? 0) + 1;
        progressSequences.set(threadId, progressSequence);
        return mapEnvelope(event, sequence, progressSequence);
      });
      const draft = drafts[0];
      if (!draft) throw new Error("Missing replay batch");
      const input = { threadId: draft.routing.threadId, turnId: draft.routing.turnId ?? "", executionId: draft.routing.executionId,
        phase: "replay", acceptedAt: new Date(anchor + (fixture.events[end - 1]?.atMs ?? first.atMs)).toISOString(),
        persistCheckpoint: false, events: drafts };
      // Already-accepted writes retain each recorded instant when a rebuild spans several timestamps.
      this.stageNarrativeMessages(drafts);
      const result = store.appendAcceptedInsideTransaction(input);
      if (committed) committed.push(...result.events);
      this.db.query("UPDATE threads SET updated_at = ? WHERE id = ?").run(input.acceptedAt, input.threadId);
      start = end;
    }
  }

  private writeTasks(fixture: ReplayFixtureV1, offsetMs: number, anchor: number): string[] {
    const changed = new Set<string>();
    for (const task of fixture.delegatedTasks) {
      if (task.createdAtMs > offsetMs) continue;
      const coordinator = replayIdentity(fixture.id, task.coordinatorThreadId);
      const taskId = executionIdentity(fixture.id, 0, task.taskId);
      const collision = this.db.query(`SELECT task_id FROM delegated_tasks WHERE task_id = ?
        AND (coordinator_thread_id != ? OR json_type(plan_json, '$.replay') IS NULL)`).get(taskId, coordinator);
      if (collision) throw new Error("Replay task identity collision");
      const plan = this.taskPlan(fixture, task, offsetMs, anchor);
      const result = this.db.query(`INSERT INTO delegated_tasks
        (task_id, coordinator_thread_id, client_request_id, input_fingerprint, plan_json, created_at)
        VALUES (?, ?, ?, 'replay', ?, ?) ON CONFLICT(task_id) DO UPDATE SET plan_json = excluded.plan_json
        WHERE delegated_tasks.plan_json != excluded.plan_json`)
        .run(taskId, coordinator, replayIdentity(fixture.id, task.clientRequestId),
          JSON.stringify(plan), anchor + task.createdAtMs);
      if (result.changes) changed.add(coordinator);
    }
    return [...changed];
  }

  private taskPlan(fixture: ReplayFixtureV1, task: ReplayFixtureV1["delegatedTasks"][number], offsetMs: number, anchor: number) {
    const state = task.stateChanges.filter((change) => change.atMs <= offsetMs).at(-1)?.state ?? "pending";
    return DelegatedTaskPlanSchema.parse({ workspaceId: PROJECT_ID, title: task.title, prompt: task.prompt,
      providerId: task.providerId, modelId: task.modelId, reasoningLevel: task.reasoningLevel ?? undefined,
      permissionMode: "full", coordinatorPermissionMode: "full", checkout: { kind: "direct", branch: "replay" },
      messageId: executionIdentity(fixture.id, 0, `message:${task.taskId}`),
      creatorTurnId: replayIdentity(fixture.id, task.creatorTurnId), creatorToolCallId: task.sourceToolCallId ?? "",
      creatorProviderId: task.providerId, userId: "replay",
      // Persisting the marker with the receipt fences recovery even before the dev runtime has started.
      replay: { state, childThreadId: task.childThreadId ? replayIdentity(fixture.id, task.childThreadId) : null,
        endedAt: task.endedAtMs !== null && task.endedAtMs <= offsetMs ? new Date(anchor + task.endedAtMs).toISOString() : null,
        sourceToolCallId: task.sourceToolCallId ? replayIdentity(fixture.id, task.sourceToolCallId) : null,
        sourceMessageId: task.sourceMessageId ? replayIdentity(fixture.id, task.sourceMessageId) : null },
    });
  }

  private stageNarrativeMessages(events: readonly CanonicalAgentEventDraft[]): void {
    const pendingSequences = new Map<string, number>();
    for (const event of events) {
      for (const item of recordedItems(event.payload)) {
        const message = messageSequence.safeParse(item.payload.message);
        if (message.success) {
          pendingSequences.set(item.threadId, Math.max(pendingSequences.get(item.threadId) ?? 0, message.data.sequence));
        }
        const narrative = narrativeReference.safeParse(item.payload.narrative);
        const direct = directReference.safeParse(item.payload.record);
        let messageId: string | undefined;
        if (narrative.success) messageId = narrative.data.record.message_id;
        else if (direct.success) messageId = direct.data.message_id;
        if (!messageId) continue;
        // Recovery records can reference a staged assistant row that was never a canonical message event.
        // Earlier message events in this batch have not reached SQLite yet, but still precede this anchor.
        this.db.query(`INSERT INTO messages (id, thread_id, role, content, timestamp, sequence, origin_type)
          SELECT ?, ?, 'assistant', '', ?, MAX(COALESCE(MAX(sequence), 0), ?) + 1, 'canonical' FROM messages WHERE thread_id = ?
          ON CONFLICT(id) DO NOTHING`).run(messageId, item.threadId, item.createdAt, pendingSequences.get(item.threadId) ?? 0, item.threadId);
      }
    }
  }

  private savedStatuses(fixture: ReplayFixtureV1, cursor: number): void {
    if (cursor !== fixture.events.length) return;
    for (const thread of fixture.threads) {
      if (thread.savedStatus) this.db.query("UPDATE threads SET status = ? WHERE id = ?")
        .run(thread.savedStatus, replayIdentity(fixture.id, thread.id));
    }
  }
}
