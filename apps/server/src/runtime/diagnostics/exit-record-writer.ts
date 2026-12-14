import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

let stopServing = () => {};
let boundary: "open" | "stopped" | "refused" = "open";

/** Registers the listener owner's synchronous process-exit boundary before listeners open. */
export function setDiagnosticsExitListenerStop(stop: () => void): void {
  stopServing = stop;
}

/**
 * Stops request listeners once and reports whether synchronous fatal or exit persistence may run.
 * A refusal is reported on stderr and stays final, so the fatal handlers still reach their exit.
 */
export function stopServingForDiagnosticsExit(): boolean {
  if (boundary !== "open") return boundary === "stopped";
  try {
    stopServing();
    boundary = "stopped";
  } catch (error) {
    boundary = "refused";
    process.stderr.write(`Diagnostics exit records skipped: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  return boundary === "stopped";
}

/** Persists terminal records only after the listener owner has stopped serving. */
export function appendExitRecordSync(resolvePath: () => string, record: Record<string, unknown>): void {
  if (!stopServingForDiagnosticsExit()) return;
  try {
    const path = resolvePath();
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.appendFileSync(path, JSON.stringify(record) + "\n");
  } catch {
    // Keep the other fatal target and the process exit available when one target fails.
  }
}
