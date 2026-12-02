import type { PullRequestCapability, PullRequestDetail, PullRequestMutationError as PullRequestMutationErrorValue, PullRequestReadiness } from "@mcode/contracts/pull-requests";
import {
  GitBranch,
  GitPullRequest,
} from "lucide-react";
import { ErrorIcon } from "@/components/ui/icon-map";
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "@/components/ui/dialog";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Spinner } from "@/components/ui/spinner";
import {
  selectPullRequestMutationLane,
  selectPullRequestOutcomeUnknownLane,
} from "@/features/pull-requests/state/pull-request-mutation-selectors";
import {
  usePullRequestMutationStore,
  type PullRequestMutationEffect,
} from "@/features/pull-requests/state/pullRequestMutationStore";
import type { PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";
import {
  PullRequestMutationError,
  pullRequestCapabilityReason,
  pullRequestMutationExpected,
} from "./PullRequestMutationError";

type LifecycleEffect = Extract<
  PullRequestMutationEffect,
  "readiness" | "close" | "reopen"
>;

/** Props for one effect-specific pull request lifecycle confirmation. */
export interface PullRequestLifecycleDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  detail: PullRequestDetail;
  effect: LifecycleEffect;
  targetReadiness?: PullRequestReadiness;
  /** The thread whose stored link a Reopen refreshes at once; absent on the Pull requests screen. */
  threadId?: string;
  capability: PullRequestCapability | null | undefined;
  mutationTransport?: PullRequestMutationTransport;
  readTransport?: PullRequestTransport;
  onRefresh: () => Promise<boolean> | boolean;
}

function effectTitle(
  effect: LifecycleEffect,
  targetReadiness: PullRequestReadiness | undefined,
): string {
  if (effect === "close") return "Close pull request";
  if (effect === "reopen") return "Reopen pull request";
  return targetReadiness === "ready"
    ? "Mark ready for review"
    : "Convert to draft";
}

function effectDescription(
  effect: LifecycleEffect,
  targetReadiness: PullRequestReadiness | undefined,
): string {
  if (effect === "close")
    return "Close this pull request on GitHub without deleting its local Review task.";
  if (effect === "reopen") return "Reopen this closed pull request on GitHub.";
  return targetReadiness === "ready"
    ? "Publish this draft as ready for review on GitHub."
    : "Move this pull request back to draft state on GitHub.";
}

function confirmLabel(
  effect: LifecycleEffect,
  targetReadiness: PullRequestReadiness | undefined,
): string {
  if (effect === "close") return "Close pull request";
  if (effect === "reopen") return "Reopen pull request";
  return targetReadiness === "ready" ? "Mark ready" : "Convert to draft";
}

function lifecycleUnavailableReason(
  detail: PullRequestDetail,
  capability: PullRequestCapability | null | undefined,
  expected: NonNullable<ReturnType<typeof pullRequestMutationExpected>> | null,
  effect: LifecycleEffect,
): string | null {
  const capabilityReason = pullRequestCapabilityReason(capability);
  if (capabilityReason) return capabilityReason;
  const stateReason = lifecycleStateReason(detail, effect);
  if (stateReason) return stateReason;
  if (!expected) return "Base or head commit identity is unavailable.";
  return null;
}

function lifecycleStateReason(detail: PullRequestDetail, effect: LifecycleEffect): string | null {
  if (effect !== "reopen") {
    return detail.state === "open" ? null : `This pull request is already ${detail.state}.`;
  }
  if (detail.state === "merged") return "A merged pull request cannot be reopened.";
  return detail.state === "open" ? "This pull request is already open." : null;
}

interface LifecycleMutationInput {
  effect: LifecycleEffect;
  detail: PullRequestDetail;
  expected: NonNullable<ReturnType<typeof pullRequestMutationExpected>>;
  targetReadiness: PullRequestReadiness;
  threadId?: string;
  mutationTransport?: PullRequestMutationTransport;
  readTransport?: PullRequestTransport;
}

async function submitLifecycleEffect({
  effect,
  threadId,
  detail,
  expected,
  targetReadiness,
  mutationTransport,
  readTransport,
}: LifecycleMutationInput) {
  const dependencies = { mutationTransport, readTransport };
  const store = usePullRequestMutationStore.getState();
  if (effect === "readiness") {
    return store.setReadiness(
      { identity: detail.identity, expected, readiness: targetReadiness },
      dependencies,
    );
  }
  if (effect === "close") {
    return store.close({ identity: detail.identity, expected }, dependencies);
  }
  return store.reopen({ identity: detail.identity, expected, ...(threadId ? { threadId } : {}) }, dependencies);
}

function LifecycleDialogHeader({
  effect,
  targetReadiness,
}: {
  effect: LifecycleEffect;
  targetReadiness: PullRequestReadiness | undefined;
}) {
  const title = effectTitle(effect, targetReadiness);
  return (
    <header className="flex items-start gap-3 bg-page px-5 py-4 pr-12">
      <GitPullRequest size={18} aria-hidden className="mt-0.5 shrink-0 text-primary/85" />
      <div className="min-w-0">
        <DialogTitle className="text-sm">{title}</DialogTitle>
        <DialogDescription className="mt-1 text-xs leading-5">
          {effectDescription(effect, targetReadiness)}
        </DialogDescription>
      </div>
    </header>
  );
}

function LifecycleSnapshot({
  detail,
  title,
}: {
  detail: PullRequestDetail;
  title: string;
}) {
  const repository = `${detail.identity.owner}/${detail.identity.repository}`;
  return (
    <div className="bg-page/65 px-4 py-3">
      <p className="font-mono text-xs uppercase tracking-widest text-muted">
        Remote effect
      </p>
      <p className="mt-2 text-sm font-medium text-ink/90">
        {repository} #{detail.identity.number}
      </p>
      <div className="mt-2 flex min-w-0 items-center gap-2 font-mono text-xs text-muted">
        <GitBranch size={13} aria-hidden />
        <span className="text-fade">{detail.base.name}</span>
        <span aria-hidden className="opacity-45">←</span>
        <span className="text-fade text-ink/85">{detail.head.name}</span>
        {detail.head.oid ? <span className="ml-auto shrink-0 tabular-nums">{detail.head.oid.slice(0, 8)}</span> : null}
      </div>
      <p className="mt-2 text-xs text-muted">
        Effect: <span className="text-ink/85">{title}</span>
      </p>
    </div>
  );
}

function ReadinessDetails({
  current,
  target,
}: {
  current: PullRequestReadiness;
  target: PullRequestReadiness | undefined;
}) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
      <dt className="text-muted">Current</dt>
      <dd className="capitalize text-ink/85">{current}</dd>
      <dt className="text-muted">After confirmation</dt>
      <dd className="capitalize text-ink/85">{target}</dd>
    </dl>
  );
}

function LifecycleReason({ reason }: { reason: string }) {
  return (
    <p role="status" className="flex items-start gap-2 bg-primary/8 px-3 py-2.5 text-xs text-muted">
      <ErrorIcon size={13} aria-hidden className="mt-0.5 shrink-0 text-primary/80" />
      {reason}
    </p>
  );
}

function LifecycleFeedback({
  displayedError,
  localError,
  submitting,
  unavailableReason,
  onRefresh,
  onRetry,
}: {
  displayedError: PullRequestMutationErrorValue | null;
  localError: string | null;
  submitting: boolean;
  unavailableReason: string | null;
  onRefresh: () => void;
  onRetry: () => void;
}) {
  return (
    <>
      {unavailableReason ? <LifecycleReason reason={unavailableReason} /> : null}
      {localError ? <p role="alert" className="text-xs text-destructive">{localError}</p> : null}
      {displayedError ? (
        <PullRequestMutationError
          error={displayedError}
          busy={submitting}
          onRetry={onRetry}
          onRefresh={onRefresh}
        />
      ) : null}
    </>
  );
}

function LifecycleDialogFooter({
  effect,
  mutationBlocked,
  targetReadiness,
  localError,
  unavailableReason,
  submitting,
  onCancel,
  onSubmit,
}: {
  effect: LifecycleEffect;
  mutationBlocked: boolean;
  targetReadiness: PullRequestReadiness | undefined;
  localError: string | null;
  unavailableReason: string | null;
  submitting: boolean;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  return (
    <DialogFooter className="m-0 flex-row justify-end rounded-none bg-page/65 px-5 py-3.5">
      <Button type="button" variant="ghost" disabled={submitting} onClick={onCancel}>
        Cancel
      </Button>
      <Button
        type="button"
        variant={effect === "close" ? "destructive" : "default"}
        disabled={mutationBlocked || Boolean(unavailableReason) || Boolean(localError)}
        onClick={onSubmit}
      >
        {submitting ? <><Spinner size={12} aria-hidden />Applying effect</> : confirmLabel(effect, targetReadiness)}
      </Button>
    </DialogFooter>
  );
}

/** Confirm one readiness, close, or reopen effect against the visible snapshot. */
export function PullRequestLifecycleDialog({
  open,
  onOpenChange,
  detail,
  effect,
  targetReadiness,
  threadId,
  capability,
  mutationTransport,
  readTransport,
  onRefresh,
}: PullRequestLifecycleDialogProps) {
  const laneSelector = useMemo(
    () => selectPullRequestMutationLane(detail.identity, effect),
    [detail.identity, effect],
  );
  const lane = usePullRequestMutationStore(laneSelector);
  const unknownSelector = useMemo(
    () => selectPullRequestOutcomeUnknownLane(detail.identity),
    [detail.identity],
  );
  const outcomeUnknownLane = usePullRequestMutationStore(unknownSelector);
  const displayedError = outcomeUnknownLane?.error ?? lane.error;
  const [localError, setLocalError] = useState<string | null>(null);
  const expected = pullRequestMutationExpected(detail);
  const submitting = lane.status === "submitting";
  const mutationBlocked =
    submitting || lane.status === "error" || Boolean(outcomeUnknownLane);
  const unavailableReason = lifecycleUnavailableReason(
    detail,
    capability,
    expected,
    effect,
  );

  useEffect(() => {
    if (!open) return;
    // oxlint-disable-next-line react/set-state-in-effect -- Opening a lifecycle dialog clears the previous attempt's error.
    setLocalError(null);
    usePullRequestMutationStore.getState().clearLane(detail.identity, effect);
  }, [effect, detail.identity, open]);

  const close = (nextOpen: boolean): void => {
    if (submitting) return;
    onOpenChange(nextOpen);
  };

  const submit = async (): Promise<void> => {
    if (mutationBlocked || unavailableReason || !expected) return;
    if (effect === "readiness" && !targetReadiness) {
      setLocalError("Requested readiness is unavailable.");
      return;
    }
    setLocalError(null);
    const result = await submitLifecycleEffect({
      effect,
      detail,
      expected,
      targetReadiness: targetReadiness!,
      threadId,
      mutationTransport,
      readTransport,
    });
    if (result.ok) onOpenChange(false);
  };

  const retry = async (): Promise<void> => {
    const result = await usePullRequestMutationStore
      .getState()
      .retry(detail.identity, effect, { mutationTransport, readTransport });
    if (result?.ok) onOpenChange(false);
  };

  const refresh = async (): Promise<void> => {
    const store = usePullRequestMutationStore.getState();
    if (outcomeUnknownLane) {
      const acknowledged = await store.acknowledgeOutcomeUnknownAfterRefresh(
        detail.identity,
        onRefresh,
      );
      if (acknowledged) onOpenChange(false);
      return;
    }
    if (await onRefresh()) store.clearLane(detail.identity, effect);
  };

  const title = effectTitle(effect, targetReadiness);
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        showCloseButton={!submitting}
        className="max-h-[90vh] w-[min(94vw,560px)] gap-0 overflow-hidden p-0 sm:max-w-[560px]"
        aria-busy={submitting || undefined}
      >
        <LifecycleDialogHeader effect={effect} targetReadiness={targetReadiness} />

        <ScrollArea className="min-h-0 max-h-[65vh]">
          <div className="space-y-4 px-5 py-4">
            <LifecycleSnapshot detail={detail} title={title} />

            {effect === "readiness" ? (
              <ReadinessDetails current={detail.readiness} target={targetReadiness} />
            ) : null}

            <LifecycleFeedback
              displayedError={displayedError}
              localError={localError}
              submitting={submitting}
              unavailableReason={unavailableReason}
              onRetry={() => void retry()}
              onRefresh={() => void refresh()}
            />
          </div>
        </ScrollArea>

        <LifecycleDialogFooter
          effect={effect}
          mutationBlocked={mutationBlocked}
          targetReadiness={targetReadiness}
          localError={localError}
          unavailableReason={unavailableReason}
          submitting={submitting}
          onCancel={() => close(false)}
          onSubmit={() => void submit()}
        />
      </DialogContent>
    </Dialog>
  );
}
