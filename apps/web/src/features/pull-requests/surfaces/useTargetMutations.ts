import type {
  PullRequestIdentity,
  PullRequestMutationError,
  PullRequestMutationExpected,
} from "@mcode/contracts/pull-requests";
import { useMemo, useState } from "react";
import { selectPullRequestOutcomeUnknownLane } from "@/features/pull-requests/state/pull-request-mutation-selectors";
import {
  getPullRequestMutationLaneKey,
  usePullRequestMutationStore,
  type PullRequestMutationEffect,
} from "@/features/pull-requests/state/pullRequestMutationStore";
import type { PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";

/** Inputs shared by the writes one menu aims at many targets, such as reviewers or labels. */
export interface TargetMutationsOptions {
  identity: PullRequestIdentity;
  expected: PullRequestMutationExpected | null;
  /** The effects this menu starts; a label menu adds and removes. */
  effects: readonly PullRequestMutationEffect[];
  mutationTransport?: PullRequestMutationTransport;
  readTransport?: PullRequestTransport;
  onRefresh?: () => Promise<boolean> | boolean;
}

/** The state of a menu's writes, one lane per target, and the recovery actions the failure offers. */
export interface TargetMutations {
  /** Whether a write aimed at this target is in flight. */
  isSubmitting: (target: string) => boolean;
  /** The failure to show: an unconfirmed outcome on this pull request outranks the last target's own failure. */
  error: PullRequestMutationError | null;
  /** A write can start: the pull request snapshot is known and no unconfirmed outcome waits on recovery. */
  ready: boolean;
  /** Start one write and remember its target, so that target's failure is the one the menu shows. */
  start: (effect: PullRequestMutationEffect, target: string, run: () => Promise<unknown>) => void;
  retry: () => Promise<unknown>;
  refresh: () => Promise<void>;
}

interface Attempt {
  effect: PullRequestMutationEffect;
  target: string;
}

/**
 * Lane state for a menu that writes to many targets. Each target has its own lane, so picking a second
 * reviewer while the first is still in flight is not swallowed as a duplicate, while an unconfirmed outcome
 * anywhere on the pull request blocks every write until the pull request is refreshed.
 */
export function useTargetMutations({
  identity,
  expected,
  effects,
  mutationTransport,
  readTransport,
  onRefresh,
}: TargetMutationsOptions): TargetMutations {
  const lanes = usePullRequestMutationStore((state) => state.lanes);
  const selectUnknown = useMemo(() => selectPullRequestOutcomeUnknownLane(identity), [identity]);
  const unknown = usePullRequestMutationStore(selectUnknown);
  const [attempt, setAttempt] = useState<Attempt | null>(null);

  const attemptLane = attempt
    ? lanes[getPullRequestMutationLaneKey(identity, attempt.effect, attempt.target)]
    : undefined;
  const error = unknown?.error ?? (attemptLane?.status === "error" ? attemptLane.error : null);

  return {
    isSubmitting: (target) =>
      effects.some((effect) => lanes[getPullRequestMutationLaneKey(identity, effect, target)]?.status === "submitting"),
    error,
    ready: expected !== null && !unknown,
    start: (effect, target, run) => {
      setAttempt({ effect, target });
      void run();
    },
    retry: async () => {
      if (!attempt) return null;
      return usePullRequestMutationStore
        .getState()
        .retry(identity, attempt.effect, { mutationTransport, readTransport }, attempt.target);
    },
    refresh: async () => {
      const store = usePullRequestMutationStore.getState();
      if (unknown) {
        await store.acknowledgeOutcomeUnknownAfterRefresh(identity, async () => Boolean(await onRefresh?.()));
        return;
      }
      if (attempt && (await onRefresh?.())) store.clearLane(identity, attempt.effect, attempt.target);
    },
  };
}
