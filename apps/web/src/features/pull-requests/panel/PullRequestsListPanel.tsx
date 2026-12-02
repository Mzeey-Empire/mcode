import { ArrowRight, CircleDashed, GitPullRequest, Unlink } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import { PanelHeaderSlot, PanelTitle } from "@/components/panels/shell/PanelHeader";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { createTooltipHandle, Tooltip, TooltipContent, type TooltipHandle } from "@/components/ui/tooltip";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { getPullRequestStateVisual } from "@/lib/pr-status";
import { cn } from "@/lib/utils";
import { useDiffStore } from "@/stores/diffStore";
import { paintedChecksFor } from "../checks/link-checks";
import { PullRequestCheckSummary, summaryFromChecks } from "../checks/PullRequestCheckSummary";
import { PullRequestStaleStrip } from "../surfaces/PullRequestStaleStrip";
import { isWatchEyeVisible } from "../watch/pull-request-watch";
import { WatchingMark } from "../watch/PullRequestWatchStatus";
import { usePullRequestStackMemberships } from "../stacks/pullRequestStackStore";
import {
  arrangePullRequestList,
  orderPullRequestList,
  rowBaseBranch,
  type PullRequestListRow,
} from "./pull-request-list-model";
import { PullRequestLinkRow } from "./PullRequestLinkRow";
import { linkTabEntryId, threadOwnRepository } from "./pull-request-tab-id";
import { usePullRequestPanelStore } from "./pullRequestPanelStore";
import { unlinkPullRequestFromThread } from "./thread-link-actions";

/** Props for {@link PullRequestsListPanel}. */
export interface PullRequestsListPanelProps {
  readonly workspaceId: string;
  readonly threadId: string;
}

/**
 * Where the row's pull request points: the pull request it is stacked on, which ties it to the row above, or
 * otherwise a base branch that is not the thread's own. A watched pull request also shows its eye.
 */
function RowMeta({
  link,
  parent,
  threadBaseBranch,
  watchTooltip,
}: {
  link: ThreadPullRequest;
  parent: number | null;
  threadBaseBranch: string | null;
  watchTooltip: TooltipHandle<string>;
}) {
  const base = rowBaseBranch(link, threadBaseBranch);
  const watched = isWatchEyeVisible(link.watch);
  if (!watched && !link.headBranch && !base && parent === null) return null;
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-caption text-muted">
      {watched ? <WatchingMark tooltip={watchTooltip} /> : null}
      {link.headBranch ? <span className="text-fade min-w-0 font-mono">{link.headBranch}</span> : null}
      {parent !== null ? (
        <span className="flex shrink-0 items-center gap-1" aria-label={`Stacked on #${parent}`}>
          <ArrowRight aria-hidden className="size-3" />
          <span className="font-mono">#{parent}</span>
        </span>
      ) : base ? (
        <span className="flex shrink-0 items-center gap-1" aria-label={`Base branch ${base}`}>
          <ArrowRight aria-hidden className="size-3" />
          <span className="font-mono">{base}</span>
        </span>
      ) : null}
    </span>
  );
}

function PullRequestRow({
  row,
  threadBaseBranch,
  watchTooltip,
  onOpen,
  onUnlink,
}: {
  row: PullRequestListRow;
  threadBaseBranch: string | null;
  watchTooltip: TooltipHandle<string>;
  onOpen: (entryId: string) => void;
  onUnlink: (number: number) => void;
}) {
  const { link, checks } = row.entry;
  const entryId = linkTabEntryId(link);
  const { Icon, color } = getPullRequestStateVisual(link.state);
  if (entryId === null) return <NumberOnlyRow number={link.number} onUnlink={onUnlink} />;
  return (
    <li>
      <Button
        type="button"
        variant="ghost"
        data-pull-request-row={entryId}
        onClick={() => onOpen(entryId)}
        style={row.depth > 0 ? { paddingInlineStart: `calc(var(--spacing) * 2.5 + ${row.depth * 2}rem)` } : undefined}
        className="h-auto min-h-13 w-full min-w-0 justify-start gap-1.5 rounded-lg border-0 py-1.5 pr-2.5 pl-1 text-left font-normal"
      >
        <span className="grid h-5 w-7 shrink-0 place-items-center self-start">
          <Icon aria-hidden className={cn("size-4", color)} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-baseline gap-1.5 text-body-small font-medium text-ink">
            <span className="shrink-0 font-mono text-caption font-normal text-muted">#{link.number}</span>
            <span className="text-fade min-w-0">{link.title ?? "Untitled pull request"}</span>
          </span>
          <RowMeta link={link} parent={row.parent} threadBaseBranch={threadBaseBranch} watchTooltip={watchTooltip} />
        </span>
        {checks ? <PullRequestCheckSummary summary={summaryFromChecks(checks)} lifecycle={link.state} /> : null}
      </Button>
    </li>
  );
}

/**
 * A link made by number alone names no repository, so nothing can be looked up or opened for it. Unlink is the
 * only thing it offers, and it shows with the pointer or keyboard focus on the row.
 */
function NumberOnlyRow({ number, onUnlink }: { number: number; onUnlink: (number: number) => void }) {
  return (
    <li>
      <div
        aria-label={`#${number}, unknown repository, linked by number only`}
        className="group/row flex min-h-13 items-center gap-2.5 rounded-lg px-2.5 py-2 text-muted hover:bg-hover"
      >
        <span className="grid size-5 shrink-0 place-items-center self-start">
          <CircleDashed aria-hidden className="size-4" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-baseline gap-1.5 text-body-small">
            <span className="shrink-0 font-mono text-caption">#{number}</span>
            <span className="text-fade min-w-0">Unknown repository</span>
          </span>
          <span className="text-caption">Linked by number only</span>
        </span>
        <Button
          type="button"
          variant="ghost"
          size="compact"
          aria-label={`Unlink #${number}`}
          onClick={() => onUnlink(number)}
          className="shrink-0 opacity-0 transition-opacity duration-(--duration-fast) ease-(--ease-standard) group-hover/row:opacity-100 group-focus-within/row:opacity-100"
        >
          <Unlink aria-hidden className="size-3" />
          Unlink
        </Button>
      </div>
    </li>
  );
}

/** Three placeholder rows, the middle one indented, so a first load already shows how a stack will nest. */
const SKELETON_ROWS = [
  { width: 72, depth: 0 },
  { width: 56, depth: 1 },
  { width: 64, depth: 0 },
] as const;

function ListSkeleton() {
  return (
    <div role="status" aria-busy="true" aria-label="Loading pull requests">
      <ul className="flex flex-col gap-0.5 px-2 pt-1 pb-2">
        {SKELETON_ROWS.map(({ width, depth }) => (
          <li key={width}>
            <div
              style={depth > 0 ? { paddingInlineStart: `calc(var(--spacing) * 1 + ${depth * 2}rem)` } : undefined}
              className="flex min-h-13 items-center gap-1.5 rounded-lg py-1.5 pr-2.5 pl-1"
            >
              <div className="grid h-5 w-7 shrink-0 place-items-center self-start">
                <Skeleton className="size-3.5 rounded-full" />
              </div>
              <div className="flex min-w-0 flex-1 flex-col">
                <Skeleton className="mt-0.5 h-3" style={{ width: `${width}%` }} />
                <Skeleton className="mt-1.5 h-2.5" style={{ width: `${width - 20}%` }} />
              </div>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

const NO_LINKS: readonly ThreadPullRequest[] = [];

function useListRows(threadId: string) {
  const links = useWorkspaceStore((state) => state.threads.find((thread) => thread.id === threadId)?.pull_requests) ?? NO_LINKS;
  const linkChecks = useWorkspaceStore((state) => state.linkChecks);
  const memberships = usePullRequestStackMemberships(threadId, links);
  const rows = useMemo(
    () => arrangePullRequestList(
      orderPullRequestList(links.map((link) => ({ link, checks: paintedChecksFor(linkChecks, threadId, link) }))),
      memberships,
    ),
    [links, linkChecks, memberships, threadId],
  );
  return { links, rows };
}

/**
 * The Pull requests tool's first tab: the thread's linked pull requests, those with failing or running checks
 * first. A row opens that pull request's own tab. The list reads its checks on its own, so its Loading and
 * Couldn't refresh states never depend on how any pull request tab is doing.
 */
export function PullRequestsListPanel({ workspaceId, threadId }: PullRequestsListPanelProps) {
  const { links, rows } = useListRows(threadId);
  const [watchTooltip] = useState(() => createTooltipHandle<string>());
  const ownRepository = threadOwnRepository(links);
  const threadBaseBranch = useWorkspaceStore((state) => state.threads.find((thread) => thread.id === threadId)?.base_branch ?? null);
  const load = usePullRequestPanelStore((state) => state.lists[threadId]);
  const loadList = usePullRequestPanelStore((state) => state.loadList);
  useEffect(() => {
    void loadList(threadId);
  }, [loadList, threadId]);

  const open = (entryId: string): void => useDiffStore.getState().openPullRequestTab(workspaceId, threadId, entryId);
  const loading = load === undefined || (load.status === "loading" && load.refreshedAt === null);
  return (
    <section className="flex min-h-0 flex-1 flex-col" aria-label="Pull requests">
      <PanelHeaderSlot slot="leading">
        <PanelTitle icon={<GitPullRequest size={14} aria-hidden />}>Pull requests</PanelTitle>
      </PanelHeaderSlot>
      {load?.status === "failed" ? (
        <PullRequestStaleStrip fetchedAt={load.refreshedAt} onRetry={() => void loadList(threadId)} />
      ) : null}
      {loading ? <ListSkeleton /> : null}
      {!loading ? (
        <ScrollArea className="min-h-0 flex-1">
          {rows.length === 0 ? (
            <p data-testid="pull-requests-empty" className="px-4 pt-6 pb-2 text-body-small text-muted">
              No pull requests are linked to this thread.
            </p>
          ) : null}
          <ul className="flex flex-col gap-0.5 px-2 pt-1 pb-2">
            {rows.map((row) => (
              <PullRequestRow
                key={row.entry.link.number}
                row={row}
                threadBaseBranch={threadBaseBranch}
                watchTooltip={watchTooltip}
                onOpen={open}
                onUnlink={(number) => void unlinkPullRequestFromThread(threadId, number)}
              />
            ))}
            <PullRequestLinkRow workspaceId={workspaceId} threadId={threadId} links={links} ownRepository={ownRepository} />
          </ul>
          <Tooltip handle={watchTooltip}>
            {({ payload }) => (payload ? <TooltipContent>{payload}</TooltipContent> : null)}
          </Tooltip>
        </ScrollArea>
      ) : null}
    </section>
  );
}
