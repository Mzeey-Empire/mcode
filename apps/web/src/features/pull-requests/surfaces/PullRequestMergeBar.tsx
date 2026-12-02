import type { PullRequestStack, StackMergeScope } from "@mcode/contracts/models/pull-request-stack";
import type {
  PullRequestCapabilities,
  PullRequestDetail,
  PullRequestMergeMethod,
  PullRequestMutationError as MutationError,
  PullRequestMutationExpected,
} from "@mcode/contracts/pull-requests";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import { useShallow } from "zustand/shallow";
import { cn } from "@/lib/utils";
import type { PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";
import { useMergeArming, type MergeArming } from "../hooks/useMergeArming";
import { useStackTargetExpected } from "../hooks/useStackTargetExpected";
import {
  allowedPullRequestMergeMethods,
  derivePullRequestMergeBar,
  type PullRequestMergeBar as MergeBarModel,
  type PullRequestMergeBarStack,
} from "../lib/pull-request-merge-bar";
import { usePullRequestDetailStack } from "../stacks/usePullRequestDetailStack";
import { selectPullRequestSummaryResources } from "../state/pull-request-detail-selectors";
import { usePullRequestDetailStore } from "../state/pullRequestDetailStore";
import { selectPullRequestMutationLane, selectPullRequestOutcomeUnknownLane } from "../state/pull-request-mutation-selectors";
import {
  usePullRequestMutationStore,
  type PullRequestMutationEffect,
  type PullRequestMutationLane,
} from "../state/pullRequestMutationStore";
import { STALE_ACTION_REASON } from "./PullRequestLifecycleActions";
import { PullRequestMergeBarActionView, PullRequestMergeBarStatusView } from "./PullRequestMergeBarParts";
import { PullRequestMutationError, pullRequestMutationExpected } from "./PullRequestMutationError";

/** Props for the one-line merge bar docked under a pull request's tabs. */
export interface PullRequestMergeBarProps {
  detail: PullRequestDetail;
  /** The detail store key, which names the checks the bar words its left side from. */
  identityKey: string;
  /** The thread whose links a stack merge should refresh at once, or null on the Pull requests screen. */
  threadId?: string | null;
  capabilities: PullRequestCapabilities | null;
  /** The view is showing data it could not refresh: every action waits for a Retry to land. */
  stale: boolean;
  isNarrow: boolean;
  mutationTransport?: PullRequestMutationTransport;
  transport?: PullRequestTransport;
  onRefresh: () => Promise<boolean>;
}

const BAR_EFFECTS = ["merge", "mergeStack", "enableAutoMerge", "disableAutoMerge", "readiness"] as const;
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

interface ActionReadiness {
  readonly stale: boolean;
  /** The snapshot the action confirms is known: this pull request's, or a stack target's. */
  readonly hasExpected: boolean;
  /** The pull request a stack merge is asked for when it is not the one on screen, otherwise null. */
  readonly remoteTarget: number | null;
  readonly targetUnavailable: boolean;
}

function blockedReasonFor({ stale, hasExpected, remoteTarget, targetUnavailable }: ActionReadiness): string | null {
  if (stale) return STALE_ACTION_REASON;
  if (hasExpected) return null;
  if (remoteTarget === null) return "The pull request's commits are still loading.";
  return targetUnavailable ? `Could not read #${remoteTarget}. Refresh to try again.` : `Reading #${remoteTarget}, the top of the stack.`;
}

interface BarActions {
  merge: (bypass: boolean) => void;
  mergeStack: (stack: PullRequestMergeBarStack) => void;
  schedule: () => void;
  cancel: () => void;
  ready: () => void;
}

/**
 * Merge through GitHub's stack merge, which takes every unmerged pull request up to the target. The lane stays
 * on the pull request on screen, so the bar that started the merge shows its progress and its failure.
 */
function mergeStackAction(
  props: PullRequestMergeBarProps,
  method: PullRequestMergeMethod,
  targetExpected: PullRequestMutationExpected | null,
  onAttempt: (effect: BarEffect) => void,
): (stack: PullRequestMergeBarStack) => void {
  const { detail, mutationTransport, transport, threadId } = props;
  return (stack) => {
    const target = stack.members.at(-1);
    if (!targetExpected || target === undefined) return;
    onAttempt("mergeStack");
    void usePullRequestMutationStore.getState().mergeStack(
      {
        identity: { ...detail.identity, number: target },
        expected: targetExpected,
        method,
        members: [...stack.members],
        ...(threadId ? { threadId } : {}),
      },
      { mutationTransport, readTransport: transport },
      detail.identity,
    );
  };
}

function barActions(
  props: PullRequestMergeBarProps,
  method: PullRequestMergeMethod,
  targetExpected: PullRequestMutationExpected | null,
  onAttempt: (effect: BarEffect) => void,
): BarActions {
  const { detail, mutationTransport, transport } = props;
  const expected = pullRequestMutationExpected(detail);
  const mergeStack = mergeStackAction(props, method, targetExpected, onAttempt);
  if (!expected) return { merge: () => {}, mergeStack, schedule: () => {}, cancel: () => {}, ready: () => {} };
  const dependencies = { mutationTransport, readTransport: transport };
  const store = () => usePullRequestMutationStore.getState();
  const base = { identity: detail.identity, expected };
  return {
    mergeStack,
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
function useBarFailure(detail: PullRequestDetail, attempted: BarEffect | null): BarFailure {
  const attemptedSelector = useMemo(
    () => selectPullRequestMutationLane(detail.identity, attempted ?? "merge"),
    [attempted, detail.identity],
  );
  const attemptedLane = usePullRequestMutationStore(attemptedSelector);
  const unknownSelector = useMemo(() => selectPullRequestOutcomeUnknownLane(detail.identity), [detail.identity]);
  const unknownLane = usePullRequestMutationStore(unknownSelector);
  if (unknownLane?.error) return { error: unknownLane.error, effect: unknownLane.effect, blockingNumber: null };
  if (attempted && attemptedLane.error) {
    return { error: attemptedLane.error, effect: attempted, blockingNumber: blockingNumberOf(attemptedLane) };
  }
  return { error: null, effect: null, blockingNumber: null };
}

interface BarFailure {
  readonly error: MutationError | null;
  readonly effect: PullRequestMutationEffect | null;
  /** The pull request that stopped a stack merge, when GitHub named one. */
  readonly blockingNumber: number | null;
}

function blockingNumberOf(lane: PullRequestMutationLane): number | null {
  const { result } = lane;
  return result && !result.ok && "blockingNumber" in result ? (result.blockingNumber ?? null) : null;
}

interface FailureNoticeProps {
  detail: PullRequestDetail;
  error: MutationError;
  effect: PullRequestMutationEffect;
  blockingNumber: number | null;
  mutationTransport?: PullRequestMutationTransport;
  transport?: PullRequestTransport;
  onRefresh: () => Promise<boolean>;
}

/**
 * Names the pull request that stopped a stack merge and says nothing merged. An unconfirmed outcome says neither,
 * because the group may have merged.
 */
function stackFailurePrefix(effect: PullRequestMutationEffect, error: MutationError, blockingNumber: number | null): string | undefined {
  if (effect !== "mergeStack" || error.conflictReason === "outcome_unknown") return undefined;
  const nothing = "None of its pull requests merged.";
  return blockingNumber === null ? `The stack did not merge. ${nothing}` : `#${blockingNumber} blocked the stack. ${nothing}`;
}

function FailureNotice({ detail, error, effect, blockingNumber, mutationTransport, transport, onRefresh }: FailureNoticeProps): ReactElement {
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
  return (
    <PullRequestMutationError
      error={error}
      prefix={stackFailurePrefix(effect, error, blockingNumber)}
      onRetry={retry}
      onRefresh={() => void refresh()}
    />
  );
}

interface MergeProgress {
  readonly merging: boolean;
  /** GitHub's merge queue took the stack, and the pull request has not merged yet. */
  readonly queued: boolean;
}

function wasEnqueued(lane: PullRequestMutationLane): boolean {
  const { result } = lane;
  return lane.status === "accepted" && result?.ok === true && result.effect === "mergeStack" && result.outcome === "enqueued";
}

/** A merge of either kind that was sent and whose pull request still shows open. */
function mergeProgress(merge: PullRequestMutationLane, stack: PullRequestMutationLane, state: PullRequestDetail["state"]): MergeProgress {
  const open = state === "open";
  const queued = open && wasEnqueued(stack);
  const submitting = merge.status === "submitting" || stack.status === "submitting";
  const accepted = open && (merge.status === "accepted" || stack.status === "accepted");
  return { merging: !queued && (submitting || accepted), queued };
}

function useMergeBarModel(
  props: PullRequestMergeBarProps,
  selectedMethod: PullRequestMergeMethod | null,
  stack: PullRequestStack | null,
  stackScope: StackMergeScope,
): MergeBarModel | null {
  const { detail, capabilities, stale } = props;
  const mergeLane = useMutationLane(detail, "merge");
  const stackLane = useMutationLane(detail, "mergeStack");
  const checks = useFailingCheckNames(props.identityKey, detail.checks.failing, props.transport);
  const { merging, queued } = mergeProgress(mergeLane, stackLane, detail.state);  return derivePullRequestMergeBar({
    detail,
    selectedMethod,
    mergeCapabilityAllowed: capabilities?.merge?.allowed === true,
    readinessCapabilityAllowed: capabilities?.readiness?.allowed === true,
    checks,
    merging,
    queued,
    stale,
    stack,
    stackScope,
  });
}

function useBarBusy(detail: PullRequestDetail): boolean {
  const enableLane = useMutationLane(detail, "enableAutoMerge");
  const disableLane = useMutationLane(detail, "disableAutoMerge");
  const readinessLane = useMutationLane(detail, "readiness");
  return enableLane.status === "submitting" || disableLane.status === "submitting" || readinessLane.status === "submitting";
}

function pressMain(model: MergeBarModel, arming: MergeArming, actions: BarActions): void {
  const { armed } = arming;
  if (armed) {
    if (!arming.confirm()) return;
    if (model.stack && model.action.kind === "merge") actions.mergeStack(model.stack);
    else actions.merge(isBypassMerge(model) || armed.now);
    return;
  }
  if (model.action.kind === "schedule") actions.schedule();
  else arming.arm(model.action.kind === "merge-now");
}

/**
 * The pull request a stack merge is asked for, and whether the bar has the snapshot to confirm it against. It is
 * the top of what the merge takes, which is a pull request other than the one on screen when the whole stack is
 * chosen from a lower one.
 */
function useStackTarget(props: PullRequestMergeBarProps, model: MergeBarModel) {
  const { detail } = props;
  const mergesStack = model.stack !== null && model.action.kind === "merge";
  const target = mergesStack ? (model.stack?.members.at(-1) ?? null) : null;
  const read = useStackTargetExpected(detail, target, props.transport);
  const remote = target !== null && target !== detail.identity.number ? target : null;
  return { mergesStack, remote, read };
}

interface PullRequestMergeBarBodyProps {
  props: PullRequestMergeBarProps;
  model: MergeBarModel;
  onSelectMethod: (method: PullRequestMergeMethod) => void;
  onSelectScope: (scope: StackMergeScope) => void;
}

function PullRequestMergeBarBody({ props, model, onSelectMethod, onSelectScope }: PullRequestMergeBarBodyProps): ReactElement {
  const { detail, stale } = props;
  const [attempted, setAttempted] = useState<BarEffect | null>(null);
  const mainRef = useRef<HTMLButtonElement>(null);
  const failure = useBarFailure(detail, attempted);
  const busy = useBarBusy(detail);
  // The scope is part of the key, so choosing another one disarms: the label named the merge it was armed for.
  const arming = useMergeArming(`${model.method}:${model.stack?.members.join("-") ?? ""}`);
  const { mergesStack, remote, read } = useStackTarget(props, model);
  const actions = barActions(props, model.method, read.expected, setAttempted);
  const hasExpected = mergesStack ? read.expected !== null : pullRequestMutationExpected(detail) !== null;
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
          blockingNumber={failure.blockingNumber}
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
          blockedReason={blockedReasonFor({ stale, hasExpected, remoteTarget: remote, targetUnavailable: read.unavailable })}
          held={failure.error !== null}
          busy={busy}
          mainRef={mainRef}
          onMain={() => pressMain(model, arming, actions)}
          onSelectMethod={onSelectMethod}
          stack={model.stack}
          onSelectScope={onSelectScope}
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
  const [selectedScope, setSelectedScope] = useState<StackMergeScope>("pull-request");
  const stack = usePullRequestDetailStack(props.detail, props.threadId ?? null);
  const model = useMergeBarModel(props, selectedMethod, stack, selectedScope);
  if (!model) return null;
  return (
    <PullRequestMergeBarBody
      props={props}
      model={model}
      onSelectMethod={setSelectedMethod}
      onSelectScope={setSelectedScope}
    />
  );
}
