import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { STARTUP_PROGRESS_FILE_NAME, type StartupWork } from "@mcode/contracts/launch";
import { getMcodeDir, logger } from "@mcode/shared";
import { startupFailureTarget, type StartupFailureTarget } from "./startup-failure.js";

/** Publish a complete snapshot; progress is advisory and must never prevent startup. */
export function writeStartupProgress(work: StartupWork, target: StartupFailureTarget = startupFailureTarget(getMcodeDir())): void {
  if (!target.startupId) return;
  try {
    const path = NodePath.join(target.dataDir, STARTUP_PROGRESS_FILE_NAME);
    const temporary = `${path}.${process.pid}.tmp`;
    NodeFS.mkdirSync(target.dataDir, { recursive: true });
    NodeFS.writeFileSync(temporary, JSON.stringify({ version: 1, startupId: target.startupId, work }), { mode: 0o600 });
    NodeFS.renameSync(temporary, path);
  } catch (error) {
    logger.warn("Could not write startup-progress.json", { error: String(error) });
  }
}
