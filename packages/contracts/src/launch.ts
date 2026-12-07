import { z } from "zod";
import { describeNewerData, describeRefusal, StartupRefusalSchema, type StartupRefusal } from "./startup-failure.js";
import { lazySchema } from "./utils/lazySchema.js";

/** File name, inside the data directory, in which a starting server reports its database work. */
export const STARTUP_PROGRESS_FILE_NAME = "startup-progress.json";

/** Stage of a database update, in the order the server runs them. */
export const DatabaseUpdateStageSchema = lazySchema(() => z.enum(["saving", "applying", "repairing", "checking"]));
/** Stage of a database update, in the order the server runs them. */
export type DatabaseUpdateStage = z.infer<ReturnType<typeof DatabaseUpdateStageSchema>>;

const countsShape = () => ({
  done: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});

/** What the startup repair did to pull request links that an older build stored as a bare number. */
export const PullRequestLinkRepairSchema = lazySchema(() =>
  z.object({ repaired: z.number().int().nonnegative(), removed: z.number().int().nonnegative() }),
);
/**
 * What the startup repair did to links an older build stored as a bare number: `repaired` were rebuilt from the thread
 * folder's git remote, and `removed` were dropped because no GitHub remote matched.
 */
export type PullRequestLinkRepair = z.infer<ReturnType<typeof PullRequestLinkRepairSchema>>;

/** What a starting server says about its database work. `total` counts the migrations still to apply; a history repair can lower it after the saving stage. `done` carries the link repair only when it changed something. */
export const StartupWorkSchema = lazySchema(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("no-work") }),
    z.object({ kind: z.literal("working"), stage: DatabaseUpdateStageSchema(), ...countsShape() }),
    z.object({ kind: z.literal("done"), pullRequestLinks: PullRequestLinkRepairSchema().optional() }),
  ]),
);
/** What a starting server says about its database work. */
export type StartupWork = z.infer<ReturnType<typeof StartupWorkSchema>>;

/**
 * The record a starting server writes for the desktop. `startupId` echoes `MCODE_STARTUP_ID`, so the
 * desktop can ignore a record left by another start or another channel sharing the data directory.
 */
export const StartupProgressFileSchema = lazySchema(() =>
  z.object({ version: z.literal(1), startupId: z.string().min(1), work: StartupWorkSchema() }),
);
/** The record a starting server writes for the desktop. */
export type StartupProgressFile = z.infer<ReturnType<typeof StartupProgressFileSchema>>;

/** Why this launch's server did not start: a refusal it explained, or anything else (it exited, timed out, or threw). */
export const LaunchFailureSchema = lazySchema(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("refused"), refusal: StartupRefusalSchema() }),
    z.object({ kind: z.literal("unexpected"), message: z.string() }),
  ]),
);
/** Why this launch's server did not start. */
export type LaunchFailure = z.infer<ReturnType<typeof LaunchFailureSchema>>;

/** Update discovery and installation state for a failed launch. An `installing` version is null until a version is known. */
export const LaunchFixSchema = lazySchema(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("checking") }),
    z.object({ kind: z.literal("found"), version: z.string().min(1) }),
    z.object({ kind: z.literal("none") }),
    z.object({ kind: z.literal("check-failed") }),
    z.object({ kind: z.literal("latest") }),
    z.object({ kind: z.literal("installing"), version: z.string().min(1).nullable() }),
    z.object({ kind: z.literal("install-failed") }),
  ]),
);
/** Update discovery and installation state for a failed launch. */
export type LaunchFix = z.infer<ReturnType<typeof LaunchFixSchema>>;

/** What the launch card draws. The desktop owns this state; the card only renders it. */
export const LaunchStateSchema = lazySchema(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("starting") }),
    z.object({ kind: z.literal("updating"), stage: DatabaseUpdateStageSchema(), ...countsShape() }),
    z.object({ kind: z.literal("updated"), pullRequestLinks: PullRequestLinkRepairSchema() }),
    z.object({ kind: z.literal("failed"), failure: LaunchFailureSchema(), fix: LaunchFixSchema().nullable() }),
    z.object({ kind: z.literal("ready") }),
  ]),
);
/** What the launch card draws. */
export type LaunchState = z.infer<ReturnType<typeof LaunchStateSchema>>;

/** What a failure card's Details shows and Copy details copies. */
export interface LaunchFailureFacts {
  /** The error as the server reported it. */
  readonly error: string;
  /** The copy of the data taken just before the update, when there is one. */
  readonly backupPath: string | null;
}

/** Error details and backup location for a failed launch, without the recovery advice the card's sentence already gives. */
export function launchFailureFacts(failure: LaunchFailure): LaunchFailureFacts {
  if (failure.kind === "unexpected") return { error: failure.message, backupPath: null };
  const { refusal } = failure;
  if (refusal.kind === "migration-failed") return { error: refusal.sqliteMessage, backupPath: refusal.backupPath };
  if (refusal.kind === "disk-full") return { error: refusal.detail, backupPath: null };
  if (refusal.kind === "database-newer") return { error: describeNewerData(refusal), backupPath: null };
  return { error: describeRefusal(refusal), backupPath: null };
}

const RETRYABLE_REFUSALS: ReadonlySet<StartupRefusal["kind"]> = new Set(["database-busy", "disk-full"]);

/** Whether starting again can help: the cause may clear up on its own, as when another Mcode holds the data, or the user can clear it, as by freeing disk space. */
export function launchFailureRetryable(failure: LaunchFailure): boolean {
  return failure.kind === "unexpected" || RETRYABLE_REFUSALS.has(failure.refusal.kind);
}

/** The fix a failure starts with, or null when a newer version is not the way out. */
export function initialLaunchFix(failure: LaunchFailure): LaunchFix | null {
  if (failure.kind !== "refused") return null;
  if (failure.refusal.kind === "migration-failed") return { kind: "checking" };
  if (failure.refusal.kind === "database-newer") return { kind: "latest" };
  return null;
}

/** Whether the card offers to install a newer version now. */
export function launchFixInstallable(fix: LaunchFix | null): boolean {
  return fix?.kind === "found" || fix?.kind === "latest";
}

/** The text Copy details puts on the clipboard: the error, then the backup location when there is one. */
export function launchFailureClipboardText(failure: LaunchFailure): string {
  const { error, backupPath } = launchFailureFacts(failure);
  return backupPath ? `${error}\nBackup: ${backupPath}` : error;
}

/** The launch card's bridge to the desktop, exposed as `window.desktopBridge.launch`. */
export interface LaunchBridge {
  getState(): Promise<LaunchState>;
  /** Calls `listener` with each new state; returns a function that stops listening. */
  onState(listener: (state: LaunchState) => void): () => void;
  /** Asks the desktop to fit the window to the card's rendered height in CSS pixels. */
  reportContentSize(height: number): void;
  /**
   * True where the desktop animates the window's resize itself (macOS). Elsewhere the window resizes in one step, and
   * the card hides the jump with a quick fade of its contents.
   */
  readonly animatesResize: boolean;
  /** Puts {@link launchFailureClipboardText} of the current failure on the clipboard. */
  copyDetails(): Promise<void>;
  /** Opens the folder that holds the database, and the backup beside it, in the system file manager. */
  openDataFolder(): Promise<void>;
  /** Starts the server again under a new startup ID; the desktop acts only while the failure is retryable. */
  retry(): Promise<void>;
  /** Downloads and installs the version the card offers, then restarts into it; the desktop acts only while {@link launchFixInstallable}. */
  installUpdate(): Promise<void>;
  quit(): Promise<void>;
}
