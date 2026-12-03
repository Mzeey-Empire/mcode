import { describe, expect, it } from "vitest";
import { launchFailureClipboardText, launchFailureFacts } from "../launch.js";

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

  it("explains other refusals in full and copies no backup line when there is none", () => {
    const failure = { kind: "refused", refusal: { kind: "database-busy", databasePath: "/data/mcode.db" } } as const;
    expect(launchFailureFacts(failure).backupPath).toBeNull();
    expect(launchFailureClipboardText(failure)).toContain("/data/mcode.db");
    expect(launchFailureClipboardText({ kind: "unexpected", message: "Server exited with code 1" })).toBe("Server exited with code 1");
  });
});
