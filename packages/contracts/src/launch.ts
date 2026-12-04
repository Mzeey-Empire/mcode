import { z } from "zod";
import { lazySchema } from "./utils/lazySchema.js";

/** File name, inside the data directory, in which a starting server reports its database work. */
export const STARTUP_PROGRESS_FILE_NAME = "startup-progress.json";

/** Stage of a database update, in the order the server runs them. */
export const DatabaseUpdateStageSchema = lazySchema(() => z.enum(["saving", "applying", "checking"]));
/** Stage of a database update, in the order the server runs them. */
export type DatabaseUpdateStage = z.infer<ReturnType<typeof DatabaseUpdateStageSchema>>;

const countsShape = () => ({
  done: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});

/** What a starting server says about its database work. `total` counts the migrations still to apply; a history repair can lower it after the saving stage. */
export const StartupWorkSchema = lazySchema(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("no-work") }),
    z.object({ kind: z.literal("working"), stage: DatabaseUpdateStageSchema(), ...countsShape() }),
    z.object({ kind: z.literal("done") }),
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

/** What the launch card draws. The desktop owns this state; the card only renders it. */
export const LaunchStateSchema = lazySchema(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("starting") }),
    z.object({ kind: z.literal("updating"), stage: DatabaseUpdateStageSchema(), ...countsShape() }),
    z.object({ kind: z.literal("ready") }),
  ]),
);
/** What the launch card draws. */
export type LaunchState = z.infer<ReturnType<typeof LaunchStateSchema>>;

/** The launch card's bridge to the desktop, exposed as `window.desktopBridge.launch`. */
export interface LaunchBridge {
  getState(): Promise<LaunchState>;
  /** Calls `listener` with each new state; returns a function that stops listening. */
  onState(listener: (state: LaunchState) => void): () => void;
  /** Asks the desktop to fit the window to the card's rendered height in CSS pixels. */
  reportContentSize(height: number): void;
  quit(): Promise<void>;
}
