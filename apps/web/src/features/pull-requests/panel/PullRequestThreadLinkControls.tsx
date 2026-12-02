import { Eye, EyeOff, Info, Link, Unlink } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import { Button } from "@/components/ui/button";
import { DropdownMenuGroup, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { watchMenuAction, type WatchMenuAction } from "../watch/pull-request-watch";
import { WatchingEyeButton } from "../watch/PullRequestWatchStatus";
import { unwatchThreadPullRequest, watchThreadPullRequest } from "../watch/thread-watch-actions";
import { linkTabEntryId, parsePullRequestTabEntryId } from "./pull-request-tab-id";
import { showLinkRefusal, tryLinkPullRequest, unlinkPullRequestFromThread, type LinkRefusal } from "./thread-link-actions";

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
    const refused = await tryLinkPullRequest(threadId, repository, number);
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

/** Watch with agent or Stop watching, whichever the link's watch allows; Stop does what the eye's click does. */
function WatchMenuItem({ threadId, number, action }: { threadId: string; number: number; action: "start" | "stop" }) {
  if (action === "stop") {
    return <DropdownMenuItem label="Stop watching" icon={<EyeOff />} onClick={() => void unwatchThreadPullRequest(threadId, number)} />;
  }
  return <DropdownMenuItem label="Watch with agent" icon={<Eye />} onClick={() => void watchThreadPullRequest(threadId, number)} />;
}

function ThreadLinkMenuItems({
  threadId,
  linkedNumber,
  watchAction,
  repository,
  number,
}: {
  threadId: string;
  /** The number the thread's link holds, or null when the thread does not link this pull request. */
  linkedNumber: number | null;
  watchAction: WatchMenuAction;
  repository: string;
  number: number;
}) {
  if (linkedNumber !== null) {
    return (
      <>
        <DropdownMenuItem
          label="Unlink from this thread"
          icon={<Unlink />}
          onClick={() => void unlinkPullRequestFromThread(threadId, linkedNumber)}
        />
        {watchAction ? <WatchMenuItem threadId={threadId} number={linkedNumber} action={watchAction} /> : null}
      </>
    );
  }
  return (
    <DropdownMenuItem
      label="Link to this thread"
      icon={<Link />}
      onClick={() =>
        void tryLinkPullRequest(threadId, repository, number).then((refusal) => {
          if (refusal) showLinkRefusal(number, refusal);
        })
      }
    />
  );
}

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
  /** The watching eye: present while the link's watch is active or a completed watch's terminal notice is pending. */
  readonly watchSlot: ReactNode;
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
  // Reduced to one word so a push that leaves the watch's meaning alone does not rebuild the slots.
  const watchAction = watchMenuAction(stored);
  return useMemo(() => {
    const target = parsePullRequestTabEntryId(entryId);
    if (!target) return { threadLinkSlot: null, watchSlot: null, moreExtra: null, unavailableActions: null };
    const repository = `${target.owner}/${target.repository}`;
    const canLink = ownRepository === null || repository.toLowerCase() === ownRepository;
    return {
      threadLinkSlot: storedNumber === null && canLink ? <LinkToThreadButton threadId={threadId} repository={repository} number={target.number} /> : null,
      watchSlot: storedNumber !== null && watchAction === "stop" ? <WatchingEyeButton threadId={threadId} number={storedNumber} /> : null,
      moreExtra:
        storedNumber === null && !canLink ? null : (
          <DropdownMenuGroup>
            <ThreadLinkMenuItems threadId={threadId} linkedNumber={storedNumber} watchAction={watchAction} repository={repository} number={target.number} />
          </DropdownMenuGroup>
        ),
      unavailableActions: storedNumber === null ? null : <UnlinkWhenUnavailable threadId={threadId} number={storedNumber} />,
    };
  }, [threadId, entryId, ownRepository, storedNumber, watchAction]);
}
