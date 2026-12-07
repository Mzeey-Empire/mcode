import { initialLaunchFix, type DatabaseUpdateStage, type LaunchFailure, type LaunchFix, type LaunchState, type StartupWork } from "@mcode/contracts/launch";

/** The desktop's current launch and its renderer state. */
export type LaunchMachine = { startupId: string | null; state: LaunchState };
/** Inputs from the server process and its authenticated connection. */
export type LaunchEvent = { type: "spawned"; startupId: string } | { type: "work"; startupId: string; work: StartupWork } | { type: "ready" } | { type: "retry" } | { type: "failed"; failure: LaunchFailure } | { type: "fix"; fix: LaunchFix };
const stageOrder: Record<DatabaseUpdateStage, number> = { saving: 0, applying: 1, repairing: 2, checking: 3 };

function wouldRegress(previous: LaunchState, work: Extract<StartupWork, { kind: "working" }>): boolean {
  if (previous.kind !== "updating") return false;
  // A later stage counts its own work from zero, so only the same stage's count is held monotonic.
  return stageOrder[work.stage] < stageOrder[previous.stage] || (work.stage === previous.stage && work.done < previous.done);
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
  if (event.startupId !== machine.startupId) return machine;
  const work = event.work;
  if (work.kind === "done") return finishWork(machine, work);
  // Once the database work is reported finished, a late progress report is stale.
  if (work.kind !== "working" || machine.state.kind === "updated") return machine;
  if (wouldRegress(machine.state, work)) return machine;
  return { ...machine, state: { kind: "updating", stage: work.stage, done: Math.min(work.done, work.total), total: work.total } };
}

function finishWork(machine: LaunchMachine, work: Extract<StartupWork, { kind: "done" }>): LaunchMachine {
  if (machine.state.kind !== "updating" || work.pullRequestLinks === undefined) return machine;
  return { ...machine, state: { kind: "updated", pullRequestLinks: work.pullRequestLinks } };
}

/**
 * Ignore stale reports and keep progress monotonic until a new process starts. Only the server's answer ends a launch,
 * so finished database work leaves the progress where it is, unless the startup repaired pull request links: then the
 * card reports what the repair did until the server answers. The total follows the server, which lowers it when a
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
