import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openDatabase } from "../database.js";
import { DatabaseStartupRefusal } from "../startup-refusal.js";

describe("database migration recovery", () => {
  let directory: string;
  let databasePath: string;
  let migrationsDirectory: string;
  const originalMigrationsDirectory = process.env.MCODE_DRIZZLE_MIGRATIONS_DIR;

  beforeEach(() => {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-migration-recovery-"));
    databasePath = NodePath.join(directory, "mcode.db");
    migrationsDirectory = NodePath.join(directory, "drizzle");
    NodeFS.mkdirSync(NodePath.join(migrationsDirectory, "meta"), { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (originalMigrationsDirectory === undefined) {
      delete process.env.MCODE_DRIZZLE_MIGRATIONS_DIR;
    } else {
      process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = originalMigrationsDirectory;
    }
    NodeFS.rmSync(directory, { recursive: true, force: true });
  });

  function writeMigrations(entries: Array<{ tag: string; when: number; sql: string }>): void {
    NodeFS.writeFileSync(
      NodePath.join(migrationsDirectory, "meta", "_journal.json"),
      JSON.stringify({
        version: "7",
        dialect: "sqlite",
        entries: entries.map((entry, idx) => ({ idx, version: "6", when: entry.when, tag: entry.tag, breakpoints: true })),
      }),
    );
    for (const entry of entries) NodeFS.writeFileSync(NodePath.join(migrationsDirectory, `${entry.tag}.sql`), entry.sql);
  }

  it("preserves the disk-full refusal when removing the rolled-back backup fails", () => {
    process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = migrationsDirectory;
    const earlier = { tag: "0000_records", when: 1, sql: "CREATE TABLE records (body TEXT);\n--> statement-breakpoint\nINSERT INTO records VALUES ('preserved');" };
    writeMigrations([earlier]);
    openDatabase({ dbPath: databasePath }).close(true);
    writeMigrations([earlier, { tag: "0001_growth", when: 2, sql: "CREATE TABLE added (body BLOB);\n--> statement-breakpoint\nINSERT INTO added VALUES (zeroblob(1048576));" }]);

    expect(() => openDatabase({ dbPath: databasePath, maxPageCount: 20, onWork: (work) => {
      if (work.kind !== "working" || work.stage !== "applying" || work.done !== 0) return;
      const backup = NodeFS.readdirSync(directory).find((name) => name.startsWith("mcode.db.bak-"));
      if (!backup) throw new Error("Expected a migration backup");
      const backupPath = NodePath.join(directory, backup);
      NodeFS.rmSync(backupPath);
      NodeFS.mkdirSync(backupPath);
      NodeFS.writeFileSync(NodePath.join(backupPath, "locked"), "cannot remove as a file");
    } })).toThrow(
      expect.objectContaining({ refusal: expect.objectContaining({ kind: "disk-full", databasePath }) }),
    );
    vi.restoreAllMocks();
    const survivor = new Database(databasePath, { readonly: true });
    expect(survivor.query("SELECT body FROM records").all()).toEqual([{ body: "preserved" }]);
    expect(survivor.query("SELECT name FROM sqlite_master WHERE name = 'added'").get()).toBeNull();
    survivor.close(true);
  });

  it.each(["preflight", "copy", "migration", "dev-file"])("refuses %s exhaustion without changing data, then succeeds with space", (stage) => {
    const earlier = { tag: "0000_records", when: 1, sql: "CREATE TABLE records (body TEXT);\n--> statement-breakpoint\nINSERT INTO records VALUES ('preserved');" };
    process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = migrationsDirectory;
    writeMigrations([earlier]);
    const initial = openDatabase({ dbPath: databasePath });
    const ledger = initial.query("SELECT * FROM __drizzle_migrations").all();
    initial.close(true);
    const olderBackup = `${databasePath}.bak-older`;
    NodeFS.copyFileSync(databasePath, olderBackup);
    writeMigrations([earlier, { tag: "0001_growth", when: 2,
      sql: "CREATE TABLE added (body BLOB);\n--> statement-breakpoint\nINSERT INTO added VALUES (zeroblob(1048576));" }]);

    const spaceFile = NodePath.join(directory, "space.txt");
    if (stage === "dev-file") {
      NodeFS.writeFileSync(spaceFile, "0");
      vi.stubEnv("MCODE_DEV_DISK_SPACE_FILE", spaceFile);
    }
    if (stage === "copy") {
      // VACUUM INTO writes a separate database, so the source's max_page_count cannot force its output to fill.
      const limited = new Database(":memory:");
      limited.run("PRAGMA max_page_count = 1");
      let full: unknown;
      try { limited.run("CREATE TABLE too_big (body BLOB)"); } catch (error) { full = error; }
      limited.close(true);
      expect(full).toMatchObject({ code: "SQLITE_FULL" });
      const run = Database.prototype.run;
      vi.spyOn(Database.prototype, "run").mockImplementation(function (sql, ...args) {
        if (sql === "VACUUM INTO ?") {
          const destination = args[0];
          if (!Array.isArray(destination) || typeof destination[0] !== "string") throw new Error("Expected backup path");
          NodeFS.writeFileSync(destination[0], "partial");
          throw full;
        }
        return run.call(this, sql, ...args);
      });
    }
    expect(() => openDatabase({ dbPath: databasePath,
      ...(stage === "preflight" ? { migrationBackupSpace: { availableBytes: 0n, retainedGenerations: 5 } } : {}),
      ...(stage === "migration" ? { maxPageCount: 20 } : {}),
    })).toThrow(expect.objectContaining({ refusal: expect.objectContaining({ kind: "disk-full", databasePath,
      detail: stage === "preflight" || stage === "dev-file" ? expect.stringMatching(/Saving a copy.*free.*0 bytes/) : "SQLITE_FULL: database or disk is full",
    }) }));
    vi.restoreAllMocks();
    expect(NodeFS.readdirSync(directory).filter((name) => name.startsWith("mcode.db.bak-"))).toEqual(["mcode.db.bak-older"]);
    const survivor = new Database(databasePath, { readonly: true });
    expect(survivor.query("SELECT body FROM records").all()).toEqual([{ body: "preserved" }]);
    expect(survivor.query("SELECT name FROM sqlite_master WHERE name = 'added'").get()).toBeNull();
    expect(survivor.query("SELECT * FROM __drizzle_migrations").all()).toEqual(ledger);
    expect(survivor.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    survivor.close(true);
    if (stage === "dev-file") NodeFS.unlinkSync(spaceFile);
    const retried = openDatabase({ dbPath: databasePath });
    expect(retried.query("SELECT length(body) AS bytes FROM added").get()).toEqual({ bytes: 1048576 });
    expect(retried.query("SELECT COUNT(*) AS count FROM __drizzle_migrations").get()).toEqual({ count: 2 });
    retried.close(true);
    expect(NodeFS.existsSync(olderBackup)).toBe(true);
  });

  it("leaves a usable WAL database at its pre-failure ledger and keeps a readable backup", () => {
    const earlier = {
      tag: "0000_records",
      when: 1,
      sql: [
        "CREATE TABLE records (id TEXT PRIMARY KEY, body TEXT NOT NULL);",
        "--> statement-breakpoint",
        "INSERT INTO records (id, body) VALUES ('thread-public-id', 'preserved body');",
      ].join("\n"),
    };
    process.env.MCODE_DRIZZLE_MIGRATIONS_DIR = migrationsDirectory;
    writeMigrations([earlier]);
    openDatabase({ dbPath: databasePath }).close(true);
    expect(NodeFS.readdirSync(directory).some((name) => name.startsWith("mcode.db.bak-"))).toBe(false);

    writeMigrations([
      earlier,
      {
        tag: "0001_broken",
        when: 2,
        sql: ["CREATE TABLE partially_migrated (id INTEGER);", "--> statement-breakpoint", "SELECT FROM;"].join("\n"),
      },
    ]);

    let failure: unknown;
    try {
      openDatabase({ dbPath: databasePath });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(DatabaseStartupRefusal);
    expect(failure).toMatchObject({ refusal: { kind: "migration-failed", databasePath, backupPath: expect.any(String) } });
    expect(failure).not.toHaveProperty("refusal.restored");
    expect(NodeFS.existsSync(`${databasePath}-shm`)).toBe(false);

    const survivor = new Database(databasePath, { readonly: true, strict: true });
    expect(survivor.query("SELECT id, body FROM records").get()).toEqual({
      id: "thread-public-id",
      body: "preserved body",
    });
    expect(survivor.query("SELECT name FROM sqlite_master WHERE name = 'partially_migrated'").get()).toBeNull();
    survivor.close(true);
    const backupPath = (failure as DatabaseStartupRefusal).refusal;
    if (backupPath.kind !== "migration-failed" || backupPath.backupPath === null) throw new Error("expected a backup path");
    const backup = new Database(backupPath.backupPath, { readonly: true, strict: true });
    expect(backup.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(backup.query("SELECT body FROM records").get()).toEqual({ body: "preserved body" });
    backup.close(true);
  });
});
