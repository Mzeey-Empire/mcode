import type { DatabaseUpdateStage, LaunchFailure, LaunchState, StartupWork } from "@mcode/contracts/launch";

/** The desktop's current launch and its renderer state. */
export type LaunchMachine = { startupId: string | null; state: LaunchState };
/** Inputs from the server process and its authenticated connection. */
export type LaunchEvent = { type: "spawned"; startupId: string } | { type: "work"; startupId: string; work: StartupWork } | { type: "ready" } | { type: "retry" } | { type: "failed"; failure: LaunchFailure };
const stageOrder: Record<DatabaseUpdateStage, number> = { saving: 0, applying: 1, checking: 2 };

function wouldRegress(previous: LaunchState, work: Extract<StartupWork, { kind: "working" }>): boolean {
  return previous.kind === "updating" && (stageOrder[work.stage] < stageOrder[previous.stage] || work.done < previous.done);
}

function retryLaunch(machine: LaunchMachine): LaunchMachine {
  if (machine.state.kind !== "failed") return machine;
  return { startupId: null, state: { kind: "starting" } };
}

/**
 * Ignore stale reports and keep progress monotonic until a new process starts. Only the server's answer ends a launch,
 * so finished database work leaves the progress where it is. The total follows the server, which lowers it when a
 * repair records migrations as applied.
 */
export function reduceLaunch(machine: LaunchMachine, event: LaunchEvent): LaunchMachine {
  if (event.type === "spawned") return { startupId: event.startupId, state: { kind: "starting" } };
  if (event.type === "retry") return retryLaunch(machine);
  if (machine.state.kind === "failed") return machine;
  if (event.type === "failed") return { ...machine, state: { kind: "failed", failure: event.failure } };
  if (machine.state.kind === "ready") return machine;
  if (event.type === "ready") return { ...machine, state: { kind: "ready" } };
  if (event.startupId !== machine.startupId || event.work.kind !== "working") return machine;
  const work = event.work;
  const previous = machine.state;
  if (wouldRegress(previous, work)) return machine;
  return { ...machine, state: { kind: "updating", stage: work.stage, done: Math.min(work.done, work.total), total: work.total } };
}
