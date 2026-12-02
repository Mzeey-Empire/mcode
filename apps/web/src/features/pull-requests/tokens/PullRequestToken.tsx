import { Link as LinkIcon } from "lucide-react";
import { useMemo, type MouseEvent } from "react";
import type { ContextMenuItem } from "@/components/ui/context-menu";
import { useLinkContextMenu } from "@/features/links/link-context-menu";
import { openLink } from "@/features/links/open-link";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { cn } from "@/lib/utils";
import { threadOwnRepository } from "../panel/pull-request-tab-id";
import { usePullRequestPanelStore } from "../panel/pullRequestPanelStore";
import { showLinkRefusal, tryLinkPullRequest } from "../panel/thread-link-actions";
import { pullRequestOfUrl, type PullRequestUrlTarget } from "../pull-request-url";
import {
  canLinkToThread,
  factsOfKnownHead,
  linkOfTarget,
  mergeKnownFacts,
  pullRequestCacheKey,
  pullRequestTokenAriaLabel,
  pullRequestTokenLabel,
  type KnownPullRequest,
} from "./pull-request-token-model";
import { PullRequestHoverCard } from "./PullRequestHoverCard";
import { PullRequestStateIcon, pullRequestStateTextClass } from "./PullRequestStateIcon";
import { useWorkspaceGithubRepository } from "./workspaceGithubRepositoryStore";

/**
 * Where a token stands. `chip` is the soft filled token in prose and message bubbles; `note` is icon and number only,
 * with no fill and no title, in the colour of the timeline note around it.
 */
export type PullRequestTokenVariant = "chip" | "note";

/** Which surface a chip sits on, since the user's bubble has its own fill. */
export type PullRequestTokenTone = "assistant" | "user";

const BASE_CLASS =
  "mx-px inline-flex max-w-full items-baseline gap-1 rounded-sm align-baseline font-medium no-underline outline-none focus-visible:ring-2 focus-visible:ring-focus/70";

// The chip's line height sits below the prose's, so chips on adjacent lines do not touch.
const CHIP_CLASS: Record<PullRequestTokenTone, string> = {
  assistant: "bg-ink/8 pr-[0.5rem] pl-1 leading-[2.2rem] transition-colors hover:bg-ink/14",
  user: "bg-ink/9 pr-[0.5rem] pl-1 leading-[2rem] transition-colors hover:bg-ink/14",
};

const NOTE_CLASS = "mx-0 rounded-[4px] text-current underline-offset-3 hover:underline";

/** State colour on the icon and number; a state the client does not know falls back to the link colour. */
function tokenClassName(variant: PullRequestTokenVariant, tone: PullRequestTokenTone, known: KnownPullRequest): string {
  if (variant === "note") return cn(BASE_CLASS, NOTE_CLASS);
  return cn(BASE_CLASS, CHIP_CLASS[tone], known.state ? pullRequestStateTextClass(known.state) : "text-link");
}

function linkToThreadItem(threadId: string, repository: string, number: number): ContextMenuItem {
  return {
    label: "Link to this thread",
    icon: <LinkIcon />,
    onClick: () => {
      void tryLinkPullRequest(threadId, repository, number).then((refusal) => {
        if (refusal) showLinkRefusal(number, refusal);
      });
    },
  };
}

/** What a token knows and offers, all from the client: the thread's link, a tab's lookup, and the workspace's repository. */
function useTokenFacts(target: PullRequestUrlTarget) {
  const threadId = useWorkspaceStore((state) => state.activeThreadId);
  const thread = useWorkspaceStore((state) => state.threads.find((candidate) => candidate.id === threadId));
  const activeWorkspaceId = useWorkspaceStore((state) => state.activeWorkspaceId);
  const workspaceId = thread?.workspace_id ?? activeWorkspaceId;
  const workspaceRepository = useWorkspaceGithubRepository(workspaceId);
  const looked = usePullRequestPanelStore((state) => state.resolutions[pullRequestCacheKey(target)]);

  const links = thread?.pull_requests;
  const link = linkOfTarget(links, target);
  const known = mergeKnownFacts(link, looked?.status === "resolved" ? factsOfKnownHead(looked.known) : undefined);
  const ownRepository = workspaceRepository ?? (links ? threadOwnRepository(links) : null);
  const canLink = canLinkToThread({ target, threadId, links, workspaceRepository });
  return {
    threadId,
    known,
    repository: link?.repository ?? target.repository,
    label: pullRequestTokenLabel(target, ownRepository),
    canLink,
  };
}

/**
 * A GitHub pull request address drawn as a token: `#412` in the workspace's repository, `owner/name#88` in another.
 * Its title and state come only from the thread's links or a pull request tab's lookup, never from a read made to
 * draw it. A click follows the Links settings and the context menu lists every place it can open; hovering opens
 * the card, the only thing that reads the pull request's metadata. Text that is not a pull request address is
 * returned as it is.
 */
export function PullRequestToken({
  url,
  variant = "chip",
  tone = "assistant",
}: {
  url: string;
  variant?: PullRequestTokenVariant;
  tone?: PullRequestTokenTone;
}) {
  const target = pullRequestOfUrl(url);
  if (!target) return <>{url}</>;
  return <ParsedPullRequestToken url={url} target={target} variant={variant} tone={tone} />;
}

function ParsedPullRequestToken({
  url,
  target,
  variant,
  tone,
}: {
  url: string;
  target: PullRequestUrlTarget;
  variant: PullRequestTokenVariant;
  tone: PullRequestTokenTone;
}) {
  const { threadId, known, repository, label, canLink } = useTokenFacts(target);
  const extraItems = useMemo(
    () => (canLink && threadId ? [linkToThreadItem(threadId, target.repository, target.number)] : []),
    [canLink, threadId, target.repository, target.number],
  );
  const { onContextMenu, menu } = useLinkContextMenu(url, threadId, extraItems);
  const onClick = (event: MouseEvent<HTMLAnchorElement>): void => {
    event.preventDefault();
    openLink({ url, threadId, event });
  };

  const isNote = variant === "note";
  const title = isNote ? null : known.title;
  return (
    <>
      <PullRequestHoverCard target={target} repository={repository} known={known}>
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={pullRequestTokenAriaLabel(label, { state: known.state, title })}
          data-pull-request-token={variant}
          onClick={onClick}
          onContextMenu={onContextMenu}
          className={tokenClassName(variant, tone, known)}
        >
          <PullRequestStateIcon state={known.state} className={cn("self-center", isNote && "text-current")} />
          <span>
            <span className="font-mono text-[length:0.9em]">{label}</span>
            {title ? (
              <>
                {" "}
                <span className="text-ink">{title}</span>
              </>
            ) : null}
          </span>
        </a>
      </PullRequestHoverCard>
      {menu}
    </>
  );
}
