import { describe, expect, it } from "vitest";
import { initialLaunchFix, launchFailureClipboardText, launchFailureFacts } from "../launch.js";

describe("launch failure facts", () => {
  it("shows a failed migration's SQLite message and copies its backup location", () => {
    const failure = {
      kind: "refused",
      refusal: { kind: "migration-failed", databasePath: "/data/mcode.db", sqliteMessage: "UNIQUE constraint failed: t.a", backupPath: "/data/mcode.db.bak-1" },
    } as const;
    expect(launchFailureFacts(failure)).toEqual({ error: "UNIQUE constraint failed: t.a", backupPath: "/data/mcode.db.bak-1" });
    expect(launchFailureClipboardText(failure)).toBe("UNIQUE constraint failed: t.a\nBackup: /data/mcode.db.bak-1");
  });

  it("shows what ran out when the disk is full", () => {
    const failure = { kind: "refused", refusal: { kind: "disk-full", databasePath: "/data/mcode.db", detail: "SQLITE_FULL: database or disk is full" } } as const;
    expect(launchFailureFacts(failure)).toEqual({ error: "SQLITE_FULL: database or disk is full", backupPath: null });
  });

  it("explains newer data without the advice to update, because the card offers to install", () => {
    const failure = { kind: "refused", refusal: { kind: "database-newer", databasePath: "/data/mcode.db", raisedBy: "0118_x" } } as const;
    expect(launchFailureFacts(failure).error).toBe(
      "This version of Mcode will not open this data (/data/mcode.db): a newer version of Mcode changed it in a way this version cannot read (change 0118_x).",
    );
  });

  it("explains other refusals in full and copies no backup line when there is none", () => {
    const failure = { kind: "refused", refusal: { kind: "database-busy", databasePath: "/data/mcode.db" } } as const;
    expect(launchFailureFacts(failure).backupPath).toBeNull();
    expect(launchFailureClipboardText(failure)).toContain("/data/mcode.db");
    expect(launchFailureClipboardText({ kind: "unexpected", message: "Server exited with code 1" })).toBe("Server exited with code 1");
  });
});

describe("initial launch fix", () => {
  it("looks for a newer version after a failed migration and offers the latest for data a newer version wrote", () => {
    const migrationFailed = { kind: "migration-failed", databasePath: "/data/mcode.db", sqliteMessage: "boom", backupPath: "/data/mcode.db.bak-1" } as const;
    expect(initialLaunchFix({ kind: "refused", refusal: migrationFailed })).toEqual({ kind: "checking" });
    expect(initialLaunchFix({ kind: "refused", refusal: { kind: "database-newer", databasePath: "/data/mcode.db", raisedBy: "0118_x" } })).toEqual({ kind: "latest" });
  });

  it("offers no newer version when starting again or reporting the problem is the way out", () => {
    expect(initialLaunchFix({ kind: "refused", refusal: { kind: "database-busy", databasePath: "/data/mcode.db" } })).toBeNull();
    expect(initialLaunchFix({ kind: "refused", refusal: { kind: "database-unreadable", databasePath: "/data/mcode.db", detail: "not a database" } })).toBeNull();
    expect(initialLaunchFix({ kind: "unexpected", message: "Server exited with code 1" })).toBeNull();
  });
});
