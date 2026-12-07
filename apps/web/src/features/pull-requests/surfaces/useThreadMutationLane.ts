import type {
  PullRequestIdentity,
  PullRequestMutationError,
  PullRequestMutationExpected,
} from "@mcode/contracts/pull-requests";
import { useMemo } from "react";
import {
  selectPullRequestMutationLane,
  selectPullRequestOutcomeUnknownLane,
} from "@/features/pull-requests/state/pull-request-mutation-selectors";
import {
  usePullRequestMutationStore,
  type PullRequestMutationEffect,
  type PullRequestMutationResult,
} from "@/features/pull-requests/state/pullRequestMutationStore";
import type { PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";

/** Inputs shared by every write aimed at one review thread. */
export interface ThreadMutationOptions {
  identity: PullRequestIdentity;
  expected: PullRequestMutationExpected | null;
  threadId: string;
  effect: Extract<PullRequestMutationEffect, "threadResolution" | "threadReply">;
  mutationTransport?: PullRequestMutationTransport;
  readTransport?: PullRequestTransport;
  onRefresh?: () => Promise<boolean> | boolean;
}

/** The state of one thread's write and the recovery actions its error offers. */
export interface ThreadMutationLane {
  /** The write is in flight. */
  submitting: boolean;
  /** The error to show: an unconfirmed outcome on this pull request outranks this thread's own failure. */
  error: PullRequestMutationError | null;
  /** The write can start: the pull request snapshot is known and nothing is in flight or waiting on recovery. */
  ready: boolean;
  retry: () => Promise<PullRequestMutationResult | null>;
  refresh: () => Promise<void>;
}

/**
 * Lane state for one review thread's resolve or reply write. Each thread has its own lane, so two threads
 * never block each other, while an unconfirmed outcome anywhere on the pull request blocks all of them until
 * the pull request is refreshed.
 */
export function useThreadMutationLane({
  identity,
  expected,
  threadId,
  effect,
  mutationTransport,
  onRefresh,
  readTransport,
}: ThreadMutationOptions): ThreadMutationLane {
  const selectLane = useMemo(
    () => selectPullRequestMutationLane(identity, effect, threadId),
    [identity, effect, threadId],
  );
  const selectUnknown = useMemo(() => selectPullRequestOutcomeUnknownLane(identity), [identity]);
  const lane = usePullRequestMutationStore(selectLane);
  const unknown = usePullRequestMutationStore(selectUnknown);
  const error = unknown?.error ?? lane.error;
  const submitting = lane.status === "submitting";

  const retry = (): Promise<PullRequestMutationResult | null> =>
    usePullRequestMutationStore
      .getState()
      .retry(identity, effect, { mutationTransport, readTransport }, threadId);

  const refresh = async (): Promise<void> => {
    const store = usePullRequestMutationStore.getState();
    if (unknown) {
      await store.acknowledgeOutcomeUnknownAfterRefresh(identity, async () => Boolean(await onRefresh?.()));
      return;
    }
    if (await onRefresh?.()) store.clearLane(identity, effect, threadId);
  };

  return { submitting, error, ready: expected !== null && !submitting && !error, retry, refresh };
}
