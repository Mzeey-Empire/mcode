import type { PullRequestCapabilities, PullRequestDetail, PullRequestIdentity } from "@mcode/contracts/pull-requests";
import { ArrowLeft, Info, X } from "lucide-react";
import { type ReactNode, type Ref } from "react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";
import type { PullRequestKnownHead } from "./pull-request-known-head";
import { PullRequestIdentityLead, pullRequestRepositoryName, pullRequestVisualState } from "./PullRequestIdentityLead";
import { PullRequestLifecycleActions, type PullRequestMoreMenuProps } from "./PullRequestLifecycleActions";

/** Where the detail view is shown: the Pull requests screen's pane, or a tab of the right panel. */
export type PullRequestDetailPlacement = "screen" | "panel";

/** Props for the pinned identity row above the pull request detail. */
export interface PullRequestDetailToolbarProps {
  /** Which pull request this is. It is always known, even when nothing else has loaded. */
  identity: Pick<PullRequestIdentity, "owner" | "repository" | "number">;
  /** What is known about the pull request now: the loaded detail, or the identity lookup that opened the tab. */
  model: PullRequestKnownHead | PullRequestDetail | null;
  detail?: PullRequestDetail | null;
  /** The pull request could not be read: the row names it by repository and number, without a title. */
  unavailable?: boolean;
  placement: PullRequestDetailPlacement;
  /** The repository the thread works in, lowercased. Null on the screen, which has no thread. */
  ownRepository?: string | null;
  isNarrow?: boolean;
  onBack?: () => void;
  backButtonRef?: Ref<HTMLButtonElement>;
  onClose?: () => void;
  capabilities?: PullRequestCapabilities | null;
  mutationTransport?: PullRequestMutationTransport;
  readTransport?: PullRequestTransport;
  onRefresh?: () => Promise<boolean> | boolean;
  onRefreshClick?: () => void;
  refreshing?: boolean;
  /** The view is showing data it could not refresh, so actions that depend on current state are held back. */
  stale?: boolean;
  /** Opens a composer that forks the pull request into a task. */
  onFork?: () => void;
  /** Opens the same fork composer while keeping the pull request visible. */
  onForkInBackground?: () => void;
  /** Whether the pull request can be forked into a local task. */
  forkAllowed?: boolean;
  /** Explains why pull request forking is unavailable. */
  forkUnavailableReason?: string | null;
  /** Where the stack chip goes (ticket 23). */
  stackSlot?: ReactNode;
  /** Where Link to thread goes for an unlinked pull request of this thread's repository (ticket 20). */
  threadLinkSlot?: ReactNode;
  /** Where the watching eye goes (ticket 14). */
  watchSlot?: ReactNode;
  /** Menu entries that act on the link or the watch (tickets 14 and 20), shown after the lifecycle group. */
  moreMenu?: Pick<PullRequestMoreMenuProps, "threadId" | "onOpenInPullRequests" | "extraGroups">;
}

function AnotherRepository({ repository, ownRepository }: { repository: string; ownRepository: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-caption text-muted" />}
      >
        <Info aria-hidden className="size-3.5" />
        Another repository
      </TooltipTrigger>
      <TooltipContent>
        {`Only ${ownRepository} pull requests can link to this thread. This one is in ${repository}.`}
      </TooltipContent>
    </Tooltip>
  );
}

function BackAction({ isNarrow, onBack, backButtonRef }: Pick<PullRequestDetailToolbarProps, "isNarrow" | "onBack" | "backButtonRef">) {
  if (!isNarrow || !onBack) return null;
  return (
    <Button ref={backButtonRef} type="button" variant="ghost" size="icon-compact" aria-label="Back to pull requests" className="text-muted" onClick={onBack}>
      <ArrowLeft size={14} aria-hidden />
    </Button>
  );
}

function CloseAction({ placement, isNarrow, onClose }: Pick<PullRequestDetailToolbarProps, "placement" | "isNarrow" | "onClose">) {
  if (placement !== "screen" || isNarrow || !onClose) return null;
  return (
    <Button type="button" variant="ghost" size="icon-compact" aria-label="Close pull request detail" className="text-muted" onClick={onClose}>
      <X size={14} aria-hidden />
    </Button>
  );
}

function ToolbarIdentity(props: PullRequestDetailToolbarProps) {
  const { identity, model, unavailable, ownRepository } = props;
  const known = unavailable || !model ? null : model;
  return (
    <PullRequestIdentityLead
      identity={identity}
      title={known ? known.title : null}
      state={known ? pullRequestVisualState(known.state, known.readiness) : "unresolved"}
      url={model?.url ?? null}
      ownRepository={ownRepository ?? null}
      unavailable={unavailable === true}
    />
  );
}

function ToolbarLinkState(props: PullRequestDetailToolbarProps) {
  const { identity, placement, ownRepository, threadLinkSlot } = props;
  const repository = pullRequestRepositoryName(identity).toLowerCase();
  if (placement === "panel" && ownRepository && repository !== ownRepository) {
    return <AnotherRepository repository={repository} ownRepository={ownRepository} />;
  }
  return <>{threadLinkSlot}</>;
}

function ToolbarMenu(props: PullRequestDetailToolbarProps) {
  const { detail, capabilities, onRefresh, moreMenu } = props;
  if (!detail || capabilities === undefined || !onRefresh) return null;
  return (
    <PullRequestLifecycleActions
      detail={detail}
      capabilities={capabilities}
      placement={props.placement}
      stale={props.stale ?? false}
      mutationTransport={props.mutationTransport}
      readTransport={props.readTransport}
      onRefresh={onRefresh}
      onRefreshClick={props.onRefreshClick}
      refreshing={props.refreshing ?? false}
      onFork={props.onFork}
      onForkInBackground={props.onForkInBackground}
      forkAllowed={props.forkAllowed ?? false}
      forkUnavailableReason={props.forkUnavailableReason ?? null}
      {...moreMenu}
    />
  );
}

/**
 * The pinned row above the pull request detail: identity on the left, then the stack chip, whether the
 * pull request can link to this thread, the watching eye, and More. On the screen it also holds Close, and
 * in the narrow layout a Back button, because there the detail replaces the list.
 */
export function PullRequestDetailToolbar(props: PullRequestDetailToolbarProps) {
  return (
    <header aria-label="Pull request detail" className="flex h-10 shrink-0 items-center gap-2 px-2">
      <BackAction isNarrow={props.isNarrow} onBack={props.onBack} backButtonRef={props.backButtonRef} />
      <ToolbarIdentity {...props} />
      {props.stackSlot}
      {/* Until the detail arrives the row is identity alone, so a control for a state it cannot yet vouch for does not flash in. */}
      {props.detail ? <ToolbarLinkState {...props} /> : null}
      {props.detail ? props.watchSlot : null}
      <ToolbarMenu {...props} />
      <CloseAction placement={props.placement} isNarrow={props.isNarrow} onClose={props.onClose} />
    </header>
  );
}
