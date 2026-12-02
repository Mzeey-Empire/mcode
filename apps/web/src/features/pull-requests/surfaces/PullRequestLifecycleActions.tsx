import type { PullRequestCapabilities, PullRequestCapability, PullRequestDetail, PullRequestMergeMethod, PullRequestReadiness } from "@mcode/contracts/pull-requests";
import {
  CircleDot,
  CircleX,
  Copy,
  Globe,
  GitFork,
  GitMerge,
  GitPullRequest,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import { MoreIcon } from "@/components/ui/icon-map";
import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import { openUrlInPreview } from "@/features/preview/navigation/open-url-in-preview";
import type { PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";
import { PullRequestLifecycleDialog } from "./PullRequestLifecycleDialog";
import { pullRequestCapabilityReason } from "./PullRequestMutationError";

type LifecycleEffect = "readiness" | "close" | "merge" | "reopen";

/**
 * Why state-changing actions are held back while the view shows data it could not refresh. The merge or
 * close would be checked against a head and permissions the view can no longer vouch for.
 */
export const STALE_ACTION_REASON = "Retry to load the current state before merging";

interface LifecycleActionReasons {
  readiness: string | null;
  close: string | null;
  merge: string | null;
  reopen: string | null;
}

interface LifecycleDialogTargets {
  targetReadiness?: PullRequestReadiness;
  initialMergeMethod?: PullRequestMergeMethod;
}

function mergeMethodLabel(method: PullRequestMergeMethod): string {
  if (method === "squash") return "Squash and merge";
  if (method === "rebase") return "Rebase and merge";
  return "Create a merge commit";
}

/** Props for the More menu of the pull request detail. */
export interface PullRequestMoreMenuProps {
  /** The thread the view belongs to. Open in in-app Browser needs it, so the screen omits that entry. */
  threadId?: string | null;
  /** Switches the Pull requests screen to this pull request. Only the right panel passes it. */
  onOpenInPullRequests?: () => void;
  /** Entries that act on the thread link or the watch (tickets 14 and 20), after the lifecycle group. */
  extraGroups?: ReactNode;
}

/** Props for remote and local actions in the persistent pull request header. */
export interface PullRequestLifecycleActionsProps extends PullRequestMoreMenuProps {
  detail: PullRequestDetail;
  capabilities: PullRequestCapabilities | null;
  placement?: "screen" | "panel";
  /** The view is showing data it could not refresh: state-changing entries are disabled until a Retry lands. */
  stale?: boolean;
  mutationTransport?: PullRequestMutationTransport;
  readTransport?: PullRequestTransport;
  onRefresh: () => Promise<boolean> | boolean;
  onRefreshClick?: () => void;
  refreshing?: boolean;
  onFork?: () => void;
  onForkInBackground?: () => void;
  forkAllowed?: boolean;
  forkUnavailableReason?: string | null;
}

function stateReason(detail: PullRequestDetail, effect: LifecycleEffect): string | null {
  if (effect === "reopen") {
    if (detail.state === "merged") return "A merged pull request cannot be reopened.";
    return detail.state === "closed" ? null : "This pull request is already open.";
  }
  return detail.state === "open" ? null : `This pull request is already ${detail.state}.`;
}

function mergeReason(detail: PullRequestDetail): string | null {
  if (detail.readiness === "draft") return "Mark this pull request ready before merging it.";
  if (detail.mergeability === "conflicting") return "Resolve merge conflicts before choosing a merge method.";
  return null;
}

function unavailableReason(
  detail: PullRequestDetail,
  capability: PullRequestCapability | null | undefined,
  effect: LifecycleEffect,
  stale: boolean,
): string | null {
  if (stale) return STALE_ACTION_REASON;
  const capabilityReason = pullRequestCapabilityReason(capability);
  if (capabilityReason) return capabilityReason;
  const reason = stateReason(detail, effect);
  if (reason) return reason;
  return effect === "merge" ? mergeReason(detail) : null;
}

function lifecycleActionReasons(
  detail: PullRequestDetail,
  capabilities: PullRequestCapabilities | null,
  stale: boolean,
): LifecycleActionReasons {
  return {
    readiness: unavailableReason(detail, capabilities?.readiness, "readiness", stale),
    close: unavailableReason(detail, capabilities?.close, "close", stale),
    merge: unavailableReason(detail, capabilities?.merge, "merge", stale),
    reopen: unavailableReason(detail, capabilities?.close, "reopen", stale),
  };
}

function nextReadinessFor(detail: PullRequestDetail): PullRequestReadiness {
  return detail.readiness === "draft" ? "ready" : "draft";
}

function readinessActionLabel(readiness: PullRequestReadiness): string {
  return readiness === "ready" ? "Ready for review" : "Convert to draft";
}

function activeCapabilityFor(
  effect: LifecycleEffect,
  capabilities: PullRequestCapabilities | null,
): PullRequestCapability | null | undefined {
  if (effect === "readiness") return capabilities?.readiness;
  if (effect === "close" || effect === "reopen") return capabilities?.close;
  return capabilities?.merge;
}

function lifecycleDialogTargets(
  effect: LifecycleEffect,
  targetReadiness: PullRequestReadiness | undefined,
  targetMergeMethod: PullRequestMergeMethod,
): LifecycleDialogTargets {
  if (effect === "readiness") return { targetReadiness };
  if (effect === "merge") return { initialMergeMethod: targetMergeMethod };
  return {};
}

function requestRefresh(
  onRefresh: () => Promise<boolean> | boolean,
  onRefreshClick: (() => void) | undefined,
): void {
  if (onRefreshClick) {
    onRefreshClick();
    return;
  }
  void onRefresh();
}

function LinkActions({
  detail,
  threadId,
  onOpenInPullRequests,
}: {
  detail: PullRequestDetail;
  threadId: string | null;
  onOpenInPullRequests: (() => void) | undefined;
}) {
  return (
    <DropdownMenuGroup>
      <DropdownMenuItem
        label="Copy link"
        icon={<Copy />}
        onClick={() => void navigator.clipboard?.writeText(detail.url)}
      />
      {onOpenInPullRequests ? (
        <DropdownMenuItem label="Open in Pull requests" icon={<GitPullRequest />} onClick={onOpenInPullRequests} />
      ) : null}
      {threadId ? (
        <DropdownMenuItem
          label="Open in in-app Browser"
          icon={<Globe />}
          onClick={() => openUrlInPreview({ url: detail.url, threadId })}
        />
      ) : null}
    </DropdownMenuGroup>
  );
}

interface LifecycleRemoteActionsProps {
  detail: PullRequestDetail;
  reasons: LifecycleActionReasons;
  onOpenReadiness: () => void;
  onOpenMerge: (method: PullRequestMergeMethod) => void;
  onOpenClose: () => void;
  onOpenReopen: () => void;
}

function MergeSubmenu({
  detail,
  reason,
  onOpenMerge,
}: {
  detail: PullRequestDetail;
  reason: string | null;
  onOpenMerge: (method: PullRequestMergeMethod) => void;
}) {
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger label="Merge" icon={<GitMerge />} disabledReason={reason} />
      <DropdownMenuSubContent className="min-w-52">
        <DropdownMenuGroup>
          {detail.mergeMethods.map((method) => (
            <DropdownMenuItem
              key={method}
              label={mergeMethodLabel(method)}
              icon={<GitMerge />}
              onClick={() => onOpenMerge(method)}
            />
          ))}
        </DropdownMenuGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** The state-changing entries: open and draft pull requests convert and close, a closed one reopens, a merged one has none. */
function LifecycleRemoteActions({
  detail,
  reasons,
  onOpenReadiness,
  onOpenMerge,
  onOpenClose,
  onOpenReopen,
}: LifecycleRemoteActionsProps) {
  if (detail.state === "merged") return null;
  if (detail.state === "closed") {
    return (
      <DropdownMenuGroup>
        <DropdownMenuItem label="Reopen" icon={<RotateCcw />} disabledReason={reasons.reopen} onClick={onOpenReopen} />
      </DropdownMenuGroup>
    );
  }
  return (
    <DropdownMenuGroup>
      <DropdownMenuItem
        label={readinessActionLabel(nextReadinessFor(detail))}
        icon={<CircleDot />}
        disabledReason={reasons.readiness}
        onClick={onOpenReadiness}
      />
      <MergeSubmenu detail={detail} reason={reasons.merge} onOpenMerge={onOpenMerge} />
      <DropdownMenuItem
        label="Close pull request"
        icon={<CircleX />}
        destructive
        disabledReason={reasons.close}
        onClick={onOpenClose}
      />
    </DropdownMenuGroup>
  );
}

function RefreshMenuItem({
  refreshing,
  onRefresh,
}: {
  refreshing: boolean;
  onRefresh: () => void;
}) {
  return (
    <DropdownMenuItem
      label="Refresh"
      icon={refreshing ? <Spinner size={16} aria-hidden /> : <RefreshCw />}
      disabledReason={refreshing ? "A refresh is already running" : null}
      onClick={onRefresh}
    />
  );
}

function ForkMenuItem({
  label,
  unavailableReason,
  onClick,
}: {
  label: string;
  unavailableReason: string | null;
  onClick: () => void;
}) {
  return (
    <DropdownMenuItem label={label} icon={<GitFork />} disabledReason={unavailableReason} onClick={onClick} />
  );
}

interface LifecycleUtilityActionsProps {
  forkAllowed: boolean;
  forkUnavailableReason: string | null;
  refreshing: boolean;
  onFork?: () => void;
  onForkInBackground?: () => void;
  onRefresh: () => void;
}

function LifecycleUtilityActions({
  forkAllowed,
  forkUnavailableReason,
  refreshing,
  onFork,
  onForkInBackground,
  onRefresh,
}: LifecycleUtilityActionsProps) {
  const forkReason = forkAllowed ? null : forkUnavailableReason ?? "Forking is unavailable";
  return (
    <DropdownMenuGroup>
      <RefreshMenuItem refreshing={refreshing} onRefresh={onRefresh} />
      {onFork ? <ForkMenuItem label="Fork" unavailableReason={forkReason} onClick={onFork} /> : null}
      {onForkInBackground ? (
        <ForkMenuItem
          label="Fork in background"
          unavailableReason={forkReason}
          onClick={onForkInBackground}
        />
      ) : null}
    </DropdownMenuGroup>
  );
}

interface LifecycleActionDialogProps {
  activeEffect: LifecycleEffect | null;
  capabilities: PullRequestCapabilities | null;
  detail: PullRequestDetail;
  threadId: string | null;
  mutationTransport?: PullRequestMutationTransport;
  readTransport?: PullRequestTransport;
  targetMergeMethod: PullRequestMergeMethod;
  targetReadiness: PullRequestReadiness | undefined;
  onRefresh: () => Promise<boolean> | boolean;
  onClose: () => void;
}

function LifecycleActionDialog({
  activeEffect,
  capabilities,
  detail,
  threadId,
  mutationTransport,
  readTransport,
  targetMergeMethod,
  targetReadiness,
  onRefresh,
  onClose,
}: LifecycleActionDialogProps) {
  if (!activeEffect) return null;
  const targets = lifecycleDialogTargets(activeEffect, targetReadiness, targetMergeMethod);
  return (
    <PullRequestLifecycleDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      detail={detail}
      effect={activeEffect}
      capability={activeCapabilityFor(activeEffect, capabilities)}
      mutationTransport={mutationTransport}
      readTransport={readTransport}
      onRefresh={onRefresh}
      {...(threadId ? { threadId } : {})}
      {...targets}
    />
  );
}

/**
 * The More menu: link actions, then the actions for the pull request's state, then the actions that act on the
 * thread link or watch, then Refresh and Fork. While the view is stale, the state-changing entries are disabled
 * with the reason on hover and for assistive technology, so neither a click nor the keyboard can run them.
 */
export function PullRequestLifecycleActions({
  detail,
  capabilities,
  placement = "screen",
  stale = false,
  threadId = null,
  onOpenInPullRequests,
  extraGroups,
  mutationTransport,
  readTransport,
  onRefresh,
  onRefreshClick,
  refreshing = false,
  onFork,
  onForkInBackground,
  forkAllowed = false,
  forkUnavailableReason = null,
}: PullRequestLifecycleActionsProps) {
  const [activeEffect, setActiveEffect] = useState<LifecycleEffect | null>(null);
  const [targetReadiness, setTargetReadiness] = useState<PullRequestReadiness>();
  const [targetMergeMethod, setTargetMergeMethod] = useState<PullRequestMergeMethod>(detail.defaultMergeMethod);
  const reasons = lifecycleActionReasons(detail, capabilities, stale);
  const openFromPanel = placement === "panel" ? onOpenInPullRequests : undefined;
  const remoteActions = (
    <LifecycleRemoteActions
      detail={detail}
      reasons={reasons}
      onOpenReadiness={() => {
        setTargetReadiness(nextReadinessFor(detail));
        setActiveEffect("readiness");
      }}
      onOpenMerge={(method) => {
        setTargetMergeMethod(method);
        setActiveEffect("merge");
      }}
      onOpenClose={() => setActiveEffect("close")}
      onOpenReopen={() => setActiveEffect("reopen")}
    />
  );

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-compact"
              className="text-muted"
              aria-label="Pull request actions"
            >
              <MoreIcon size={14} aria-hidden />
            </Button>
          }
        />
        <DropdownMenuContent align="end" sideOffset={4} className="min-w-64">
          <LinkActions detail={detail} threadId={threadId} onOpenInPullRequests={openFromPanel} />
          {detail.state === "merged" ? null : <DropdownMenuSeparator />}
          {remoteActions}
          {extraGroups ? (
            <>
              <DropdownMenuSeparator />
              {extraGroups}
            </>
          ) : null}
          <DropdownMenuSeparator />
          <LifecycleUtilityActions
            forkAllowed={forkAllowed}
            forkUnavailableReason={forkUnavailableReason}
            refreshing={refreshing}
            onFork={onFork}
            onForkInBackground={onForkInBackground}
            onRefresh={() => requestRefresh(onRefresh, onRefreshClick)}
          />
        </DropdownMenuContent>
      </DropdownMenu>

      <LifecycleActionDialog
        activeEffect={activeEffect}
        capabilities={capabilities}
        detail={detail}
        threadId={threadId}
        mutationTransport={mutationTransport}
        readTransport={readTransport}
        targetMergeMethod={targetMergeMethod}
        targetReadiness={targetReadiness}
        onRefresh={onRefresh}
        onClose={() => setActiveEffect(null)}
      />
    </>
  );
}
