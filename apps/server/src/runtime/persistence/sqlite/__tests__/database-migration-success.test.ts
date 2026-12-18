import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "../testing/migrate-test-database.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openDatabase, type DatabaseLaunchObservations } from "../database.js";
import type { StartupWork } from "@mcode/contracts/launch";

const MIGRATIONS_THROUGH_0041 = "0041_index_completed_thread_cleanup";
const SUBAGENT_IDENTITY_MIGRATION = "0042_supreme_terrax";
const MESSAGE_OUTCOME_MIGRATION = "0043_massive_dazzler";
const AUTOMATIC_SETUP_MIGRATION = "0044_small_prodigy";
const ASSISTANT_TEXT_CHECKPOINT_MIGRATION = "0045_tiny_stardust";
const QUEUED_TURNS_FIFO_MIGRATION = "0046_queued_turns_fifo";
const PROJECT_ACTION_RUNS_MIGRATION = "0047_conscious_tusk";
const PREVIOUS_MIGRATION = "0054_wise_supernaut";
const CODEX_CHILD_ORPHAN_REPAIR_MIGRATION = "0055_codex_child_orphan_repair";
const TURN_DIFF_MIGRATION = "0057_stiff_zaladane";
const SYSTEM_NOTICE_SESSION_MIGRATION = "0058_fine_rafael_vega";
const AUTOMATIC_SETUP_RETIREMENT_MIGRATION = "0091_happy_baron_strucker";

type JournalEntry = {
  idx: number;
  tag: string;
  when: number;
};

type MigrationJournal = {
  entries: JournalEntry[];
};

function readJournal(directory: string): MigrationJournal {
  return JSON.parse(
    NodeFS.readFileSync(NodePath.join(directory, "meta", "_journal.json"), "utf8"),
  ) as MigrationJournal;
}

function migrationHash(directory: string, tag: string): string {
  return NodeCrypto.createHash("sha256")
    .update(NodeFS.readFileSync(NodePath.join(directory, `${tag}.sql`), "utf8"))
    .digest("hex");
}

function migrationEntry(directory: string, tag: string): JournalEntry {
  const entry = readJournal(directory).entries.find(
    (candidate) => candidate.tag === tag,
  );
  if (!entry) throw new Error(`Missing migration journal entry: ${tag}`);
  return entry;
}

function copyMigrationsThrough(
  sourceDirectory: string,
  destinationDirectory: string,
  lastTag: string,
): void {
  const journal = readJournal(sourceDirectory);
  const cutoff = journal.entries.findIndex((entry) => entry.tag === lastTag);
  if (cutoff === -1) throw new Error(`Missing migration journal entry: ${lastTag}`);

  const entries = journal.entries.slice(0, cutoff + 1);
  NodeFS.mkdirSync(NodePath.join(destinationDirectory, "meta"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(destinationDirectory, "meta", "_journal.json"),
    JSON.stringify({ ...journal, entries }),
  );
  for (const entry of entries) {
    NodeFS.copyFileSync(
      NodePath.join(sourceDirectory, `${entry.tag}.sql`),
      NodePath.join(destinationDirectory, `${entry.tag}.sql`),
    );
  }
}

function expectColumns(
  db: Database,
  table: string,
  expected: { present?: readonly string[]; absent?: readonly string[] },
): void {
  const columns = db.prepare<{ name: string }, []>(`PRAGMA table_info(${table})`)
    .all()
    .map((column) => column.name);
  for (const column of expected.present ?? []) {
    expect(columns).toContain(column);
  }
  for (const column of expected.absent ?? []) {
    expect(columns).not.toContain(column);
  }
}

function migrationsFolderForDrizzle(directory: string): string {
  return NodePath.resolve(directory).replace(/\\/g, "/");
}

describe("successful database migration recovery", () => {
  let directory: string;
  let databasePath: string;
  const originalMigrationsDirectory = process.env.MCODE_DRIZZLE_MIGRATIONS_DIR;

  it.each([false, true])("removes synthetic replay state while retaining ordinary tasks (existing database: %s)", (existing) => {
    const current = NodePath.join(process.cwd(), "drizzle");
    if (existing) {
      const previous = NodePath.join(directory, "before-provider-only-replay");
      copyMigrationsThrough(current, previous, "0125_tool_kind_subject");
      process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = previous;
      const db = openDatabase({ dbPath: databasePath });
      try {
        db.exec(`CREATE TABLE dev_replay_projects (workspace_id TEXT PRIMARY KEY);
          CREATE TABLE dev_replay_families (fixture_id TEXT PRIMARY KEY, generation INTEGER NOT NULL);
          CREATE TABLE dev_replay_threads (thread_id TEXT PRIMARY KEY, fixture_id TEXT NOT NULL);
          INSERT INTO dev_replay_projects VALUES ('replays'), ('mixed');
          INSERT INTO dev_replay_families VALUES ('fixture', 1);
          INSERT INTO dev_replay_threads VALUES ('replay-only', 'fixture'), ('replay-mixed', 'fixture');
          INSERT INTO workspaces (id, name, path) VALUES ('replays', 'Replays', '/replays'), ('mixed', 'Mixed', '/mixed');
          INSERT INTO threads (id, workspace_id, title, branch) VALUES
            ('replay-only', 'replays', 'Replay', 'main'),
            ('replay-mixed', 'mixed', 'Replay', 'main'),
            ('ordinary', 'mixed', 'Keep this thread', 'main');
          INSERT INTO canonical_collaboration_actions
            (id, kind, source_thread_id, source_turn_id, source_item_id, target_thread_id, status, created_at, updated_at)
            VALUES ('from-replay', 'message', 'replay-only', 'turn', 'item', 'ordinary', 'completed', 'now', 'now'),
              ('to-replay', 'message', 'ordinary', 'turn', 'item', 'replay-mixed', 'completed', 'now', 'now'),
              ('ordinary', 'message', 'ordinary', 'turn', 'item', 'ordinary', 'completed', 'now', 'now');`);
        const insert = db.query("INSERT INTO delegated_tasks (task_id, coordinator_thread_id, client_request_id, input_fingerprint, plan_json, created_at) VALUES (?, ?, ?, 'fingerprint', ?, 1)");
        insert.run("synthetic", "ordinary", "synthetic-request", JSON.stringify({ replay: { state: "running" } }));
        insert.run("replay-coordinator", "replay-only", "replay-request", JSON.stringify({ title: "Old replay task" }));
        insert.run("ordinary", "ordinary", "ordinary-request", JSON.stringify({ title: "Retain this task" }));
      } finally { db.close(true); }
    }
    process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = current;
    const db = openDatabase({ dbPath: databasePath });
    try {
      expect(db.query("SELECT id FROM threads ORDER BY id").all()).toEqual(existing ? [{ id: "ordinary" }] : []);
      expect(db.query("SELECT id FROM workspaces ORDER BY id").all()).toEqual(existing ? [{ id: "mixed" }] : []);
      expect(db.query("SELECT id FROM canonical_collaboration_actions ORDER BY id").all()).toEqual(existing ? [{ id: "ordinary" }] : []);
      expect(db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'dev_replay_%'").all()).toEqual([]);
      expect(db.query("SELECT task_id, plan_json FROM delegated_tasks ORDER BY task_id").all()).toEqual(existing
        ? [{ task_id: "ordinary", plan_json: '{"title":"Retain this task"}' }] : []);
      const migration = migrationEntry(current, "0126_remove_synthetic_replay");
      expect(db.query("SELECT created_at FROM __drizzle_migrations WHERE created_at = ?").get(migration.when)).toEqual({ created_at: migration.when });
      expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { db.close(true); }
    openDatabase({ dbPath: databasePath }).close(true);
  });

  function previousLinkDatabase(): void {
    const current = NodePath.join(directory, "link-conversion-release");
    copyMigrationsThrough(NodePath.join(process.cwd(), "drizzle"), current, "0122_pr_links_convert");
    const previous = NodePath.join(directory, "before-conversion");
    copyMigrationsThrough(current, previous, "0121_overconfident_pixie");
    process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = previous;
    const db = openDatabase({ dbPath: databasePath });
    db.query("INSERT INTO workspaces (id, name, path) VALUES ('ws', 'Fixture', '/fixture')").run();
    db.query("INSERT INTO threads (id, workspace_id, title, branch) VALUES ('thread', 'ws', 'Fixture', 'main')").run();
    db.query("INSERT INTO thread_pull_requests (thread_id, number, state, source, observed_at) VALUES ('thread', 1, 'unresolved', 'manual', 'now')").run();
    db.query("INSERT INTO thread_pull_requests (thread_id, number, state, source, url, observed_at) VALUES ('thread', 2, 'open', 'manual', 'https://github.com/Owner/Repo/pull/2', 'now')").run();
    db.query("UPDATE thread_pull_requests SET source = NULL").run();
    db.query("UPDATE pull_request_link_generation SET generation = 100 WHERE id = 1").run();
    db.close(true);
    process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = current;
  }

  it("converts legacy sources, URL identities and generations and ignores new unresolved inserts", () => {
    previousLinkDatabase();
    const db = openDatabase({ dbPath: databasePath });
    try {
      expect(db.query("SELECT number, repository, source, link_generation FROM thread_pull_requests ORDER BY number").all()).toEqual([
        { number: 1, repository: null, source: "imported", link_generation: 101 },
        { number: 2, repository: "owner/repo", source: "imported", link_generation: 102 },
      ]);
      expect(db.query("SELECT generation FROM pull_request_link_generation WHERE id = 1").get()).toEqual({ generation: 102 });
      db.exec("INSERT INTO thread_pull_requests (thread_id, number, state, source, observed_at) VALUES ('thread', 3, 'unresolved', 'manual', 'now')");
      expect(db.query("SELECT number FROM thread_pull_requests ORDER BY number").all()).toEqual([{ number: 1 }, { number: 2 }]);
    } finally { db.close(true); }
  });

  it("reports repair between applying and checking, with counts only after commit, and skips current opens", () => {
    previousLinkDatabase();
    const work: StartupWork[] = [];
    openDatabase({ dbPath: databasePath, repairPullRequestLinks: (db, progress) => {
      expect(db.inTransaction).toBe(true);
      progress(0, 1);
      db.exec("UPDATE thread_pull_requests SET repository = 'owner/repo' WHERE number = 1");
      progress(1, 1);
      return { repaired: 1, removed: 0 };
    }, onWork: (event) => {
      if (event.kind === "done") {
        const reader = new Database(databasePath, { readonly: true });
        try { expect(reader.query("SELECT repository FROM thread_pull_requests WHERE number = 1").get()).toEqual({ repository: "owner/repo" }); }
        finally { reader.close(); }
      }
      work.push(event);
    } }).close(true);
    expect(work).toEqual([
      { kind: "working", stage: "saving", done: 0, total: 1 },
      { kind: "working", stage: "applying", done: 0, total: 1 },
      { kind: "working", stage: "applying", done: 1, total: 1 },
      { kind: "working", stage: "repairing", done: 0, total: 1 },
      { kind: "working", stage: "repairing", done: 1, total: 1 },
      { kind: "working", stage: "checking", done: 1, total: 1 },
      { kind: "done", pullRequestLinks: { repaired: 1, removed: 0 } },
    ]);
    openDatabase({ dbPath: databasePath, repairPullRequestLinks: () => { throw new Error("must not repair current database"); } }).close(true);
  });

  it("rolls back the migration ledger and link changes when repair throws", () => {
    previousLinkDatabase();
    const before = new Database(databasePath, { readonly: true });
    const ledger = before.query("SELECT * FROM __drizzle_migrations").all();
    before.close();
    expect(() => openDatabase({ dbPath: databasePath, repairPullRequestLinks: (db) => {
      db.exec("UPDATE thread_pull_requests SET repository = 'owner/repo' WHERE number = 1");
      throw new Error("repair failed");
    } })).toThrow(expect.objectContaining({ refusal: expect.objectContaining({ kind: "migration-failed" }) }));
    const after = new Database(databasePath, { readonly: true });
    try {
      expect(after.query("SELECT * FROM __drizzle_migrations").all()).toEqual(ledger);
      expect(after.query("SELECT repository, source, link_generation FROM thread_pull_requests ORDER BY number").all()).toEqual([
        { repository: null, source: null, link_generation: null }, { repository: null, source: null, link_generation: null },
      ]);
    } finally { after.close(); }
  });

  beforeEach(() => {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-migration-success-"));
    databasePath = NodePath.join(directory, "mcode.db");
    process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = NodePath.join(process.cwd(), "drizzle");
  });

  it("reports each pending migration, saving only an existing database, and no work on reopening", () => {
    const current = process.env.MCODE_DRIZZLE_MIGRATIONS_DIR ?? "";
    const journal = readJournal(current);
    const previous = NodePath.join(directory, "previous");
    const previousEntry = journal.entries.at(-2);
    if (!previousEntry) throw new Error("Expected at least two migration entries");
    copyMigrationsThrough(current, previous, previousEntry.tag);
    process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = previous;
    const fresh: StartupWork[] = [];
    openDatabase({ dbPath: databasePath, onWork: (work) => fresh.push(work) }).close(true);
    const total = journal.entries.length - 1;
    expect(fresh).toEqual([
      { kind: "working", stage: "applying", done: 0, total },
      ...Array.from({ length: total }, (_, index) => ({ kind: "working", stage: "applying", done: index + 1, total })),
      { kind: "working", stage: "checking", done: total, total }, { kind: "done" },
    ]);
    process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = current;
    const upgrade: StartupWork[] = [];
    openDatabase({ dbPath: databasePath, onWork: (work) => upgrade.push(work) }).close(true);
    expect(upgrade).toEqual([
      { kind: "working", stage: "saving", done: 0, total: 1 },
      { kind: "working", stage: "applying", done: 0, total: 1 },
      { kind: "working", stage: "applying", done: 1, total: 1 },
      { kind: "working", stage: "checking", done: 1, total: 1 }, { kind: "done" },
    ]);
    const unchanged: StartupWork[] = [];
    openDatabase({ dbPath: databasePath, onWork: (work) => unchanged.push(work) }).close(true);
    expect(unchanged).toEqual([{ kind: "no-work" }]);
  });

  it("reports a backup that cannot fit as itself and leaves the ledger as it was", () => {
    const current = process.env.MCODE_DRIZZLE_MIGRATIONS_DIR ?? "";
    const previousEntry = readJournal(current).entries.at(-2);
    if (!previousEntry) throw new Error("Expected at least two migration entries");
    const previous = NodePath.join(directory, "previous");
    copyMigrationsThrough(current, previous, previousEntry.tag);
    process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = previous;
    openDatabase({ dbPath: databasePath }).close(true);
    process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = current;
    const before = NodeFS.readFileSync(databasePath);

    expect(() => openDatabase({ dbPath: databasePath, migrationBackupSpace: { availableBytes: 0n, retainedGenerations: 5 } }))
      .toThrow(expect.objectContaining({ refusal: expect.objectContaining({ kind: "disk-full", databasePath }) }));
    expect(NodeFS.readFileSync(databasePath).equals(before)).toBe(true);
  });

  it("records the expand marker when upgrading the link-storage release", () => {
    const current = NodePath.join(process.cwd(), "drizzle");
    const previous = NodePath.join(directory, "through-link-storage");
    copyMigrationsThrough(current, previous, "0118_unknown_green_goblin");
    process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = previous;
    openDatabase({ dbPath: databasePath }).close(true);
    process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = current;
    const upgraded = openDatabase({ dbPath: databasePath });
    try {
      expect(upgraded.query("SELECT hash FROM __drizzle_migrations WHERE hash = ?")
        .get(migrationHash(current, "0119_pr_links_expand_settled")))
        .toEqual({ hash: migrationHash(current, "0119_pr_links_expand_settled") });
    } finally {
      upgraded.close(true);
    }
  });

  it("keeps old startup failures seen when upgrading through 0110", () => {
    const current = NodePath.join(process.cwd(), "drizzle");
    const previous = NodePath.join(directory, "drizzle-through-0109");
    copyMigrationsThrough(current, previous, "0109_demonic_devos");
    process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = previous;
    const old = openDatabase({ dbPath: databasePath });
    const updatedAt = "2026-09-02T12:00:00.000Z";
    try {
      old.prepare("INSERT INTO workspaces (id, name, path, provider_config) VALUES (?, ?, ?, ?)")
        .run("workspace-1", "Fixture", "/fixture", "{}");
      const insert = old.prepare(`INSERT INTO thread_startups
        (startup_id, workspace_id, kind, state, phase, steps_json, transcript_json, revision, updated_at)
        VALUES (?, 'workspace-1', 'direct', ?, 'agent', '[]', '[]', 1, ?)`);
      for (const state of ["failed", "interrupted", "running"]) insert.run(state, state, updatedAt);
    } finally {
      old.close(true);
    }
    process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = current;
    const upgraded = openDatabase({ dbPath: databasePath });
    try {
      expect(upgraded.query("SELECT state, failure_seen_at FROM thread_startups ORDER BY state").all()).toEqual([
        { state: "failed", failure_seen_at: updatedAt },
        { state: "interrupted", failure_seen_at: updatedAt },
        { state: "running", failure_seen_at: null },
      ]);
    } finally {
      upgraded.close(true);
    }
  });

  it("upgrades 0110 with thread-owned command awaits", () => {
    const current = process.env.MCODE_DRIZZLE_MIGRATIONS_DIR ?? "";
    const previous = NodePath.join(directory, "drizzle-through-0110");
    copyMigrationsThrough(current, previous, "0110_polite_gladiator");
    process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = previous;
    openDatabase({ dbPath: databasePath }).close(true);
    process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = current;

    const upgraded = openDatabase({ dbPath: databasePath });
    try {
      expectColumns(upgraded, "background_command_awaits", { present: ["thread_id", "tool_call_id", "awaited_at"] });
      expect(upgraded.query("PRAGMA table_info(background_command_awaits)").all()).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "thread_id", pk: 1 }),
        expect.objectContaining({ name: "tool_call_id", pk: 2 }),
      ]));
      expect(upgraded.query("PRAGMA foreign_key_list(background_command_awaits)").all()).toEqual([
        expect.objectContaining({ table: "threads", from: "thread_id", to: "id", on_delete: "CASCADE" }),
      ]);
    } finally {
      upgraded.close(true);
    }
  });

  it("reports whether bootstrap applied migrations", () => {
    const first: DatabaseLaunchObservations = { migrated: false, marks: [] };
    openDatabase({ dbPath: databasePath, launchTelemetry: first }).close(true);
    expect(first.migrated).toBe(true);
    expect(first.marks.map((mark) => mark.name)).toEqual([
      "migration plan read", "migrations applied", "schema patches applied", "ledger verified",
    ]);
    const current: DatabaseLaunchObservations = { migrated: false, marks: [] };
    openDatabase({ dbPath: databasePath, launchTelemetry: current }).close(true);
    expect(current.migrated).toBe(false);
    expect(current.marks.map((mark) => mark.name)).toEqual([
      "migration plan read", "schema patches applied",
    ]);
  });

  it("expands link identity while preserving older builds' delete-and-insert writes", () => {
    const current = NodePath.join(directory, "drizzle-expand-release");
    copyMigrationsThrough(NodePath.join(process.cwd(), "drizzle"), current, "0119_pr_links_expand_settled");
    const previous = NodePath.join(directory, "drizzle-through-0112");
    copyMigrationsThrough(current, previous, "0112_eminent_millenium_guard");
    const db = new Database(databasePath, { strict: true });
    try {
      migrate(drizzle(db), { migrationsFolder: migrationsFolderForDrizzle(previous) });
      db.query("INSERT INTO workspaces (id, name, path) VALUES ('ws', 'Workspace', '/fixture')").run();
      db.query("INSERT INTO threads (id, workspace_id, title, branch) VALUES ('thread', 'ws', 'Thread', 'main')").run();
      db.query("INSERT INTO thread_pull_requests (thread_id, number, state, url, observed_at) VALUES ('thread', 42, 'open', 'https://github.com/Owner/Repo/pull/42', 'now')").run();
      migrate(drizzle(db), { migrationsFolder: migrationsFolderForDrizzle(current) });
      expect(db.query("SELECT repository, link_generation, source FROM thread_pull_requests").all())
        .toEqual([{ repository: "owner/repo", link_generation: 1, source: null }]);
      expect(db.query("SELECT * FROM pull_request_link_cutover").all()).toEqual([]);
      expect(db.query("SELECT * FROM pull_request_watches").all()).toEqual([]);
      db.query("DELETE FROM thread_pull_requests WHERE thread_id = 'thread'").run();
      db.query("INSERT INTO thread_pull_requests (thread_id, number, state, observed_at) VALUES ('thread', 43, 'unresolved', 'later')").run();
      expect(db.query("SELECT number, repository, link_generation FROM thread_pull_requests").all())
        .toEqual([{ number: 43, repository: null, link_generation: null }]);
    } finally {
      db.close(true);
    }
  });

  it("adds nullable thread activity without a backfill", () => {
    const current = NodePath.join(process.cwd(), "drizzle");
    const previous = NodePath.join(directory, "drizzle-through-0099");
    copyMigrationsThrough(current, previous, "0099_quiet_master_chief");
    const db = new Database(databasePath, { strict: true });
    try {
      migrate(drizzle(db), { migrationsFolder: migrationsFolderForDrizzle(previous) });
      db.prepare("INSERT INTO workspaces (id, name, path) VALUES (?, ?, ?)").run("ws", "Workspace", "/fixture");
      db.prepare("INSERT INTO threads (id, workspace_id, title, branch) VALUES (?, ?, ?, ?)").run("thread", "ws", "Thread", "main");
      migrate(drizzle(db), { migrationsFolder: migrationsFolderForDrizzle(current) });
      expectColumns(db, "threads", { present: ["last_activity_at"] });
      expectColumns(db, "thread_pull_requests", { present: ["thread_id", "number", "state", "title", "url", "observed_at"] });
      expect(db.prepare("SELECT last_activity_at FROM threads WHERE id = ?").get("thread"))
        .toEqual({ last_activity_at: null });
    } finally {
      db.close(true);
    }
  });

  it("adds nullable merge completion preferences without changing existing threads", () => {
    const current = NodePath.join(process.cwd(), "drizzle");
    const previous = NodePath.join(directory, "drizzle-through-0101");
    copyMigrationsThrough(current, previous, "0102_flashy_randall_flagg");
    const db = new Database(databasePath, { strict: true });
    try {
      migrate(drizzle(db), { migrationsFolder: migrationsFolderForDrizzle(previous) });
      db.prepare("INSERT INTO workspaces (id, name, path) VALUES (?, ?, ?)").run("ws", "Workspace", "/fixture");
      db.prepare("INSERT INTO threads (id, workspace_id, title, branch) VALUES (?, ?, ?, ?)").run("thread", "ws", "Thread", "main");
      migrate(drizzle(db), { migrationsFolder: migrationsFolderForDrizzle(current) });
      expectColumns(db, "threads", { present: ["auto_complete_on_merge", "auto_complete_paused_at", "auto_complete_hold_pull_requests"] });
      expect(db.prepare("SELECT auto_complete_on_merge, auto_complete_paused_at, auto_complete_hold_pull_requests FROM threads WHERE id = ?").get("thread"))
        .toEqual({ auto_complete_on_merge: null, auto_complete_paused_at: null, auto_complete_hold_pull_requests: null });
    } finally {
      db.close(true);
    }
  });

  it("removes the obsolete Copilot selection without rebuilding or cascading thread history", () => {
    const current = NodePath.join(process.cwd(), "drizzle");
    const previous = NodePath.join(directory, "drizzle-through-0067");
    copyMigrationsThrough(current, previous, "0067_cooing_tomorrow_man");
    const db = new Database(databasePath, { strict: true });
    try {
      db.exec("PRAGMA foreign_keys = ON");
      migrate(drizzle(db), { migrationsFolder: migrationsFolderForDrizzle(previous) });
      db.prepare("INSERT INTO workspaces (id, name, path) VALUES (?, ?, ?)").run("copilot-workspace", "Copilot", "/fixture");
      const insert = db.prepare("INSERT INTO threads (id, workspace_id, title, branch, provider, copilot_agent, parent_thread_id) VALUES (?, ?, ?, ?, ?, ?, ?)");
      insert.run("copilot-parent", "copilot-workspace", "Parent", "main", "copilot", "old-native-agent", null);
      insert.run("copilot-child", "copilot-workspace", "Child", "main", "copilot", "old-native-agent", "copilot-parent");
      db.prepare("INSERT INTO messages (id, thread_id, role, content, sequence) VALUES (?, ?, ?, ?, ?)").run("copilot-message", "copilot-parent", "assistant", "Preserved history", 1);
      db.prepare("INSERT INTO tool_call_records (id, message_id, tool_name) VALUES (?, ?, ?)").run("copilot-tool", "copilot-message", "Read");
      migrate(drizzle(db), { migrationsFolder: migrationsFolderForDrizzle(current) });
      expectColumns(db, "threads", { absent: ["copilot_agent"] });
      expect(db.prepare("SELECT id, parent_thread_id FROM threads WHERE workspace_id = ? ORDER BY id").all("copilot-workspace")).toEqual([{ id: "copilot-child", parent_thread_id: "copilot-parent" }, { id: "copilot-parent", parent_thread_id: null }]);
      expect(db.prepare("SELECT content FROM messages WHERE id = ?").get("copilot-message")).toEqual({ content: "Preserved history" });
      expect(db.prepare("SELECT message_id FROM tool_call_records WHERE id = ?").get("copilot-tool")).toEqual({ message_id: "copilot-message" });
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(NodeFS.readFileSync(NodePath.join(current, "0068_tricky_morg.sql"), "utf8").trim()).toBe("ALTER TABLE `threads` DROP COLUMN `copilot_agent`;");
    } finally { db.close(true); }
  });

  it("backfills one provider session per thread that holds an SDK session, at the thread's latest message", () => {
    const current = NodePath.join(process.cwd(), "drizzle");
    const previous = NodePath.join(directory, "drizzle-through-0092");
    copyMigrationsThrough(current, previous, "0092_rich_outlaw_kid");
    const db = new Database(databasePath, { strict: true });
    try {
      db.exec("PRAGMA foreign_keys = ON");
      migrate(drizzle(db), { migrationsFolder: migrationsFolderForDrizzle(previous) });
      db.prepare("INSERT INTO workspaces (id, name, path) VALUES (?, ?, ?)").run("ws", "Workspace", "/fixture");
      const insertThread = db.prepare("INSERT INTO threads (id, workspace_id, title, branch, provider, sdk_session_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
      insertThread.run("with-history", "ws", "History", "main", "codex", "codex-native", "2026-01-02T00:00:00.000Z");
      insertThread.run("no-messages", "ws", "Empty", "main", "claude", "claude-native", "2026-01-03T00:00:00.000Z");
      insertThread.run("no-session", "ws", "Fresh", "main", "claude", null, "2026-01-04T00:00:00.000Z");
      const insertMessage = db.prepare("INSERT INTO messages (id, thread_id, role, content, sequence) VALUES (?, ?, 'user', 'x', ?)");
      insertMessage.run("h1", "with-history", 2);
      insertMessage.run("h2", "with-history", 7);
      insertMessage.run("n1", "no-session", 4);

      migrate(drizzle(db), { migrationsFolder: migrationsFolderForDrizzle(current) });

      expect(db.prepare("SELECT thread_id, provider_id, session_id, last_seen_sequence, updated_at FROM thread_provider_sessions ORDER BY thread_id").all()).toEqual([
        { thread_id: "no-messages", provider_id: "claude", session_id: "claude-native", last_seen_sequence: 0, updated_at: "2026-01-03T00:00:00.000Z" },
        { thread_id: "with-history", provider_id: "codex", session_id: "codex-native", last_seen_sequence: 7, updated_at: "2026-01-02T00:00:00.000Z" },
      ]);
      expect(db.prepare("SELECT sdk_session_id FROM threads WHERE id = ?").get("with-history")).toEqual({ sdk_session_id: "codex-native" });
    } finally { db.close(true); }
  });

  it("copies every thread's Fast value into fast_mode and keeps it current when an older build writes only codex_fast_mode", () => {
    const current = NodePath.join(process.cwd(), "drizzle");
    const previous = NodePath.join(directory, "drizzle-through-0097");
    copyMigrationsThrough(current, previous, "0097_parallel_madelyne_pryor");
    const db = new Database(databasePath, { strict: true });
    try {
      migrate(drizzle(db), { migrationsFolder: migrationsFolderForDrizzle(previous) });
      db.prepare("INSERT INTO workspaces (id, name, path) VALUES (?, ?, ?)").run("ws", "Workspace", "/fixture");
      const insertThread = db.prepare("INSERT INTO threads (id, workspace_id, title, branch, provider, codex_fast_mode) VALUES (?, ?, ?, ?, 'codex', ?)");
      insertThread.run("fast", "ws", "Fast", "main", 1);
      insertThread.run("standard", "ws", "Standard", "main", 0);
      insertThread.run("inherit", "ws", "Inherit", "main", null);

      migrate(drizzle(db), { migrationsFolder: migrationsFolderForDrizzle(current) });
      const fastModes = db.prepare("SELECT id, fast_mode, codex_fast_mode FROM threads ORDER BY id");
      expect(fastModes.all()).toEqual([
        { id: "fast", fast_mode: 1, codex_fast_mode: 1 },
        { id: "inherit", fast_mode: null, codex_fast_mode: null },
        { id: "standard", fast_mode: 0, codex_fast_mode: 0 },
      ]);

      // Writes shaped like a build that predates fast_mode.
      db.prepare("UPDATE threads SET codex_fast_mode = 0 WHERE id = 'fast'").run();
      db.prepare("UPDATE threads SET codex_fast_mode = NULL WHERE id = 'standard'").run();
      insertThread.run("older-build", "ws", "Older build", "main", 1);
      expect(fastModes.all()).toEqual([
        { id: "fast", fast_mode: 0, codex_fast_mode: 0 },
        { id: "inherit", fast_mode: null, codex_fast_mode: null },
        { id: "older-build", fast_mode: 1, codex_fast_mode: 1 },
        { id: "standard", fast_mode: null, codex_fast_mode: null },
      ]);

      // A newer build's insert that sets only fast_mode must keep it.
      db.prepare("INSERT INTO threads (id, workspace_id, title, branch, provider, fast_mode) VALUES ('newer-build', 'ws', 'Newer', 'main', 'claude', 1)").run();
      expect(db.prepare("SELECT fast_mode FROM threads WHERE id = 'newer-build'").get()).toEqual({ fast_mode: 1 });
    } finally { db.close(true); }
  });

  afterEach(() => {
    if (originalMigrationsDirectory === undefined) {
      delete process.env.MCODE_DRIZZLE_MIGRATIONS_DIR;
    } else {
      process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = originalMigrationsDirectory;
    }
    NodeFS.rmSync(directory, { recursive: true, force: true });
  });

  it("backfills legacy plans as ready agent versions and enforces per-thread version uniqueness", () => {
    const current = NodePath.join(process.cwd(), "drizzle");
    const previous = NodePath.join(directory, "drizzle-through-0070");
    copyMigrationsThrough(current, previous, "0070_lyrical_stellaris");
    const db = new Database(databasePath, { strict: true });
    const id = "00000000-0000-4000-8000-000000000071";
    const createdAt = "2026-10-01T00:00:00.000Z";
    const contentMd = "x".repeat(100_000);
    try {
      db.exec("PRAGMA foreign_keys = ON");
      migrate(drizzle(db), { migrationsFolder: migrationsFolderForDrizzle(previous) });
      db.prepare("INSERT INTO workspaces (id, name, path) VALUES (?, ?, ?)").run("plan-ws", "Plans", "/fixture");
      db.prepare("INSERT INTO threads (id, workspace_id, title, branch) VALUES (?, ?, ?, ?)").run("plan-thread", "plan-ws", "Plan", "main");
      db.prepare("INSERT INTO messages (id, thread_id, role, content, sequence) VALUES (?, ?, ?, ?, ?)").run("plan-message", "plan-thread", "assistant", "Summary", 1);
      db.prepare("INSERT INTO plans (id, thread_id, message_id, version, title, content_md, sections_json, change_summary, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, "plan-thread", "plan-message", 1, "Plan", contentMd, "[]", "old", "draft", createdAt);
      db.exec("PRAGMA foreign_keys = OFF");
      const insertLegacy = db.prepare("INSERT INTO plans (id, thread_id, message_id, version, title, content_md, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
      insertLegacy.run("accepted", "plan-thread", "plan-message", 1, "Accepted", "# Accepted", "accepted", createdAt);
      insertLegacy.run("superseded", "plan-thread", "plan-message", 1, "Superseded", "# Superseded", "superseded", createdAt);
      insertLegacy.run("orphan-message", "plan-thread", "deleted-message", 2, "Retained", "# Retained", "draft", createdAt);
      insertLegacy.run("orphan-thread", "deleted-thread", "deleted-message", 1, "Deleted", "# Deleted", "draft", createdAt);
      db.exec("PRAGMA foreign_keys = ON");
      migrate(drizzle(db), { migrationsFolder: migrationsFolderForDrizzle(current) });
      expect(db.prepare("SELECT * FROM plans WHERE id = ?").get(id)).toEqual({
        id, thread_id: "plan-thread", message_id: "plan-message", version: 1, title: "Plan", content_md: contentMd,
        author: "agent", provider_id: null, capture_source: "fence", base_version_id: null,
        revision: 0, native_plan_file_json: null, status: "ready", created_at: createdAt, updated_at: createdAt, accepted_at: null,
      });
      expect(() => db.prepare("INSERT INTO plans (id, thread_id, version, title, content_md, author, capture_source) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run("duplicate", "plan-thread", 1, "Duplicate", "", "user", "edit")).toThrow(/UNIQUE constraint failed: plans.thread_id, plans.version/);
      expect(db.prepare("SELECT id, version, status, message_id, author, revision FROM plans ORDER BY version").all()).toEqual([
        { id, version: 1, status: "ready", message_id: "plan-message", author: "agent", revision: 0 },
        { id: "accepted", version: 2, status: "accepted", message_id: "plan-message", author: "agent", revision: 0 },
        { id: "superseded", version: 3, status: "superseded", message_id: "plan-message", author: "agent", revision: 0 },
        { id: "orphan-message", version: 4, status: "ready", message_id: null, author: "agent", revision: 0 },
      ]);
      db.prepare("INSERT INTO plans (id, thread_id, message_id, version, title, content_md, author, capture_source) VALUES (?, ?, NULL, ?, ?, ?, ?, ?)")
        .run("draft", "plan-thread", 5, "Edited", "# Edited", "user", "edit");
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { db.close(true); }
  });

  it("adds plan comments without losing plans and cascades only their owning version or thread", () => {
    const current = NodePath.join(process.cwd(), "drizzle");
    const previous = NodePath.join(directory, "drizzle-through-0085");
    copyMigrationsThrough(current, previous, "0085_plan_implement_requests");
    const db = new Database(databasePath, { strict: true });
    try {
      db.exec("PRAGMA foreign_keys = ON");
      migrate(drizzle(db), { migrationsFolder: migrationsFolderForDrizzle(previous) });
      db.prepare("INSERT INTO workspaces (id, name, path) VALUES ('w', 'Plans', '/fixture')").run();
      db.prepare("INSERT INTO threads (id, workspace_id, title, branch) VALUES ('t', 'w', 'Plan', 'main')").run();
      db.prepare("INSERT INTO plans (id, thread_id, version, title, content_md, author, capture_source) VALUES ('p', 't', 1, 'Plan', '# Plan', 'agent', 'fence')").run();
      migrate(drizzle(db), { migrationsFolder: migrationsFolderForDrizzle(current) });
      expect(db.prepare("SELECT content_md FROM plans WHERE id = 'p'").get()).toEqual({ content_md: "# Plan" });
      const insert = db.prepare("INSERT INTO plan_comments (id, thread_id, version_id, body, anchor_json, status, sent_message_id) VALUES (?, ?, ?, 'Note', ?, 'open', 'compacted-message')");
      const anchor = JSON.stringify({ kind: "section", section: null, quote: "" });
      insert.run("c", "t", "p", anchor);
      expect(() => insert.run("bad-version", "t", "missing", anchor)).toThrow();
      expect(() => insert.run("bad-thread", "missing", "p", anchor)).toThrow();
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      db.prepare("DELETE FROM plans WHERE id = 'p'").run();
      expect(db.prepare("SELECT id FROM plan_comments").all()).toEqual([]);
      db.prepare("INSERT INTO plans (id, thread_id, version, title, content_md, author, capture_source) VALUES ('p2', 't', 2, 'Plan', '# Plan', 'agent', 'fence')").run();
      insert.run("c2", "t", "p2", anchor);
      db.prepare("DELETE FROM threads WHERE id = 't'").run();
      expect(db.prepare("SELECT id FROM plan_comments").all()).toEqual([]);
    } finally { db.close(true); }
  });

  it("keeps five generations and preserves public text identifiers", () => {
    const steps = NodePath.join(directory, "drizzle-steps");
    NodeFS.mkdirSync(NodePath.join(steps, "meta"), { recursive: true });
    const entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }> = [];
    const addMigration = (sql: string): void => {
      const idx = entries.length;
      const tag = `${String(idx).padStart(4, "0")}_step`;
      entries.push({ idx, version: "6", when: idx + 1, tag, breakpoints: true });
      NodeFS.writeFileSync(NodePath.join(steps, `${tag}.sql`), sql);
      NodeFS.writeFileSync(
        NodePath.join(steps, "meta", "_journal.json"),
        JSON.stringify({ version: "7", dialect: "sqlite", entries }),
      );
    };
    process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = steps;
    addMigration([
      "CREATE TABLE records (id TEXT PRIMARY KEY);",
      "--> statement-breakpoint",
      "INSERT INTO records (id) VALUES ('thread-public-id');",
    ].join("\n"));
    openDatabase({ dbPath: databasePath }).close(true);

    for (let generation = 1; generation <= 7; generation++) {
      addMigration(`CREATE TABLE generation_${generation} (id INTEGER);`);
      const upgradedDatabase = openDatabase({ dbPath: databasePath });
      expect(upgradedDatabase.prepare("SELECT id FROM records").get()).toEqual({
        id: "thread-public-id",
      });
      upgradedDatabase.close(true);
    }

    const generations = NodeFS.readdirSync(directory).filter(
      (name) => name.startsWith("mcode.db.bak-") && !name.endsWith("-wal"),
    );
    expect(generations).toHaveLength(5);
  });

  it("creates the automatic Setup lifecycle in one migration", () => {
    const migrationsDirectory = NodePath.join(directory, "drizzle-through-0044");
    copyMigrationsThrough(NodePath.join(process.cwd(), "drizzle"), migrationsDirectory, AUTOMATIC_SETUP_MIGRATION);
    const database = new Database(databasePath, { strict: true });
    try {
      migrate(drizzle(database), { migrationsFolder: migrationsFolderForDrizzle(migrationsDirectory) });
      expect(readJournal(NodePath.join(process.cwd(), "drizzle")).entries.filter(
        (entry) => entry.tag.startsWith("0044_"),
      )).toEqual([migrationEntry(NodePath.join(process.cwd(), "drizzle"), AUTOMATIC_SETUP_MIGRATION)]);
      expectColumns(database, "workspace_environment_automatic_setup_attempts", {
        present: ["launch_snapshot_json", "outcome", "exit_code", "output", "output_truncated"],
      });
      expectColumns(database, "workspace_environment_queued_turns", { present: ["dispatched_at"] });
      expect(database.prepare("SELECT created_at FROM __drizzle_migrations WHERE hash = ?").all(
        migrationHash(NodePath.join(process.cwd(), "drizzle"), AUTOMATIC_SETUP_MIGRATION),
      )).toEqual([{
        created_at: migrationEntry(NodePath.join(process.cwd(), "drizzle"), AUTOMATIC_SETUP_MIGRATION).when,
      }]);
    } finally {
      database.close(true);
    }
  });

  it("retires automatic Setup output columns in 0091", () => {
    const migrationsDirectory = NodePath.join(directory, "drizzle-through-0091");
    copyMigrationsThrough(NodePath.join(process.cwd(), "drizzle"), migrationsDirectory, AUTOMATIC_SETUP_RETIREMENT_MIGRATION);
    const database = new Database(databasePath, { strict: true });
    try {
      migrate(drizzle(database), { migrationsFolder: migrationsFolderForDrizzle(migrationsDirectory) });
      expectColumns(database, "workspace_environment_automatic_setup_attempts", {
        present: ["failed_action_id"],
        absent: ["launch_snapshot_json", "outcome", "exit_code", "output", "output_truncated"],
      });
    } finally {
      database.close(true);
    }
  });

  it("creates the retained Project Action slot table after automatic Setup migrations", () => {
    const migrationsDirectory = NodePath.join(directory, "drizzle-through-0047");
    copyMigrationsThrough(NodePath.join(process.cwd(), "drizzle"), migrationsDirectory, PROJECT_ACTION_RUNS_MIGRATION);
    const database = new Database(databasePath, { strict: true });
    try {
      migrate(drizzle(database), { migrationsFolder: migrationsFolderForDrizzle(migrationsDirectory) });
      expect(readJournal(NodePath.join(process.cwd(), "drizzle")).entries.filter(
        (entry) => entry.tag.startsWith("0047_"),
      )).toEqual([migrationEntry(NodePath.join(process.cwd(), "drizzle"), PROJECT_ACTION_RUNS_MIGRATION)]);
      expectColumns(database, "project_action_runs", {
        present: [
          "thread_id",
          "action_id",
          "workspace_id",
          "run_id",
          "revision",
          "terminal_session_id",
          "action_name",
          "status",
          "snapshot_json",
          "created_at",
          "started_at",
          "finished_at",
          "exit_code",
          "transcript",
          "transcript_truncated",
        ],
      });
      expect(database.prepare("PRAGMA index_list(project_action_runs)").all()).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "idx_project_action_runs_slot", unique: 1 }),
        expect.objectContaining({ name: "idx_project_action_runs_thread", unique: 0 }),
      ]));
      expect(database.prepare("SELECT created_at FROM __drizzle_migrations WHERE hash = ?").all(
        migrationHash(NodePath.join(process.cwd(), "drizzle"), PROJECT_ACTION_RUNS_MIGRATION),
      )).toEqual([{
        created_at: migrationEntry(NodePath.join(process.cwd(), "drizzle"), PROJECT_ACTION_RUNS_MIGRATION).when,
      }]);
    } finally {
      database.close(true);
    }
  });

  it("upgrades a production-shaped 0044 database without changing existing data", () => {
    const currentMigrationsDirectory = NodePath.join(process.cwd(), "drizzle");
    const previousMigrationsDirectory = NodePath.join(directory, "drizzle-through-0044");
    copyMigrationsThrough(
      currentMigrationsDirectory,
      previousMigrationsDirectory,
      AUTOMATIC_SETUP_MIGRATION,
    );

    const previousDatabase = new Database(databasePath, { strict: true });
    try {
      migrate(drizzle(previousDatabase), {
        migrationsFolder: migrationsFolderForDrizzle(previousMigrationsDirectory),
      });
      const timestamp = "2026-08-24T12:00:00.000Z";
      previousDatabase.prepare(
        "INSERT INTO workspaces (id, name, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).run("workspace-production", "Production", "C:/production", timestamp, timestamp);
      previousDatabase.prepare(
        "INSERT INTO threads (id, workspace_id, title, branch, provider, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        "thread-production",
        "workspace-production",
        "Existing thread",
        "main",
        "codex",
        "active",
        timestamp,
        timestamp,
      );
      previousDatabase.prepare(
        "INSERT INTO messages (id, thread_id, role, content, timestamp, sequence) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(
        "message-production",
        "thread-production",
        "assistant",
        "Existing production text",
        timestamp,
        1,
      );
    } finally {
      previousDatabase.close(true);
    }

    process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = currentMigrationsDirectory;
    const upgradedDatabase = openDatabase({ dbPath: databasePath });
    try {
      expect(upgradedDatabase.prepare(`
        SELECT id, thread_id, role, content, sequence
        FROM messages
        WHERE id = ?
      `).get("message-production")).toEqual({
        id: "message-production",
        thread_id: "thread-production",
        role: "assistant",
        content: "Existing production text",
        sequence: 1,
      });
      expectColumns(upgradedDatabase, "parent_assistant_text_checkpoints", {
        present: [
          "execution_id",
          "thread_id",
          "turn_id",
          "last_sequence",
          "retained_bytes",
          "retained_chunks",
          "updated_at",
        ],
      });
      expectColumns(upgradedDatabase, "parent_assistant_text_checkpoint_chunks", {
        present: [
          "execution_id",
          "first_sequence",
          "last_sequence",
          "text",
          "byte_length",
        ],
      });
      expect(upgradedDatabase.prepare(
        "PRAGMA foreign_key_list(parent_assistant_text_checkpoint_chunks)",
      ).all()).toEqual([
        expect.objectContaining({
          table: "parent_assistant_text_checkpoints",
          from: "execution_id",
          to: "execution_id",
          on_delete: "CASCADE",
        }),
      ]);
      const migration = migrationEntry(
        currentMigrationsDirectory,
        ASSISTANT_TEXT_CHECKPOINT_MIGRATION,
      );
      expect(upgradedDatabase.prepare(
        "SELECT created_at FROM __drizzle_migrations WHERE hash = ?",
      ).all(migrationHash(currentMigrationsDirectory, ASSISTANT_TEXT_CHECKPOINT_MIGRATION))).toEqual([
        { created_at: migration.when },
      ]);
    } finally {
      upgradedDatabase.close(true);
    }

    const reopenedDatabase = openDatabase({ dbPath: databasePath });
    try {
      expect(reopenedDatabase.prepare(
        "SELECT COUNT(*) AS count FROM __drizzle_migrations WHERE hash = ?",
      ).get(migrationHash(currentMigrationsDirectory, ASSISTANT_TEXT_CHECKPOINT_MIGRATION))).toEqual({
        count: 1,
      });
      expect(reopenedDatabase.prepare(
        "SELECT content FROM messages WHERE id = ?",
      ).get("message-production")).toEqual({ content: "Existing production text" });
    } finally {
      reopenedDatabase.close(true);
    }
  });

  it("upgrades the queued Turn table with durable FIFO positions and a non-unique per-Thread index", () => {
    const currentMigrationsDirectory = NodePath.join(process.cwd(), "drizzle");
    const previousMigrationsDirectory = NodePath.join(directory, "drizzle-through-0045");
    copyMigrationsThrough(
      currentMigrationsDirectory,
      previousMigrationsDirectory,
      ASSISTANT_TEXT_CHECKPOINT_MIGRATION,
    );

    const previousDatabase = new Database(databasePath, { strict: true });
    try {
      migrate(drizzle(previousDatabase), {
        migrationsFolder: migrationsFolderForDrizzle(previousMigrationsDirectory),
      });
      const timestamp = "2026-08-24T12:00:00.000Z";
      previousDatabase.prepare(
        "INSERT INTO workspaces (id, name, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).run("workspace-queued", "Queued", "C:/queued", timestamp, timestamp);
      previousDatabase.prepare(
        "INSERT INTO threads (id, workspace_id, title, branch, provider, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("thread-queued", "workspace-queued", "Queued", "main", "codex", "active", timestamp, timestamp);
      previousDatabase.prepare(
        "INSERT INTO messages (id, thread_id, role, content, timestamp, sequence) VALUES (?, ?, ?, ?, ?, ?)",
      ).run("message-queued-1", "thread-queued", "user", "First blocked Turn", timestamp, 1);
      previousDatabase.prepare(
        "INSERT INTO workspace_environment_queued_turns (id, thread_id, message_id, state, submission_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run("queued-1", "thread-queued", "message-queued-1", "queued", "{}", timestamp);
    } finally {
      previousDatabase.close(true);
    }

    process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = currentMigrationsDirectory;
    const upgradedDatabase = openDatabase({ dbPath: databasePath });
    try {
      upgradedDatabase.prepare(
        "INSERT INTO messages (id, thread_id, role, content, timestamp, sequence) VALUES (?, ?, ?, ?, ?, ?)",
      ).run("message-queued-2", "thread-queued", "user", "Second blocked Turn", "2026-08-24T12:00:01.000Z", 2);
      expect(() => upgradedDatabase.prepare(
        "INSERT INTO workspace_environment_queued_turns (id, thread_id, message_id, queue_position, state, submission_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run("queued-2", "thread-queued", "message-queued-2", 2, "queued", "{}", "2026-08-24T12:00:00.000Z")).not.toThrow();
      expect(upgradedDatabase.prepare(
        "SELECT id, message_id, queue_position FROM workspace_environment_queued_turns WHERE thread_id = ? ORDER BY queue_position",
      ).all("thread-queued")).toEqual([
        { id: "queued-1", message_id: "message-queued-1", queue_position: 1 },
        { id: "queued-2", message_id: "message-queued-2", queue_position: 2 },
      ]);
      expectColumns(upgradedDatabase, "workspace_environment_queued_turns", { present: ["queue_position"] });
      expect(upgradedDatabase.prepare("PRAGMA index_list(workspace_environment_queued_turns)").all()).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "idx_workspace_environment_queued_turns_thread_state_position", unique: 0 }),
      ]));
      expect(upgradedDatabase.prepare(
        "SELECT created_at FROM __drizzle_migrations WHERE hash = ?",
      ).all(migrationHash(currentMigrationsDirectory, QUEUED_TURNS_FIFO_MIGRATION))).toEqual([{
        created_at: migrationEntry(currentMigrationsDirectory, QUEUED_TURNS_FIFO_MIGRATION).when,
      }]);
    } finally {
      upgradedDatabase.close(true);
    }
  });

  it("upgrades a 0041 database that the legacy fallback already patched", () => {
    const currentMigrationsDirectory = NodePath.join(process.cwd(), "drizzle");
    const previousMigrationsDirectory = NodePath.join(directory, "drizzle-through-0041");
    copyMigrationsThrough(
      currentMigrationsDirectory,
      previousMigrationsDirectory,
      MIGRATIONS_THROUGH_0041,
    );

    process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = previousMigrationsDirectory;
    const previousDatabase = openDatabase({ dbPath: databasePath });
    try {
      expectColumns(previousDatabase, "tool_call_records", { present: ["subagent_identity_key"] });
      expect(previousDatabase.prepare(
        "SELECT MAX(created_at) AS created_at FROM __drizzle_migrations",
      ).get()).toEqual({
        created_at: migrationEntry(previousMigrationsDirectory, MIGRATIONS_THROUGH_0041).when,
      });
    } finally {
      previousDatabase.close(true);
    }

    const stagedDatabase = openDatabase({ dbPath: databasePath });
    stagedDatabase.close(true);

    process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = currentMigrationsDirectory;
    const upgradedDatabase = openDatabase({ dbPath: databasePath });
    try {
      const identityMigration = migrationEntry(
        currentMigrationsDirectory,
        SUBAGENT_IDENTITY_MIGRATION,
      );
      const identityMigrationRows = upgradedDatabase
        .prepare("SELECT created_at FROM __drizzle_migrations WHERE hash = ?")
        .all(migrationHash(currentMigrationsDirectory, SUBAGENT_IDENTITY_MIGRATION));
      expect(identityMigrationRows).toEqual([{ created_at: identityMigration.when }]);
      expectColumns(upgradedDatabase, "messages", { present: ["outcome", "outcome_execution_id"] });
      const outcomeMigrationRows = upgradedDatabase
        .prepare("SELECT created_at FROM __drizzle_migrations WHERE hash = ?")
        .all(migrationHash(currentMigrationsDirectory, MESSAGE_OUTCOME_MIGRATION));
      expect(outcomeMigrationRows).toEqual([{
        created_at: migrationEntry(currentMigrationsDirectory, MESSAGE_OUTCOME_MIGRATION).when,
      }]);
    } finally {
      upgradedDatabase.close(true);
    }
  });

  it("upgrades an unpatched 0041 database", () => {
    const currentMigrationsDirectory = NodePath.join(process.cwd(), "drizzle");
    const previousMigrationsDirectory = NodePath.join(directory, "drizzle-through-0041");
    copyMigrationsThrough(
      currentMigrationsDirectory,
      previousMigrationsDirectory,
      MIGRATIONS_THROUGH_0041,
    );

    const previousDatabase = new Database(databasePath, { strict: true });
    try {
      migrate(drizzle(previousDatabase), {
        migrationsFolder: migrationsFolderForDrizzle(previousMigrationsDirectory),
      });
      expectColumns(previousDatabase, "tool_call_records", { absent: ["subagent_identity_key"] });
      expect(previousDatabase.prepare(
        "SELECT MAX(created_at) AS created_at FROM __drizzle_migrations",
      ).get()).toEqual({
        created_at: migrationEntry(previousMigrationsDirectory, MIGRATIONS_THROUGH_0041).when,
      });
    } finally {
      previousDatabase.close(true);
    }

    const upgradedDatabase = openDatabase({ dbPath: databasePath });
    try {
      const identityMigration = migrationEntry(
        currentMigrationsDirectory,
        SUBAGENT_IDENTITY_MIGRATION,
      );
      const identityMigrationRows = upgradedDatabase
        .prepare("SELECT created_at FROM __drizzle_migrations WHERE hash = ?")
        .all(migrationHash(currentMigrationsDirectory, SUBAGENT_IDENTITY_MIGRATION));
      expect(identityMigrationRows).toEqual([{ created_at: identityMigration.when }]);
      expectColumns(upgradedDatabase, "tool_call_records", { present: ["subagent_identity_key"] });
      expectColumns(upgradedDatabase, "messages", { present: ["outcome", "outcome_execution_id"] });
      const outcomeMigrationRows = upgradedDatabase
        .prepare("SELECT created_at FROM __drizzle_migrations WHERE hash = ?")
        .all(migrationHash(currentMigrationsDirectory, MESSAGE_OUTCOME_MIGRATION));
      expect(outcomeMigrationRows).toEqual([{
        created_at: migrationEntry(currentMigrationsDirectory, MESSAGE_OUTCOME_MIGRATION).when,
      }]);
    } finally {
      upgradedDatabase.close(true);
    }
  });

  it("removes generated orphaned Codex children without deleting genuine roots", () => {
    const currentMigrationsDirectory = NodePath.join(process.cwd(), "drizzle");
    const previousMigrationsDirectory = NodePath.join(directory, "drizzle-through-0054");
    copyMigrationsThrough(
      currentMigrationsDirectory,
      previousMigrationsDirectory,
      PREVIOUS_MIGRATION,
    );
    const orphanedRootId = "thread:codex-child:orphaned-root";
    const nestedChildId = "thread:codex-child:orphaned-nested";
    const genuineRootId = "thread:genuine-root";

    process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = previousMigrationsDirectory;
    const previousDatabase = openDatabase({ dbPath: databasePath });
    try {
      const timestamp = "2026-09-03T10:00:00.000Z";
      previousDatabase.prepare(
        "INSERT INTO workspaces (id, name, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).run("workspace-codex-repair", "Codex repair", "C:/codex-repair", timestamp, timestamp);
      const insertThread = previousDatabase.prepare(
        "INSERT INTO threads (id, workspace_id, title, branch, provider, status, created_at, updated_at) VALUES (?, ?, ?, 'main', 'codex', 'active', ?, ?)",
      );
      insertThread.run(orphanedRootId, "workspace-codex-repair", "Sub-agent", timestamp, timestamp);
      insertThread.run(nestedChildId, "workspace-codex-repair", "Sub-agent", timestamp, timestamp);
      insertThread.run(genuineRootId, "workspace-codex-repair", "Sub-agent", timestamp, timestamp);
      previousDatabase.prepare("UPDATE threads SET parent_thread_id = ? WHERE id = ?")
        .run(orphanedRootId, nestedChildId);
      const insertCanonicalThread = previousDatabase.prepare(`
        INSERT INTO canonical_agent_threads (
          id, workspace_id, parent_thread_id, root_thread_id, owning_parent_thread_id,
          provider_id, provider_identities_json, activity_state, conversation_revision,
          roster_revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'codex', '[]', 'Idle', 1, 0, ?, ?)
      `);
      insertCanonicalThread.run(
        orphanedRootId,
        "workspace-codex-repair",
        null,
        orphanedRootId,
        null,
        timestamp,
        timestamp,
      );
      insertCanonicalThread.run(
        nestedChildId,
        "workspace-codex-repair",
        orphanedRootId,
        orphanedRootId,
        orphanedRootId,
        timestamp,
        timestamp,
      );
      insertCanonicalThread.run(
        genuineRootId,
        "workspace-codex-repair",
        null,
        genuineRootId,
        null,
        timestamp,
        timestamp,
      );
      previousDatabase.prepare(`
        INSERT INTO canonical_agent_turns (
          id, thread_id, execution_id, status, trigger_json, permission_mode,
          provider_identities_json, started_at, ended_at, created_at, updated_at
        ) VALUES ('orphaned-child-turn', ?, 'orphaned-child-execution', 'Completed', '{"kind":"child"}', 'full', '[]', ?, ?, ?, ?)
      `).run(nestedChildId, timestamp, timestamp, timestamp, timestamp);
      previousDatabase.prepare(`
        INSERT INTO canonical_agent_items (
          id, thread_id, turn_id, kind, provider_identities_json, payload_json, created_at, updated_at
        ) VALUES ('orphaned-child-item', ?, 'orphaned-child-turn', 'message', '[]', '{"projection":"message"}', ?, ?)
      `).run(nestedChildId, timestamp, timestamp);
    } finally {
      previousDatabase.close(true);
    }

    process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = currentMigrationsDirectory;
    const upgradedDatabase = openDatabase({ dbPath: databasePath });
    try {
      expect(upgradedDatabase.prepare(
        "SELECT id FROM threads WHERE id IN (?, ?, ?) ORDER BY id",
      ).all(orphanedRootId, nestedChildId, genuineRootId)).toEqual([{ id: genuineRootId }]);
      expect(upgradedDatabase.prepare(
        "SELECT id FROM canonical_agent_threads WHERE id IN (?, ?, ?) ORDER BY id",
      ).all(orphanedRootId, nestedChildId, genuineRootId)).toEqual([{ id: genuineRootId }]);
      expect(upgradedDatabase.prepare("SELECT COUNT(*) AS count FROM canonical_agent_turns WHERE id = 'orphaned-child-turn'").get())
        .toEqual({ count: 0 });
      expect(upgradedDatabase.prepare("SELECT COUNT(*) AS count FROM canonical_agent_items WHERE id = 'orphaned-child-item'").get())
        .toEqual({ count: 0 });
      expect(upgradedDatabase.prepare(
        "SELECT created_at FROM __drizzle_migrations WHERE hash = ?",
      ).all(migrationHash(currentMigrationsDirectory, CODEX_CHILD_ORPHAN_REPAIR_MIGRATION))).toEqual([{
        created_at: migrationEntry(
          currentMigrationsDirectory,
          CODEX_CHILD_ORPHAN_REPAIR_MIGRATION,
        ).when,
      }]);
    } finally {
      upgradedDatabase.close(true);
    }
  });

  it("adds notice metadata and the session lookup index", () => {
    const currentMigrationsDirectory = NodePath.join(process.cwd(), "drizzle");
    const previousMigrationsDirectory = NodePath.join(directory, "drizzle-through-0057");
    const noticeMigrationsDirectory = NodePath.join(directory, "drizzle-through-0058");
    copyMigrationsThrough(currentMigrationsDirectory, noticeMigrationsDirectory, SYSTEM_NOTICE_SESSION_MIGRATION);
    copyMigrationsThrough(
      currentMigrationsDirectory,
      previousMigrationsDirectory,
      TURN_DIFF_MIGRATION,
    );

    const previousDatabase = new Database(databasePath, { strict: true });
    try {
      migrate(drizzle(previousDatabase), {
        migrationsFolder: migrationsFolderForDrizzle(previousMigrationsDirectory),
      });
    } finally {
      previousDatabase.close(true);
    }

    const upgradedDatabase = new Database(databasePath, { strict: true });
    try {
      migrate(drizzle(upgradedDatabase), { migrationsFolder: migrationsFolderForDrizzle(noticeMigrationsDirectory) });
      expectColumns(upgradedDatabase, "messages", { present: ["system_notice"] });
      expectColumns(upgradedDatabase, "threads", { present: ["current_notice_session_id"] });
      expect(upgradedDatabase.prepare("PRAGMA index_list(messages)").all()).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "idx_messages_notice_session_sequence", unique: 0 }),
      ]));
      expect(upgradedDatabase.prepare(
        "SELECT created_at FROM __drizzle_migrations WHERE hash = ?",
      ).all(migrationHash(currentMigrationsDirectory, SYSTEM_NOTICE_SESSION_MIGRATION))).toEqual([{
        created_at: migrationEntry(currentMigrationsDirectory, SYSTEM_NOTICE_SESSION_MIGRATION).when,
      }]);
    } finally {
      upgradedDatabase.close(true);
    }
  });
});
