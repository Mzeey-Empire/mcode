import type { ThreadStartup } from "@mcode/contracts/thread-startup";

/** Exclude retained output from earlier setup attempts and other startup phases. */
export function currentSetupAttemptOutput(startup: ThreadStartup): string {
  const attemptStartedAt = startup.steps.find((step) => step.phase === "setup")?.startedAt ?? "";
  return startup.transcript
    .filter((entry) => entry.phase === "setup" && entry.createdAt >= attemptStartedAt)
    .map((entry) => entry.content).join("");
}
