import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** Decide whether database work should hold the main window for this launch. */
export function classifyLaunch(input: { recordedVersion: string | null; currentVersion: string; databaseExists: boolean }): "same" | "updated" | "fresh" {
  if (input.recordedVersion === input.currentVersion) return "same";
  return input.recordedVersion === null && !input.databaseExists ? "fresh" : "updated";
}

/** Read the last successful version, treating an unreadable record as a first launch. */
export function readLaunchVersion(userData: string): string | null {
  try {
    const value: unknown = JSON.parse(NodeFS.readFileSync(NodePath.join(userData, "launch-version.json"), "utf8"));
    return typeof value === "object" && value !== null && "version" in value && typeof value.version === "string" ? value.version : null;
  } catch { return null; }
}

/** Remember only successful launches, replacing the record atomically. */
export function writeLaunchVersion(userData: string, version: string): void {
  try {
    const path = NodePath.join(userData, "launch-version.json");
    NodeFS.writeFileSync(`${path}.tmp`, JSON.stringify({ version }), { mode: 0o600 });
    NodeFS.renameSync(`${path}.tmp`, path);
  } catch (error) { console.warn("Could not record launch version", error); }
}
