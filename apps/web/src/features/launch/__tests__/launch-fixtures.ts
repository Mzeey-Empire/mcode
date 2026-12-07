import type { LaunchFailure, LaunchFix, LaunchState } from "@mcode/contracts/launch";
import type { StartupRefusal } from "@mcode/contracts/startup-failure";
import { vi } from "vitest";
import type { FailureControls } from "../LaunchFailure";

/** A failure card's desktop controls that record their calls and succeed. */
export function createControls(overrides: Partial<FailureControls> = {}) {
  return {
    animatesResize: false,
    quit: vi.fn<FailureControls["quit"]>(() => Promise.resolve()),
    copyDetails: vi.fn<FailureControls["copyDetails"]>(() => Promise.resolve()),
    openDataFolder: vi.fn<FailureControls["openDataFolder"]>(() => Promise.resolve()),
    retry: vi.fn<FailureControls["retry"]>(() => Promise.resolve()),
    installUpdate: vi.fn<FailureControls["installUpdate"]>(() => Promise.resolve()),
    ...overrides,
  } satisfies FailureControls;
}

export const DATABASE_PATH = "C:\\Users\\alex\\.mcode\\mcode.db";
export const BACKUP_PATH = "C:\\Users\\alex\\.mcode\\mcode.db.bak-2026-12-03T10-41-07";
export const SQLITE_MESSAGE = "UNIQUE constraint failed: thread_pr_links.thread_id, thread_pr_links.pr_number";

/** One refusal of every kind, keyed by kind, so a test can walk them all. */
export const REFUSALS = {
  "database-newer": { kind: "database-newer", databasePath: DATABASE_PATH, raisedBy: "0118_drop_copilot_agent" },
  "database-busy": { kind: "database-busy", databasePath: DATABASE_PATH },
  "disk-full": { kind: "disk-full", databasePath: DATABASE_PATH, detail: "SQLITE_FULL: database or disk is full" },
  "database-unreadable": { kind: "database-unreadable", databasePath: DATABASE_PATH, detail: "file is not a database" },
  "database-unknown-history": { kind: "database-unknown-history", databasePath: DATABASE_PATH, detail: "no ledger" },
  "migration-mismatch": { kind: "migration-mismatch", databasePath: DATABASE_PATH, tag: "0042_add_thread_pr_links" },
  "ledger-damaged": { kind: "ledger-damaged", databasePath: DATABASE_PATH, tags: ["0041_x"] },
  "migration-failed": { kind: "migration-failed", databasePath: DATABASE_PATH, sqliteMessage: SQLITE_MESSAGE, backupPath: BACKUP_PATH },
} as const satisfies Record<StartupRefusal["kind"], StartupRefusal>;

export const refused = (kind: StartupRefusal["kind"]): LaunchFailure => ({ kind: "refused", refusal: REFUSALS[kind] });

/** The state the desktop sends for a failed launch, with the fix it offers (none by default). */
export const failedState = (failure: LaunchFailure, fix: LaunchFix | null = null): Extract<LaunchState, { kind: "failed" }> => ({
  kind: "failed",
  failure,
  fix,
});
