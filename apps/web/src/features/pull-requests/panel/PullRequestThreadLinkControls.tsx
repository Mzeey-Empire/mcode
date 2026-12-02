import { Info, Link, Unlink } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import { Button } from "@/components/ui/button";
import { DropdownMenuGroup, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useToastStore } from "@/stores/toastStore";
import { githubPullRequestUrl } from "../surfaces/PullRequestUnavailable";
import { linkOutcomeLabel, linkOutcomeNotice } from "./pull-request-link-query";
import { linkTabEntryId, parsePullRequestTabEntryId } from "./pull-request-tab-id";
import { linkPullRequestToThread, unlinkPullRequestFromThread } from "./thread-link-actions";

/** Why a link from a pull request's own tab did not happen, in two or three words and in full. */
interface LinkRefusal {
  readonly label: string;
  readonly reason: string;
}

/** Links the tab's pull request as a manual link. Returns null when it is linked after the call, else why not. */
async function linkFromTab(threadId: string, repository: string, number: number): Promise<LinkRefusal | null> {
  try {
    const result = await linkPullRequestToThread(threadId, githubPullRequestUrl(repository, number));
    if (result.outcome === "linked" || result.outcome === "alreadyLinked") return null;
    return { label: linkOutcomeLabel(result), reason: linkOutcomeNotice(result).text };
  } catch (error) {
    return { label: "Couldn’t link", reason: error instanceof Error && error.message ? error.message : "The server could not be reached." };
  }
}

function showRefusal(number: number, refusal: LinkRefusal): void {
  useToastStore.getState().show({ kind: "failed", title: `Couldn’t link #${number}`, meta: refusal.reason });
}

/** The tab's pull request as the thread's link holds it, or null when the thread does not link it. */
function useStoredLink(threadId: string, entryId: string): ThreadPullRequest | null {
  return (
    useWorkspaceStore((state) =>
      state.threads.find((thread) => thread.id === threadId)?.pull_requests.find((link) => linkTabEntryId(link) === entryId),
    ) ?? null
  );
}

function LinkToThreadButton({ threadId, repository, number }: { threadId: string; repository: string; number: number }) {
  const [pending, setPending] = useState(false);
  const [refusal, setRefusal] = useState<LinkRefusal | null>(null);
  const link = async (): Promise<void> => {
    setPending(true);
    const refused = await linkFromTab(threadId, repository, number);
    setRefusal(refused);
    setPending(false);
  };
  return (
    <>
      {refusal ? (
        <Tooltip>
          <TooltipTrigger
            render={<span role="status" className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-caption text-muted" />}
          >
            <Info aria-hidden className="size-3.5" />
            {refusal.label}
          </TooltipTrigger>
          <TooltipContent>{refusal.reason}</TooltipContent>
        </Tooltip>
      ) : null}
      <Button type="button" variant="secondary" size="compact" aria-busy={pending} disabled={pending} onClick={() => void link()}>
        <Link aria-hidden className="size-3.5" />
        Link to thread
      </Button>
    </>
  );
}

function ThreadLinkMenuItems({
  threadId,
  linkedNumber,
  repository,
  number,
}: {
  threadId: string;
  /** The number the thread's link holds, or null when the thread does not link this pull request. */
  linkedNumber: number | null;
  repository: string;
  number: number;
}) {
  if (linkedNumber !== null) {
    return (
      <DropdownMenuItem
        label="Unlink from this thread"
        icon={<Unlink />}
        onClick={() => void unlinkPullRequestFromThread(threadId, linkedNumber)}
      />
    );
  }
  return (
    <DropdownMenuItem
      label="Link to this thread"
      icon={<Link />}
      onClick={() =>
        void linkFromTab(threadId, repository, number).then((refusal) => {
          if (refusal) showRefusal(number, refusal);
        })
      }
    />
  );
}

/** Unlink beside Retry and Open on GitHub, in the same style, for a pull request whose identity cannot be read. */
function UnlinkWhenUnavailable({ threadId, number }: { threadId: string; number: number }) {
  const [pending, setPending] = useState(false);
  const unlink = async (): Promise<void> => {
    setPending(true);
    const gone = await unlinkPullRequestFromThread(threadId, number);
    if (!gone) setPending(false);
  };
  return (
    <Button type="button" variant="ghost" size="compact" aria-busy={pending} disabled={pending} onClick={() => void unlink()}>
      <Unlink aria-hidden className="size-3.5" />
      Unlink
    </Button>
  );
}

/** What a pull request tab adds for linking: the toolbar's Link to thread, its menu entry, and the unavailable state's Unlink. */
export interface ThreadLinkSlots {
  readonly threadLinkSlot: ReactNode;
  readonly moreExtra: ReactNode;
  readonly unavailableActions: ReactNode;
}

/**
 * Builds the tab's link controls from the stored link, so they work whatever the lookup returned: Unlink and
 * Link act on the thread, number, and repository the tab's id names. `ownRepository` is the thread's repository
 * when it is known; another repository's pull request cannot be linked, and the toolbar says so.
 */
export function useThreadLinkSlots(threadId: string, entryId: string, ownRepository: string | null): ThreadLinkSlots {
  const stored = useStoredLink(threadId, entryId);
  const storedNumber = stored?.number ?? null;
  return useMemo(() => {
    const target = parsePullRequestTabEntryId(entryId);
    if (!target) return { threadLinkSlot: null, moreExtra: null, unavailableActions: null };
    const repository = `${target.owner}/${target.repository}`;
    const canLink = ownRepository === null || repository.toLowerCase() === ownRepository;
    return {
      threadLinkSlot: storedNumber === null && canLink ? <LinkToThreadButton threadId={threadId} repository={repository} number={target.number} /> : null,
      // Another repository's pull request has neither entry, so the menu leaves the group out.
      moreExtra:
        storedNumber === null && !canLink ? null : (
          <DropdownMenuGroup>
            <ThreadLinkMenuItems threadId={threadId} linkedNumber={storedNumber} repository={repository} number={target.number} />
          </DropdownMenuGroup>
        ),
      unavailableActions: storedNumber === null ? null : <UnlinkWhenUnavailable threadId={threadId} number={storedNumber} />,
    };
  }, [threadId, entryId, ownRepository, storedNumber]);
}
