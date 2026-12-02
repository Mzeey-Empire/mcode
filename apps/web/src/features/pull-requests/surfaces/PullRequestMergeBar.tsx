import type {
  PullRequestCapabilities,
  PullRequestDetail,
  PullRequestMergeMethod,
  PullRequestMutationError as MutationError,
} from "@mcode/contracts/pull-requests";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import { useShallow } from "zustand/shallow";
import { cn } from "@/lib/utils";
import type { PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";
import { useMergeArming, type MergeArming } from "../hooks/useMergeArming";
import {
  allowedPullRequestMergeMethods,
  derivePullRequestMergeBar,
  type PullRequestMergeBar as MergeBarModel,
} from "../lib/pull-request-merge-bar";
import { selectPullRequestSummaryResources } from "../state/pull-request-detail-selectors";
import { usePullRequestDetailStore } from "../state/pullRequestDetailStore";
import { selectPullRequestMutationLane, selectPullRequestOutcomeUnknownLane } from "../state/pull-request-mutation-selectors";
import {
  usePullRequestMutationStore,
  type PullRequestMutationEffect,
} from "../state/pullRequestMutationStore";
import { STALE_ACTION_REASON } from "./PullRequestLifecycleActions";
import { PullRequestMergeBarActionView, PullRequestMergeBarStatusView } from "./PullRequestMergeBarParts";
import { PullRequestMutationError, pullRequestMutationExpected } from "./PullRequestMutationError";

/** Props for the one-line merge bar docked under a pull request's tabs. */
export interface PullRequestMergeBarProps {
  detail: PullRequestDetail;
  /** The detail store key, which names the checks the bar words its left side from. */
  identityKey: string;
  capabilities: PullRequestCapabilities | null;
  /** The view is showing data it could not refresh: every action waits for a Retry to land. */
  stale: boolean;
  isNarrow: boolean;
  mutationTransport?: PullRequestMutationTransport;
  transport?: PullRequestTransport;
  onRefresh: () => Promise<boolean>;
}

const BAR_EFFECTS = ["merge", "enableAutoMerge", "disableAutoMerge", "readiness"] as const;
type BarEffect = (typeof BAR_EFFECTS)[number];

function useMutationLane(detail: PullRequestDetail, effect: PullRequestMutationEffect) {
  const selector = useMemo(() => selectPullRequestMutationLane(detail.identity, effect), [detail.identity, effect]);
  return usePullRequestMutationStore(selector);
}

/**
 * Every check of the pull request once the whole list is loaded, so the left text can name what failed. The
 * list loads the first time a failing check needs naming; until then the summary's counts word the text.
 */
function useFailingCheckNames(identityKey: string, failing: number, transport: PullRequestTransport | undefined) {
  const resources = usePullRequestDetailStore(useShallow(selectPullRequestSummaryResources(identityKey)));
  const lane = resources.checksLane;
  const untouched = lane !== null && lane.fetchedAt === null && lane.status === "idle";
  useEffect(() => {
    if (failing > 0 && untouched) void usePullRequestDetailStore.getState().loadChecks(identityKey, { transport });
  }, [failing, identityKey, transport, untouched]);
  const complete = lane !== null && lane.fetchedAt !== null && resources.checksNextCursor === null;
  return complete ? resources.checks : null;
}

function blockedReasonFor(stale: boolean, hasExpected: boolean): string | null {
  if (stale) return STALE_ACTION_REASON;
  return hasExpected ? null : "The pull request's commits are still loading.";
}

interface BarActions {
  merge: (bypass: boolean) => void;
  schedule: () => void;
  cancel: () => void;
  ready: () => void;
}

function barActions(props: PullRequestMergeBarProps, method: PullRequestMergeMethod, onAttempt: (effect: BarEffect) => void): BarActions {
  const { detail, mutationTransport, transport } = props;
  const expected = pullRequestMutationExpected(detail);
  if (!expected) return { merge: () => {}, schedule: () => {}, cancel: () => {}, ready: () => {} };
  const dependencies = { mutationTransport, readTransport: transport };
  const store = () => usePullRequestMutationStore.getState();
  const base = { identity: detail.identity, expected };
  return {
    merge: (bypass) => {
      onAttempt("merge");
      void store().merge({ ...base, method, ...(bypass ? { bypassRequirements: true } : {}) }, dependencies);
    },
    schedule: () => {
      onAttempt("enableAutoMerge");
      void store().enableAutoMerge({ ...base, method }, dependencies);
    },
    cancel: () => {
      onAttempt("disableAutoMerge");
      void store().disableAutoMerge(base, dependencies);
    },
    ready: () => {
      onAttempt("readiness");
      void store().setReadiness({ ...base, readiness: "ready" }, dependencies);
    },
  };
}

function isBypassMerge(model: MergeBarModel): boolean {
  const { action } = model;
  return action.kind === "merge-now" || (action.kind === "merge" && action.style === "bypass");
}

/**
 * The failure notice above the bar: an unconfirmed outcome on any effect of this pull request, otherwise the
 * failure of the last effect the bar itself started.
 */
function useBarFailure(detail: PullRequestDetail, attempted: BarEffect | null): { error: MutationError | null; effect: PullRequestMutationEffect | null } {
  const attemptedSelector = useMemo(
    () => selectPullRequestMutationLane(detail.identity, attempted ?? "merge"),
    [attempted, detail.identity],
  );
  const attemptedLane = usePullRequestMutationStore(attemptedSelector);
  const unknownSelector = useMemo(() => selectPullRequestOutcomeUnknownLane(detail.identity), [detail.identity]);
  const unknownLane = usePullRequestMutationStore(unknownSelector);
  if (unknownLane?.error) return { error: unknownLane.error, effect: unknownLane.effect };
  if (attempted && attemptedLane.error) return { error: attemptedLane.error, effect: attempted };
  return { error: null, effect: null };
}

interface FailureNoticeProps {
  detail: PullRequestDetail;
  error: MutationError;
  effect: PullRequestMutationEffect;
  mutationTransport?: PullRequestMutationTransport;
  transport?: PullRequestTransport;
  onRefresh: () => Promise<boolean>;
}

function FailureNotice({ detail, error, effect, mutationTransport, transport, onRefresh }: FailureNoticeProps): ReactElement {
  const retry = () => {
    void usePullRequestMutationStore.getState().retry(detail.identity, effect, { mutationTransport, readTransport: transport });
  };
  const refresh = async () => {
    const store = usePullRequestMutationStore.getState();
    if (error.conflictReason === "outcome_unknown") {
      await store.acknowledgeOutcomeUnknownAfterRefresh(detail.identity, onRefresh);
      return;
    }
    if (await onRefresh()) store.clearLane(detail.identity, effect);
  };
  return <PullRequestMutationError error={error} onRetry={retry} onRefresh={() => void refresh()} />;
}

/** The merge bar's model from GitHub's merge state, with the in-flight merge folded in. */
function useMergeBarModel(props: PullRequestMergeBarProps, selectedMethod: PullRequestMergeMethod | null): MergeBarModel | null {
  const { detail, capabilities, stale } = props;
  const mergeLane = useMutationLane(detail, "merge");
  const checks = useFailingCheckNames(props.identityKey, detail.checks.failing, props.transport);
  const merging = mergeLane.status === "submitting" || (mergeLane.status === "accepted" && detail.state === "open");
  return derivePullRequestMergeBar({
    detail,
    selectedMethod,
    mergeCapabilityAllowed: capabilities?.merge?.allowed === true,
    readinessCapabilityAllowed: capabilities?.readiness?.allowed === true,
    checks,
    merging,
    stale,
  });
}

/** Whether a non-merge action of the bar is in flight; the merge's own progress shows in the model. */
function useBarBusy(detail: PullRequestDetail): boolean {
  const enableLane = useMutationLane(detail, "enableAutoMerge");
  const disableLane = useMutationLane(detail, "disableAutoMerge");
  const readinessLane = useMutationLane(detail, "readiness");
  return enableLane.status === "submitting" || disableLane.status === "submitting" || readinessLane.status === "submitting";
}

/** The click on the bar's main button: schedule at once, otherwise arm, and merge on the confirming click. */
function pressMain(model: MergeBarModel, arming: MergeArming, actions: BarActions): void {
  const { armed } = arming;
  if (armed) {
    if (arming.confirm()) actions.merge(isBypassMerge(model) || armed.now);
    return;
  }
  if (model.action.kind === "schedule") actions.schedule();
  else arming.arm(model.action.kind === "merge-now");
}

interface PullRequestMergeBarBodyProps {
  props: PullRequestMergeBarProps;
  model: MergeBarModel;
  onSelectMethod: (method: PullRequestMergeMethod) => void;
}

function PullRequestMergeBarBody({ props, model, onSelectMethod }: PullRequestMergeBarBodyProps): ReactElement {
  const { detail, stale } = props;
  const [attempted, setAttempted] = useState<BarEffect | null>(null);
  const mainRef = useRef<HTMLButtonElement>(null);
  const failure = useBarFailure(detail, attempted);
  const busy = useBarBusy(detail);
  const arming = useMergeArming(model.method);
  const actions = barActions(props, model.method, setAttempted);
  const { armed } = arming;
  useEffect(() => {
    if (armed) mainRef.current?.focus();
  }, [armed]);

  const onEscape = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key !== "Escape" || !armed) return;
    // The pane closes on Escape; an armed bar spends it on reverting first.
    event.preventDefault();
    arming.disarm();
  };
  return (
    <div data-slot="pull-request-merge-bar" className="shrink-0" onKeyDown={onEscape}>
      {failure.error && failure.effect ? (
        <FailureNotice
          detail={detail}
          error={failure.error}
          effect={failure.effect}
          mutationTransport={props.mutationTransport}
          transport={props.transport}
          onRefresh={props.onRefresh}
        />
      ) : null}
      <div
        role="group"
        aria-label="Merge"
        className={cn("flex h-14 items-center gap-3 border-t border-border pr-3", props.isNarrow ? "pl-4" : "pl-6")}
      >
        <PullRequestMergeBarStatusView status={model.status} stale={stale} />
        <PullRequestMergeBarActionView
          action={model.action}
          method={model.method}
          methods={allowedPullRequestMergeMethods(detail)}
          armed={armed}
          blockedReason={blockedReasonFor(stale, pullRequestMutationExpected(detail) !== null)}
          held={failure.error !== null}
          busy={busy}
          mainRef={mainRef}
          onMain={() => pressMain(model, arming, actions)}
          onSelectMethod={onSelectMethod}
          onMergeNow={() => arming.arm(true)}
          onCancelAutoMerge={actions.cancel}
          onReadyForReview={actions.ready}
        />
      </div>
    </div>
  );
}

/**
 * The one-line merge bar: what the pull request is waiting on at the left, and at the right the action GitHub's
 * merge state and the viewer's permissions allow. Every merge takes two clicks on the same button, so a stray
 * click never merges. Merging again after a failure waits for Retry or Refresh, like the lifecycle dialog.
 */
export function PullRequestMergeBar(props: PullRequestMergeBarProps): ReactElement | null {
  const [selectedMethod, setSelectedMethod] = useState<PullRequestMergeMethod | null>(null);
  const model = useMergeBarModel(props, selectedMethod);
  if (!model) return null;
  return <PullRequestMergeBarBody props={props} model={model} onSelectMethod={setSelectedMethod} />;
}
