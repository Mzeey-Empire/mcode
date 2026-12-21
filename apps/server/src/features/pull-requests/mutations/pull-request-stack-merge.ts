import type {
  PullRequestMergeStackRequest,
  PullRequestMutationError,
} from "@mcode/contracts/pull-requests";
import type {
  PullRequestStackMember,
  PullRequestStackMembership,
} from "@mcode/contracts/models/pull-request-stack";
import type { StackMergeStatus } from "../github/github-pull-request-stack.js";
import type { PullRequestRemoteMutationClient } from "../github/pull-request-remote.js";
import { Data, Effect, Exit, Fiber, Result, type Scope } from "effect";
import { runBoundary, type BoundaryRunner } from "@mcode/shared/effect";

/** How the merge-async status is polled and how long to wait for GitHub to finish. */
export interface StackMergePolling {
  intervalMs: number;
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

class StackMergePollingFailure extends Data.TaggedError("StackMergePollingFailure")<{
  readonly cause: unknown;
}> {}

/** Node timers remain observable by existing fake clocks; the poll scope owns their release. */
export function stackMergePollDelay(ms: number): Effect.Effect<void> {
  return Effect.scoped(Effect.gen(function* () {
    let resume!: () => void;
    const ready = new Promise<void>((resolve) => { resume = resolve; });
    yield* Effect.acquireRelease(
      Effect.sync(() => setTimeout(resume, ms)),
      (timer) => Effect.sync(() => clearTimeout(timer)),
    );
    yield* Effect.promise(() => ready);
  }));
}

/** What the confirmed stack still looks like on GitHub, or why the merge must not start. */
export type StackConfirmation =
  | { ok: true; members: PullRequestStackMember[] }
  | { ok: false; reason: "stack_gone" | "stack_changed" | "member_unmergeable"; blockingNumber?: number };

/**
 * Check the stack the user confirmed against GitHub's stack now. The members GitHub would merge are every
 * unmerged member from the bottom up to the target; they must equal what the user saw, and none may be closed or
 * a draft, because one such member makes GitHub refuse the whole group.
 */
export function confirmStack(
  request: PullRequestMergeStackRequest,
  memberships: readonly PullRequestStackMembership[],
): StackConfirmation {
  const target = request.identity.number;
  const membership = memberships.find((candidate) => candidate.members.some((member) => member.number === target));
  if (!membership) return { ok: false, reason: "stack_gone" };
  const targetIndex = membership.members.findIndex((member) => member.number === target);
  const group = membership.members.slice(0, targetIndex + 1).filter((member) => member.state !== "merged");
  const unmergeable = group.find((member) => member.state === "closed" || member.draft);
  if (unmergeable) return { ok: false, reason: "member_unmergeable", blockingNumber: unmergeable.number };
  const confirmed = request.members.join(",");
  return group.map((member) => member.number).join(",") === confirmed
    ? { ok: true, members: group }
    : { ok: false, reason: "stack_changed" };
}

/**
 * The pull request a failed merge points at. GitHub names it in the failure message when it can; otherwise the
 * lowest member that GitHub itself reports as blocked is the best evidence of where the merge stopped.
 */
export function blockingMember(message: string, members: readonly PullRequestStackMember[]): number | undefined {
  const named = [...message.matchAll(/#(\d{1,10})\b/g)].map((match) => Number(match[1]));
  const mentioned = named.find((number) => members.some((member) => member.number === number));
  return mentioned ?? members.find((member) => member.readiness === "blocked")?.number;
}

/** Turn GitHub's final failure into the typed error the web shows, never claiming more than GitHub said. */
export function stackMergeFailure(
  status: Extract<StackMergeStatus, { state: "failed" }>,
): PullRequestMutationError {
  const detail = status.message === "" ? "" : ` ${status.message}`;
  switch (status.failureKind) {
    case "permission":
      return { code: "conflict", conflictReason: "permission_changed", message: "GitHub no longer permits this viewer to merge the stack." };
    case "head_changed":
      return { code: "conflict", conflictReason: "head_changed", message: "A pull request in the stack changed before GitHub accepted the merge." };
    case "rate_limited":
      return { code: "rate_limited", message: "GitHub rate limited the stack merge." };
    default:
      return { code: "conflict", conflictReason: "merge_blocked", message: `GitHub did not merge the stack.${detail}`.slice(0, 512) };
  }
}

/** The unknown-outcome error shared by a timed-out or unreadable stack merge. */
export function stackMergeOutcomeUnknown(): PullRequestMutationError {
  return {
    code: "conflict",
    conflictReason: "outcome_unknown",
    message: "The outcome of the GitHub stack merge is unknown.",
  };
}

/**
 * Follow a stack merge until GitHub says it merged, queued or failed. A pending merge with no id to poll, or one
 * still pending at the timeout, has an unknown outcome: GitHub may still finish it, so the caller must not retry.
 */
export async function awaitStackMerge(
  client: Pick<PullRequestRemoteMutationClient, "pollStackMerge">,
  first: StackMergeStatus,
  target: { owner: string; repository: string; number: number },
  signal: AbortSignal,
  polling: StackMergePolling,
  owner?: { scope: Scope.Scope; runner: Pick<BoundaryRunner<never>, "run">; sleep?: (ms: number) => Promise<void> },
): Promise<Exclude<StackMergeStatus, { state: "pending" }> | "unknown"> {
  const deadline = polling.now() + polling.timeoutMs;
  // The id comes with the first answer; a later "pending" answer need not repeat it.
  const uuid = first.state === "pending" ? first.uuid : null;
  if (first.state !== "pending") return first;
  const operation = Effect.gen(function* () {
    let status: StackMergeStatus = first;
    while (status.state === "pending") {
      if (uuid === null || polling.now() >= deadline || signal.aborted) return "unknown" as const;
      if (owner && !owner.sleep) yield* stackMergePollDelay(polling.intervalMs);
      else yield* Effect.tryPromise({ try: () => polling.sleep(polling.intervalMs), catch: (cause) => new StackMergePollingFailure({ cause }) });
      if (signal.aborted) return "unknown" as const;
      status = yield* Effect.tryPromise({
        try: (pollSignal) => client.pollStackMerge({ target, uuid, signal: AbortSignal.any([signal, pollSignal]) }),
        catch: (cause) => new StackMergePollingFailure({ cause }),
      });
    }
    return status;
  });
  const runner = owner?.runner ?? { run: runBoundary };
  const result = owner
    ? await runner.run(Effect.forkIn(Effect.result(operation), owner.scope, { startImmediately: true }).pipe(Effect.flatMap(Fiber.await)))
    : Exit.succeed(await runner.run(Effect.result(operation)));
  if (Exit.isFailure(result)) return "unknown";
  if (Result.isFailure(result.value)) throw result.value.failure.cause;
  return result.value.success;
}
