import { initialLaunchFix, type DatabaseUpdateStage, type LaunchFailure, type LaunchFix, type LaunchState, type StartupWork } from "@mcode/contracts/launch";

/** The desktop's current launch and its renderer state. */
export type LaunchMachine = { startupId: string | null; state: LaunchState };
/** Inputs from the server process and its authenticated connection. */
export type LaunchEvent = { type: "spawned"; startupId: string } | { type: "work"; startupId: string; work: StartupWork } | { type: "ready" } | { type: "retry" } | { type: "failed"; failure: LaunchFailure } | { type: "fix"; fix: LaunchFix };
const stageOrder: Record<DatabaseUpdateStage, number> = { saving: 0, applying: 1, checking: 2 };

function wouldRegress(previous: LaunchState, work: Extract<StartupWork, { kind: "working" }>): boolean {
  return previous.kind === "updating" && (stageOrder[work.stage] < stageOrder[previous.stage] || work.done < previous.done);
}

function retryLaunch(machine: LaunchMachine): LaunchMachine {
  if (machine.state.kind !== "failed") return machine;
  return { startupId: null, state: { kind: "starting" } };
}

function replaceFix(machine: LaunchMachine, fix: LaunchFix): LaunchMachine {
  if (machine.state.kind !== "failed" || machine.state.fix === null) return machine;
  return { ...machine, state: { ...machine.state, fix } };
}

function applyWork(machine: LaunchMachine, event: Extract<LaunchEvent, { type: "work" }>): LaunchMachine {
  if (event.startupId !== machine.startupId || event.work.kind !== "working") return machine;
  const work = event.work;
  if (wouldRegress(machine.state, work)) return machine;
  return { ...machine, state: { kind: "updating", stage: work.stage, done: Math.min(work.done, work.total), total: work.total } };
}

/**
 * Ignore stale reports and keep progress monotonic until a new process starts. Only the server's answer ends a launch,
 * so finished database work leaves the progress where it is. The total follows the server, which lowers it when a
 * repair records migrations as applied.
 */
export function reduceLaunch(machine: LaunchMachine, event: LaunchEvent): LaunchMachine {
  if (event.type === "spawned") return { startupId: event.startupId, state: { kind: "starting" } };
  if (event.type === "retry") return retryLaunch(machine);
  if (event.type === "fix") return replaceFix(machine, event.fix);
  if (machine.state.kind === "failed") return machine;
  if (event.type === "failed") return { ...machine, state: { kind: "failed", failure: event.failure, fix: initialLaunchFix(event.failure) } };
  if (machine.state.kind === "ready") return machine;
  if (event.type === "ready") return { ...machine, state: { kind: "ready" } };
  return applyWork(machine, event);
}
