import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

let stopServing = () => {};

/** Registers the listener owner's synchronous process-exit boundary before listeners open. */
export function setDiagnosticsExitListenerStop(stop: () => void): void {
  stopServing = stop;
}

/** Stops request listeners before any synchronous fatal or exit persistence. */
export function stopServingForDiagnosticsExit(): void {
  stopServing();
  stopServing = () => {};
}

/** Persists terminal records only after the listener owner has stopped serving. */
export function appendExitRecordSync(resolvePath: () => string, record: Record<string, unknown>): void {
  stopServingForDiagnosticsExit();
  try {
    const path = resolvePath();
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.appendFileSync(path, JSON.stringify(record) + "\n");
  } catch {
    // Keep the other fatal target and the process exit available when one target fails.
  }
}
