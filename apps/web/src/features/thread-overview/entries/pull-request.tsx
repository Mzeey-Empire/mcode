import { ChecksPopover } from "@/components/chat/ChecksPopover";
import { Button } from "@/components/ui/button";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { SplitButton } from "@/components/ui/split-button";
import {
  PullRequestCheckSummary,
  summaryFromChecks,
} from "@/features/pull-requests/checks/PullRequestCheckSummary";
import { paintedChecks, threadLinkChecks } from "@/features/pull-requests/checks/link-checks";
import { OverviewWatchStatus } from "@/features/pull-requests/watch/PullRequestWatchStatus";
import { usePullRequestStackMemberships } from "@/features/pull-requests/stacks/pullRequestStackStore";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import type { OverviewSubject } from "@/features/thread-overview/overview-subject";
import { useOverviewContext } from "@/features/thread-overview/overview-state";
import { registerCommand } from "@/lib/command-registry";
import { cn } from "@/lib/utils";
import { type Thread } from "@/transport";
import type { ChecksStatus } from "@mcode/contracts/github";
import { arrangeByStack } from "@mcode/contracts/models/pull-request-stack";
import {
  rankPullRequests,
  type ThreadPullRequest,
  type ThreadPullRequestState,
} from "@mcode/contracts/models/thread-pull-request";
import { CircleDashed, Plus } from "lucide-react";
import { useEffect, useMemo, useState, type MouseEvent } from "react";
import { useLinkContextMenu } from "@/features/links/link-context-menu";
import { PullRequestStateIcon } from "@/features/pull-requests/tokens/PullRequestStateIcon";
import {
  OVERVIEW_ROW_CLASS,
  OVERVIEW_SPLIT_MAIN_CLASS,
  OverviewRowIcon,
} from "@/features/thread-overview/overview-row";

/** Shared ThreadOverviewPr used by the overview entries. */
export type ThreadOverviewPr = { number: number; url: string; state: string } | null;

function lifecycleOf(state: string): ThreadPullRequestState {
  const lower = state.toLowerCase();
  return lower === "merged" || lower === "closed" || lower === "draft" ? lower : "open";
}

interface OverviewPrLink {
  number: number;
  url: string | null;
  state: ThreadPullRequestState;
  title: string | null;
  link: ThreadPullRequest | undefined;
}

function LineChecksButton({
  checks,
  lifecycle,
  open,
  onOpenChange,
}: {
  checks: ChecksStatus;
  lifecycle: ThreadPullRequestState;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <ChecksPopover checks={checks} open={open} onOpenChange={onOpenChange} className="w-auto shrink-0">
      <Button
        type="button"
        variant="ghost"
        size="compact"
        data-testid="thread-overview-pr-status"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={(event) => {
          event.stopPropagation();
          onOpenChange(!open);
        }}
        className="shrink-0 px-2"
      >
        <PullRequestCheckSummary summary={summaryFromChecks(checks)} lifecycle={lifecycle} />
      </Button>
    </ChecksPopover>
  );
}

/** The line's state glyph, number and title; the title is read aloud but hidden when only the number is known. */
function PullRequestLineLabel({ entry, name }: { entry: OverviewPrLink; name: string }) {
  return (
    <>
      <OverviewRowIcon>
        {entry.link?.repository === null ? <CircleDashed size={16} aria-hidden /> : <PullRequestStateIcon state={entry.state === "unresolved" ? null : entry.state} size={16} />}
      </OverviewRowIcon>
      <span className="shrink-0 font-mono text-caption font-normal tabular-nums text-muted">#{entry.number}</span>
      <span className={cn("text-fade min-w-0 flex-1", !entry.title?.trim() && entry.link?.repository !== null && "sr-only")}>{name}</span>
    </>
  );
}

function overviewPrName(entry: OverviewPrLink): string {
  if (entry.link?.repository === null) return "Unknown repository";
  return entry.title?.trim() || `PR #${entry.number}`;
}

function lineShowsChecks(entry: OverviewPrLink, checks: ChecksStatus | null): checks is ChecksStatus {
  return entry.state !== "merged" && entry.state !== "closed" && checks !== null;
}

function PullRequestLine({
  entry,
  threadId,
  checks,
  withCreateMenu,
  checksOpen,
  onChecksOpenChange,
  onCreatePr,
  onOpenPr,
}: {
  entry: OverviewPrLink;
  threadId: string;
  checks: ChecksStatus | null;
  withCreateMenu: boolean;
  checksOpen: boolean;
  onChecksOpenChange: (open: boolean) => void;
  onCreatePr: () => void;
  onOpenPr: (url: string, event?: MouseEvent) => void;
}) {
  const { url, number } = entry;
  const { onContextMenu, menu } = useLinkContextMenu(url, threadId);
  const name = overviewPrName(entry);
  const label = <PullRequestLineLabel entry={entry} name={name} />;
  const showChecks = lineShowsChecks(entry, checks);
  // Whatever follows the title brings its own padding, so the row's own right padding would only widen the gap the title loses.
  const trailed = withCreateMenu || showChecks || Boolean(entry.link?.watch);
  const actionProps = {
    "data-testid": "workspace-menu-open-pr",
    "aria-label": `Open pull request, ${name}`,
    className: cn(OVERVIEW_ROW_CLASS, "min-w-0 flex-1 justify-start font-medium", trailed && "pr-1", withCreateMenu && OVERVIEW_SPLIT_MAIN_CLASS),
  } as const;
  const open = (event?: MouseEvent) => {
    if (url) onOpenPr(url, event);
  };
  return (
    <div data-testid="thread-overview-pr" data-pr-number={number} className="flex items-center" onContextMenu={onContextMenu}>
      {withCreateMenu ? (
        <SplitButton
          variant="ghost"
          size="compact"
          className="min-w-0 flex-1"
          menuLabel="More pull request actions"
          menuBeside="left"
          onClick={open}
          actionProps={actionProps}
          menu={
            <DropdownMenuItem data-testid="workspace-menu-new-pr" label="Create new PR" icon={<Plus />} onClick={onCreatePr} />
          }
        >
          {label}
        </SplitButton>
      ) : (
        <Button
          type="button"
          variant="ghost"
          size="compact"
          disabled={!url}
          onClick={open}
          {...actionProps}
        >
          {label}
        </Button>
      )}
      <OverviewWatchStatus watch={entry.link?.watch} beforeChecks={showChecks} />
      {showChecks && (
        <LineChecksButton checks={checks} lifecycle={entry.state} open={checksOpen} onOpenChange={onChecksOpenChange} />
      )}
      {menu}
    </div>
  );
}

function PullRequestEntry({ thread }: { thread: Thread }) {
  const { prable, effectivePr, openPrDetail, handleOpenPr, setCreatePrOpen } = useOverviewContext();
  const cached = useWorkspaceStore((state) => threadLinkChecks(state.linkChecks, thread.id));
  const [checksOpenFor, setChecksOpenFor] = useState<number | null>(null);
  const memberships = usePullRequestStackMemberships(thread.id, thread.pull_requests);
  const entries = useMemo<OverviewPrLink[]>(() => {
    // Stacks sit together, bottom first, so the overview orders them as the panel's list does.
    const links = arrangeByStack(rankPullRequests(thread.pull_requests), memberships).map((row) => row.item);
    if (links.length > 0) {
      return links.map((link) => ({
        number: link.number, url: link.url, state: link.state, title: link.title, link,
      }));
    }
    return effectivePr
      ? [{
        number: effectivePr.number, url: effectivePr.url, state: lifecycleOf(effectivePr.state),
        title: openPrDetail?.title ?? null, link: undefined,
      }]
      : [];
  }, [effectivePr, memberships, openPrDetail, thread.pull_requests]);
  const first = entries[0];
  const firstChecks = first ? paintedChecks(first.link, cached[first.number]) : null;
  const canOpenChecks = firstChecks !== null && firstChecks.runs.length > 0;
  const firstNumber = first?.number ?? null;

  useEffect(() => {
    if (!canOpenChecks || firstNumber === null) return;
    return registerCommand({
      id: "checks.open",
      title: "Open CI checks for active thread",
      category: "Git",
      handler: () => setChecksOpenFor(firstNumber),
    });
  }, [canOpenChecks, firstNumber]);

  // Before a PR exists, the git row offers Create PR.
  if (!prable || entries.length === 0) return null;
  return (
    <div className="space-y-1">
      {entries.map((entry, index) => (
        <PullRequestLine
          key={entry.number}
          entry={entry}
          threadId={thread.id}
          checks={paintedChecks(entry.link, cached[entry.number])}
          withCreateMenu={index === 0}
          checksOpen={checksOpenFor === entry.number}
          onChecksOpenChange={(open) => setChecksOpenFor(open ? entry.number : null)}
          onCreatePr={() => setCreatePrOpen(true)}
          onOpenPr={handleOpenPr}
        />
      ))}
    </div>
  );
}

/** PullRequest block in the thread overview, preserving its existing row position. */
export function PullRequestEntryBlock({ subject }: { subject: OverviewSubject }) {
  return subject.kind === "thread" ? <PullRequestEntry thread={subject.thread} /> : null;
}
