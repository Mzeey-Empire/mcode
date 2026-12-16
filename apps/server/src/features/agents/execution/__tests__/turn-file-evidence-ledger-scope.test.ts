import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "bun:sqlite";
import { PersistenceScope } from "../../../../runtime/persistence/persistence-scope.js";
import type { ApplicationDatabaseWriter } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { openMemoryDatabase } from "../../../../runtime/persistence/sqlite/database.js";
import { listTurnFileEvidence, recordTurnFileEvidence, turnFileEvidenceWriteHandlers } from "../../turns/persistence/turn-file-evidence-store.js";
import type { PreparedExecutionFileEvidence } from "../../turns/turn-execution-file-evidence.js";
import { SNAPSHOT_CAPTURE_BUDGET_MS } from "../../../projects/diffs/snapshots/snapshot-service.js";
import * as push from "../../../../application/transport/push.js";
import type { FrozenExecutionFileEvidence } from "../execution-file-evidence-coordinator.js";
import { TurnFileEvidenceLedger } from "../turn-file-evidence-ledger.js";

const execution = { threadId: "thread", turnId: "turn", executionId: "00000000-0000-4000-8000-000000000001" };
const frozen: FrozenExecutionFileEvidence = { turnId: "turn", deliveryAttempt: 1, outcome: "completed", nativeDiff: null,
  handoff: { ...execution, cwd: "/fixture", canonicalRoot: "/fixture", baselineRef: "before", generation: 1, generationToken: execution.executionId } };
const facts: PreparedExecutionFileEvidence = { ...execution, deliveryAttempt: 1, filesChanged: [], snapshot: null, selectedTurnDiff: null,
  fileEffects: { revision: 1, fileCount: 0, additions: 0, deletions: 0, effects: [] } };

let db: Database;
let ledger: TurnFileEvidenceLedger;
let persistence: PersistenceScope;
let evidenceWrites: string[];
let beforeSave: () => Promise<void>;
const snapshots = { captureRef: vi.fn<() => Promise<string>>(), compareTrees: vi.fn<() => Promise<string[]>>() };

beforeEach(async () => {
  vi.useFakeTimers();
  vi.spyOn(push, "broadcast").mockImplementation(() => {});
  db = openMemoryDatabase();
  db.run("INSERT INTO workspaces (id,name,path,created_at,updated_at) VALUES ('workspace','Fixture','/fixture','now','now')");
  db.run("INSERT INTO threads (id,workspace_id,title,branch,created_at,updated_at) VALUES ('thread','workspace','Fixture','main','now','now')");
  db.run("INSERT INTO canonical_agent_threads (id,workspace_id,root_thread_id,provider_id,activity_state,created_at,updated_at) VALUES ('thread','workspace','thread','codex','Running','now','now')");
  db.run("INSERT INTO canonical_agent_turns (id,thread_id,execution_id,status,trigger_json,permission_mode,created_at,updated_at) VALUES ('turn','thread',?,'Running','{}','full','now','now')", [execution.executionId]);
  db.run("INSERT INTO canonical_agent_ingest_checkpoints (execution_id,thread_id,turn_id,last_accepted_sequence,last_durable_sequence,phase,updated_at) VALUES (?,'thread','turn',0,0,'running','now')", [execution.executionId]);
  evidenceWrites = [];
  beforeSave = () => Promise.resolve();
  const handlers = turnFileEvidenceWriteHandlers(db);
  const writer: Pick<ApplicationDatabaseWriter, "execute"> = { execute: async (operation, input) => {
    if (operation.name === recordTurnFileEvidence.name) {
      evidenceWrites.push(execution.executionId);
      await beforeSave();
    }
    const handler = handlers.get(operation.name);
    if (!handler) throw new Error("Unknown operation");
    return db.transaction(() => operation.output.parse(handler(input))).immediate();
  } };
  snapshots.captureRef.mockResolvedValue("after");
  snapshots.compareTrees.mockResolvedValue(["changed.txt"]);
  persistence = new PersistenceScope();
  ledger = new TurnFileEvidenceLedger(db, writer, snapshots, () => {}, persistence);
  await ledger.begin(execution);
});

afterEach(async () => {
  ledger.close();
  await persistence.close();
  db.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function savedEnding(): void {
  db.run("UPDATE canonical_agent_ingest_checkpoints SET terminal_outcome = 'completed'");
  ledger.terminalSaved(execution);
}

describe("file evidence scope ownership", () => {
  it("stops a pending retry when persistence closes", async () => {
    beforeSave = () => Promise.reject(new Error("disk unavailable"));
    ledger.expect(execution, frozen);
    ledger.tracked(execution, facts);
    savedEnding();
    await vi.advanceTimersByTimeAsync(0);
    expect(evidenceWrites).toEqual([execution.executionId]);
    expect(vi.getTimerCount()).toBe(1);
    await persistence.close();
    expect(vi.getTimerCount()).toBe(0);
    beforeSave = () => Promise.resolve();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(evidenceWrites).toEqual([execution.executionId]);
    expect(listTurnFileEvidence(db)[0]?.evidence).toEqual({ state: "tracking" });
  });

  it("releases collection at its budget while the evidence save is held", async () => {
    snapshots.captureRef.mockImplementationOnce(() => new Promise(() => {}));
    let finishSave!: () => void;
    beforeSave = () => new Promise((resolve) => { finishSave = resolve; });
    ledger.expect(execution, frozen);
    ledger.tracked(execution, facts);
    savedEnding();
    let collected = false;
    void ledger.collected(execution).then(() => { collected = true; });
    await vi.advanceTimersByTimeAsync(SNAPSHOT_CAPTURE_BUDGET_MS - 1);
    expect(collected).toBe(false);
    expect(evidenceWrites).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(collected).toBe(true);
    expect(evidenceWrites).toEqual([execution.executionId]);
    expect(listTurnFileEvidence(db)[0]?.evidence).toEqual({ state: "tracking" });
    finishSave();
    await vi.advanceTimersByTimeAsync(0);
    expect(listTurnFileEvidence(db)[0]?.evidence).toEqual({ state: "unavailable", reason: "timed-out", knownPaths: [] });
  });

  it("releases collection timers on disposal and ignores a late capture", async () => {
    let finishCapture!: (ref: string) => void;
    snapshots.captureRef.mockImplementationOnce(() => new Promise((resolve) => { finishCapture = resolve; }));
    ledger.expect(execution, frozen);
    ledger.tracked(execution, facts);
    savedEnding();
    expect(vi.getTimerCount()).toBe(1);
    ledger.close();
    await ledger.collected(execution);
    expect(vi.getTimerCount()).toBe(0);
    finishCapture("late");
    await vi.advanceTimersByTimeAsync(2 * SNAPSHOT_CAPTURE_BUDGET_MS);
    expect(evidenceWrites).toEqual([]);
    expect(listTurnFileEvidence(db)[0]?.evidence).toEqual({ state: "tracking" });
  });
});
