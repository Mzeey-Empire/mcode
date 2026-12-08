import type { ThreadStartup, ThreadStartupStep } from "@mcode/contracts/thread-startup";
import type { EndedStartupFix } from "./state/startup-fix-store";
import { startupDecision } from "./startup-step-copy";

/** What the fix adds to a parent's trail: the outcome row above Setup, the startup to draw, and the status announcement. */
export interface SetupFixTrailView {
  readonly outcome: EndedStartupFix | undefined;
  /** The startup the trail draws. Between a completed fix and the server's rerun it already reads as Setup running. */
  readonly shown: ThreadStartup | undefined;
  /** Replaces the default status announcement when the fix changes what the trail says. */
  readonly announcement: string | undefined;
}

function announce(fix: EndedStartupFix, rerunning: boolean, setupFailed: boolean): string | undefined {
  if (rerunning) return "Rerunning setup";
  if (!setupFailed) return undefined;
  if (fix.state === "failed") return "Fix failed";
  return fix.state === "stopped" ? "Fix stopped" : undefined;
}

function hasRun(setup: ThreadStartupStep | undefined): setup is ThreadStartupStep {
  return setup !== undefined && setup.state !== "pending" && setup.state !== "skipped";
}

/** The server marks a completed fix `followUp: "pending"` until its rerun has started, and the startup stays failed meanwhile. */
function awaitsRerun(fix: EndedStartupFix, setupFailed: boolean): boolean {
  return setupFailed && fix.state === "completed" && fix.followUp === "pending";
}

function readAsRunning(startup: ThreadStartup, startedAt: string): ThreadStartup {
  return {
    ...startup,
    state: "running",
    phase: "setup",
    block: undefined,
    error: undefined,
    steps: startup.steps.map((step) => (step.phase === "setup" ? { phase: "setup", state: "running", startedAt } : step)),
  };
}

/**
 * Reads the trail of a parent thread against its newest ended Setup fix.
 * The trail shows the gap before the server starts the rerun as Setup running, so the failed step and its
 * actions do not flash back before the rerun replaces them.
 */
export function setupFixTrailView(startup: ThreadStartup | undefined, fix: EndedStartupFix | undefined): SetupFixTrailView {
  const setup = startup?.steps.find((step) => step.phase === "setup");
  if (!startup || !fix || !hasRun(setup)) {
    return { outcome: undefined, shown: startup, announcement: undefined };
  }
  const setupFailed = startupDecision(startup) === "setup-failed";
  const rerunPending = awaitsRerun(fix, setupFailed);
  const rerunning = rerunPending || (fix.state === "completed" && setup.state === "running");
  return { outcome: fix, shown: rerunPending ? readAsRunning(startup, fix.endedAt) : startup, announcement: announce(fix, rerunning, setupFailed) };
}
