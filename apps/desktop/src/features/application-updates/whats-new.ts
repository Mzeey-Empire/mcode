import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { ApplicationUpdateIpc } from "./ipc/handlers.js";
import type { UpdateStatus } from "./state/update-status.js";

const NOTES_FILE = "installed-release-notes.json";

/** The part of Application Updates that keeps the notes of a download for the launch that installs it. */
export interface UpdateStatusSource {
  subscribe(listener: (status: UpdateStatus) => void): () => void;
}

/** Remember the notes of a downloaded version, replacing the previous record atomically. */
export function saveInstalledReleaseNotes(userData: string, version: string, notes: string): void {
  try {
    const path = NodePath.join(userData, NOTES_FILE);
    NodeFS.writeFileSync(`${path}.tmp`, JSON.stringify({ version, notes }), { mode: 0o600 });
    NodeFS.renameSync(`${path}.tmp`, path);
  } catch (error) { console.warn("Could not record release notes", error); }
}

/**
 * Read the notes saved for `runningVersion`. A record for any other version describes an update that was not
 * installed (or an older one), and a missing or unreadable record reads as none, as after a manual install.
 */
export function readInstalledReleaseNotes(userData: string, runningVersion: string): string | null {
  try {
    const value: unknown = JSON.parse(NodeFS.readFileSync(NodePath.join(userData, NOTES_FILE), "utf8"));
    if (typeof value !== "object" || value === null || !("version" in value) || !("notes" in value)) return null;
    return value.version === runningVersion && typeof value.notes === "string" ? value.notes : null;
  } catch { return null; }
}

/**
 * Save the notes whenever an update finishes downloading. The notes only travel with the status, and the status is
 * gone once the restart installs it, so the next launch could not show them otherwise.
 */
export function keepReleaseNotesForInstall(updates: UpdateStatusSource, userData: string): () => void {
  return updates.subscribe((status) => {
    if (status.state === "downloaded" && status.releaseNotes) saveInstalledReleaseNotes(userData, status.version, status.releaseNotes);
  });
}

/** Register the two channels the sidebar's "Updated to" pill reads at startup. */
export function registerWhatsNewHandlers(
  ipc: Pick<ApplicationUpdateIpc, "handle">,
  source: { previousLaunchVersion: string | null; readNotes(): string | null },
): void {
  ipc.handle("app:get-previous-launch-version", () => source.previousLaunchVersion);
  ipc.handle("app:get-installed-release-notes", () => source.readNotes());
}
