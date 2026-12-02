import { UserRound } from "lucide-react";
import type { ReactElement } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatRelative } from "@/lib/format-relative";
import { cn } from "@/lib/utils";
import { useSettingsStore } from "@/stores/settingsStore";
import { safePullRequestHttpUrl } from "../surfaces/safePullRequestHttpUrl";
import type { PullRequestUrlTarget } from "../pull-request-url";
import { pullRequestClickHints, type PullRequestClickHints } from "./pull-request-click-hints";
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

function AuthorAvatar({ avatarUrl }: { avatarUrl: string | null }) {
  const safe = avatarUrl ? safePullRequestHttpUrl(avatarUrl) : null;
  if (safe) return <img src={safe} alt="" className="size-4 shrink-0 rounded-full object-cover" />;
  return <UserRound size={16} aria-hidden className="shrink-0" />;
}

/** What a card paints: the pull request's identity, then whatever the client knows or has read. */
export interface PullRequestCardProps {
  /** The repository as the link or URL spells it. */
  readonly repository: string;
  readonly number: number;
  readonly known: KnownPullRequest;
  readonly entry: PullRequestMetadataEntry | undefined;
  /** Click hints for a click that opens the pull request; omitted where a click does something else. */
  readonly hints?: PullRequestClickHints;
}

/**
 * The hover card's content: repository and number with the state, the title, and the author with the age. While
 * the read runs it shows what a link already told it; a refused read says so. It never shows checks.
 */
export function PullRequestCard({ repository, number, known, entry, hints }: PullRequestCardProps) {
  const { read, state, title } = cardFacts(known, entry);
  return (
    <>
      <CardIdentity repository={repository} number={number} state={state} />
      {title ? <div className="text-body-small font-semibold text-ink">{title}</div> : null}
      {entry?.status === "failed" ? <div className="text-body-small font-semibold">{PULL_REQUEST_CARD_FAILURE}</div> : null}
      {read ? <CardAuthor metadata={read} /> : null}
      {hints ? <CardHints hints={hints} /> : null}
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
      <span className="font-mono">{repository} #{number}</span>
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
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <AuthorAvatar avatarUrl={metadata.author?.avatarUrl ?? null} />
      <span className="text-ink">{metadata.author?.login ?? "Unknown author"}</span>
      <span aria-hidden>·</span>
      <span>opened {formatRelative(metadata.openedAt)}</span>
    </div>
  );
}

function CardHints({ hints }: { hints: PullRequestClickHints }) {
  return (
    <div className="mt-0.5 flex gap-3 border-t border-border pt-2">
      <span>{hints.click}</span>
      <span>{hints.modifiedClick}</span>
    </div>
  );
}

/** The card's body once it is open, so a card nobody opened subscribes to nothing. */
function OpenPullRequestCard({
  target,
  repository,
  known,
  showClickHints,
}: {
  target: PullRequestUrlTarget;
  repository: string;
  known: KnownPullRequest;
  showClickHints: boolean;
}) {
  const entry = usePullRequestMetadata(target);
  const links = useSettingsStore((state) => state.settings.links);
  return (
    <PullRequestCard
      repository={repository}
      number={target.number}
      known={known}
      entry={entry}
      hints={showClickHints ? pullRequestClickHints(links) : undefined}
    />
  );
}

/**
 * Shows a pull request's card when `children` is hovered or focused. Opening the card is the only thing that
 * reads the pull request's metadata, once per cache lifetime. Where a click does something other than open the
 * pull request, such as a composer chip, pass `showClickHints={false}`.
 */
export function PullRequestHoverCard({
  target,
  repository,
  known,
  showClickHints = true,
  children,
}: {
  target: PullRequestUrlTarget;
  repository: string;
  known: KnownPullRequest;
  showClickHints?: boolean;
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
        <OpenPullRequestCard target={target} repository={repository} known={known} showClickHints={showClickHints} />
      </TooltipContent>
    </Tooltip>
  );
}
