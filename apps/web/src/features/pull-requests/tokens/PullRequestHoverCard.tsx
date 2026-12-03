import type { ReactElement } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatRelative } from "@/lib/format-relative";
import { cn } from "@/lib/utils";
import { safePullRequestHttpUrl } from "../surfaces/safePullRequestHttpUrl";
import type { PullRequestUrlTarget } from "../pull-request-url";
import { PULL_REQUEST_STATE_WORD, type KnownPullRequest, type PullRequestTokenState } from "./pull-request-token-model";
import { PullRequestStateIcon, pullRequestStateTextClass } from "./PullRequestStateIcon";
import {
  usePullRequestMetadata,
  usePullRequestMetadataStore,
  type PullRequestMetadata,
  type PullRequestMetadataEntry,
} from "./pullRequestMetadataStore";

/** The card's failure line when the metadata read is refused. */
export const PULL_REQUEST_CARD_FAILURE = "Couldn’t load this pull request";

function AuthorAvatar({ login, avatarUrl }: { login: string; avatarUrl: string | null }) {
  const safe = avatarUrl ? safePullRequestHttpUrl(avatarUrl) : null;
  if (safe) return <img src={safe} alt="" className="size-5 shrink-0 rounded-full object-cover" />;
  return (
    <span
      aria-hidden
      className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-hover font-medium uppercase leading-none text-muted"
    >
      {login.charAt(0)}
    </span>
  );
}

/** What a card paints: the pull request's identity, then whatever the client knows or has read. */
export interface PullRequestCardProps {
  /** The repository as the link or URL spells it. */
  readonly repository: string;
  readonly number: number;
  readonly known: KnownPullRequest;
  readonly entry: PullRequestMetadataEntry | undefined;
}

/**
 * The hover card's content: repository and number with the state, the title, and the author with the age. While
 * the read runs it shows what a link already told it; a refused read says so. It never shows checks.
 */
export function PullRequestCard({ repository, number, known, entry }: PullRequestCardProps) {
  const { read, state, title } = cardFacts(known, entry);
  return (
    <>
      <CardIdentity repository={repository} number={number} state={state} />
      {title ? <div className="text-body font-semibold text-ink">{title}</div> : null}
      {entry?.status === "failed" ? <div className="text-body-small font-semibold">{PULL_REQUEST_CARD_FAILURE}</div> : null}
      {read ? <CardAuthor metadata={read} /> : null}
    </>
  );
}

/** A finished read is the live state, so it outranks what a link held; before it lands the link's facts stand. */
function cardFacts(known: KnownPullRequest, entry: PullRequestMetadataEntry | undefined) {
  const read = entry?.status === "ready" ? entry.metadata : null;
  return { read, state: read?.state ?? known.state, title: read?.title ?? known.title };
}

function CardIdentity({ repository, number, state }: { repository: string; number: number; state: PullRequestTokenState | null }) {
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <span className="min-w-0 text-fade">{repository}</span>
      <span className="shrink-0 tabular-nums">#{number}</span>
      {state ? (
        <>
          <span aria-hidden>·</span>
          <span className={cn("inline-flex shrink-0 items-center gap-1 font-medium", pullRequestStateTextClass(state))}>
            <PullRequestStateIcon state={state} />
            {PULL_REQUEST_STATE_WORD[state]}
          </span>
        </>
      ) : null}
    </div>
  );
}

function CardAuthor({ metadata }: { metadata: PullRequestMetadata }) {
  const login = metadata.author?.login ?? "Unknown author";
  return (
    <div className="mt-0.5 flex min-w-0 items-center gap-1.5">
      <AuthorAvatar login={login} avatarUrl={metadata.author?.avatarUrl ?? null} />
      <span className="min-w-0 text-fade text-ink">{login}</span>
      <span aria-hidden>·</span>
      <span className="shrink-0">opened {formatRelative(metadata.openedAt)}</span>
    </div>
  );
}

/** The card's body once it is open, so a card nobody opened subscribes to nothing. */
function OpenPullRequestCard({ target, repository, known }: { target: PullRequestUrlTarget; repository: string; known: KnownPullRequest }) {
  const entry = usePullRequestMetadata(target);
  return <PullRequestCard repository={repository} number={target.number} known={known} entry={entry} />;
}

/**
 * Shows a pull request's card when `children` is hovered or focused. Opening the card is the only thing that
 * reads the pull request's metadata, once per cache lifetime.
 */
export function PullRequestHoverCard({
  target,
  repository,
  known,
  children,
}: {
  target: PullRequestUrlTarget;
  repository: string;
  known: KnownPullRequest;
  children: ReactElement;
}) {
  return (
    <Tooltip
      onOpenChange={(open) => {
        if (open) void usePullRequestMetadataStore.getState().request(target);
      }}
    >
      <TooltipTrigger render={children} />
      <TooltipContent
        side="top"
        align="start"
        className="max-w-90 flex-col items-stretch gap-1.5 whitespace-normal px-3.5 py-3 text-caption text-muted shadow-popover"
      >
        <OpenPullRequestCard target={target} repository={repository} known={known} />
      </TooltipContent>
    </Tooltip>
  );
}
