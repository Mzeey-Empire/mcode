import type { WorkspaceEnvironmentActionRun } from "@mcode/contracts/models/workspace-environment";
import { useProjectActionStore } from "@/features/projects/environment/state/project-action-store";
import { useTerminalStore } from "./terminalStore";

interface ApplyActionRunOptions {
  readonly focus: boolean;
}

/** A newer run already owns the action's slot, so this one must not resurrect its record. */
function newerRun(run: WorkspaceEnvironmentActionRun): WorkspaceEnvironmentActionRun | null {
  const latest = useProjectActionStore.getState().runsByThread[run.threadId]?.[run.actionId];
  if (latest === undefined) return null;
  return latest.runId !== run.runId || latest.revision > run.revision ? latest : null;
}

function removeStaleRecords(run: WorkspaceEnvironmentActionRun): void {
  const terminals = useTerminalStore.getState();
  for (const record of terminals.terminals[run.threadId] ?? []) {
    if (record.kind === "action" && record.actionId === run.actionId && record.id !== run.terminalSessionId) {
      terminals.removeTerminal(record.id);
    }
  }
}

interface ShowRecordOptions {
  readonly focus: boolean;
}

function showRecord(run: WorkspaceEnvironmentActionRun, terminalId: string, { focus }: ShowRecordOptions): void {
  const terminals = useTerminalStore.getState();
  const existing = (terminals.terminals[run.threadId] ?? []).find((record) => record.id === terminalId);
  if (existing) {
    if (run.status === "running") {
      terminals.recordTerminalRestart(terminalId, run.runSeq ?? 0);
    }
    if (focus) terminals.setActiveTerminal(run.threadId, terminalId);
    return;
  }
  // The terminal outlives the command: the shell phase keeps it running after the run settles.
  // A run waiting for approval has no process yet.
  terminals.addTerminal(
    run.threadId,
    terminalId,
    run.actionName,
    { kind: "action", actionId: run.actionId, runSeq: run.runSeq ?? 0, state: run.status === "awaiting-approval" ? "pending" : "running", createdAt: run.startedAt ?? run.createdAt },
    focus,
  );
}

/**
 * Applies a Project Action run to the retained-run store, then mirrors its
 * terminal onto the scope's Terminal tab. The server owns the terminal, but the
 * client builds its tab record from the run, so every path that receives a run
 * (RPC response, push event, hydration) must come through here.
 *
 * A run whose `terminalSessionId` is null has no terminal left, so any record
 * still tagged with its action is stale and goes. Restart and Run again keep the
 * same terminal, so they only change the run, never the record.
 */
export function applyActionRun(run: WorkspaceEnvironmentActionRun, { focus }: ApplyActionRunOptions): void {
  useProjectActionStore.getState().applyRun(run);
  const newer = newerRun(run);
  if (newer) {
    // The push event can beat the start response, which still carries the user's focus request.
    if (focus && newer.runId === run.runId && newer.terminalSessionId !== null) {
      showRecord(newer, newer.terminalSessionId, { focus: true });
    }
    return;
  }
  removeStaleRecords(run);
  if (run.terminalSessionId !== null) {
    showRecord(run, run.terminalSessionId, { focus });
  }
}
