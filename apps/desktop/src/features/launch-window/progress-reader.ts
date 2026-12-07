import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { STARTUP_PROGRESS_FILE_NAME, StartupProgressFileSchema, type StartupWork } from "@mcode/contracts/launch";
import { STARTUP_FAILURE_FILE_MAX_BYTES } from "@mcode/contracts/startup-failure";

/** Read only bounded, valid progress belonging to the process this desktop spawned. */
export function readStartupWork(dataDir: string, startupId: string): StartupWork | null {
  try {
    const path = NodePath.join(dataDir, STARTUP_PROGRESS_FILE_NAME);
    if (NodeFS.statSync(path).size > STARTUP_FAILURE_FILE_MAX_BYTES) return null;
    const json: unknown = JSON.parse(NodeFS.readFileSync(path, "utf8"));
    const parsed = StartupProgressFileSchema().safeParse(json);
    return parsed.success && parsed.data.startupId === startupId ? parsed.data.work : null;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) console.warn("Could not read startup progress", error);
    return null;
  }
}
