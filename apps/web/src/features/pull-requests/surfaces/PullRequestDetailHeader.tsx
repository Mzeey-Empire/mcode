import type { PullRequestActor, PullRequestDetail, PullRequestIdentity } from "@mcode/contracts/pull-requests";
import { ArrowLeft, CircleUserRound, FileCode, GitBranch, GitCommitHorizontal } from "lucide-react";
import { memo, type ReactNode } from "react";
import { CopyButton } from "@/components/ui/copy-button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatRelative } from "@/lib/format-relative";
import { cn } from "@/lib/utils";
import type { PullRequestKnownHead } from "./pull-request-known-head";
import { pullRequestRepositoryName } from "./PullRequestIdentityLead";
import { safePullRequestHttpUrl } from "./safePullRequestHttpUrl";

/** Props for the pull request head rendered at the top of the detail view. */
export interface PullRequestDetailHeaderProps {
  detail?: PullRequestDetail | null;
  /** What is known before the detail read lands; it gives the head its author while the rest loads. */
  known?: PullRequestKnownHead | null;
  /**
   * The repository the thread works in, lowercased, or null outside a thread. The checkout command names the
   * repository for any other one, because `gh` would look the number up in the current checkout's repository.
   */
  ownRepository?: string | null;
  isNarrow?: boolean;
}

/**
 * The command that checks a pull request out. A pull request of another repository needs `-R`, or `gh` would
 * look its number up in the current checkout's repository. Outside a thread no repository is current, so the
 * option is always present.
 */
export function pullRequestCheckoutCommand(
  identity: Pick<PullRequestIdentity, "owner" | "repository" | "number">,
  ownRepository: string | null,
): string {
  const repository = pullRequestRepositoryName(identity);
  const isOwn = ownRepository !== null && repository.toLowerCase() === ownRepository;
  return isOwn ? `gh pr checkout ${identity.number}` : `gh pr checkout ${identity.number} -R ${repository}`;
}

function Author({ author }: { author: PullRequestActor | null }) {
  const avatar = author?.avatarUrl ? safePullRequestHttpUrl(author.avatarUrl) : null;
  const login = author?.login ?? "Unknown author";
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-ink">
      {avatar ? (
        <img src={avatar} alt="" className="size-4 rounded-full object-cover" />
      ) : (
        <CircleUserRound size={15} aria-hidden className="text-muted" />
      )}
      <span>{login}</span>
    </span>
  );
}

function Age({ verb, iso }: { verb: string; iso: string }) {
  return (
    <time dateTime={iso} className="shrink-0 whitespace-nowrap tabular-nums">
      {verb} {formatRelative(iso)}
    </time>
  );
}

function Checkout({ command }: { command: string }) {
  return (
    <>
      <span className="min-w-0 text-fade font-mono text-caption">{command}</span>
      <CopyButton text={command} label="Copy checkout command" className="size-6 shrink-0 text-muted" />
    </>
  );
}

function MergeCommit({ commit }: { commit: NonNullable<PullRequestDetail["mergeCommit"]> }) {
  const href = safePullRequestHttpUrl(commit.url);
  const short = commit.oid.slice(0, 7);
  if (!href) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Merge commit ${short}, open on GitHub`}
            className="flex h-5 shrink-0 items-center gap-1.5 text-muted hover:text-ink"
          />
        }
      >
        <GitCommitHorizontal size={12} aria-hidden />
        <span className="font-mono text-caption">{short}</span>
      </TooltipTrigger>
      <TooltipContent>Open merge commit on GitHub</TooltipContent>
    </Tooltip>
  );
}

/** The right-hand slot of the first line: the merge commit for a merged pull request, the checkout command otherwise. */
function trailingSlot(detail: PullRequestDetail, ownRepository: string | null): ReactNode {
  if (detail.state === "merged") return detail.mergeCommit ? <MergeCommit commit={detail.mergeCommit} /> : null;
  // A head in a deleted fork cannot be checked out, so no command is offered.
  if (detail.head.repository === null) return null;
  return <Checkout command={pullRequestCheckoutCommand(detail.identity, ownRepository)} />;
}

function ageFor(detail: PullRequestDetail): { verb: string; iso: string } {
  if (detail.state === "merged") return { verb: "merged", iso: detail.mergedAt ?? detail.closedAt ?? detail.updatedAt };
  if (detail.state === "closed") return { verb: "closed", iso: detail.closedAt ?? detail.updatedAt };
  return { verb: "updated", iso: detail.updatedAt };
}

function BranchLine({ detail }: { detail: PullRequestDetail }) {
  const deletedFork = detail.head.repository === null;
  return (
    <div className="flex h-5 min-w-0 items-center gap-1.5 text-caption text-muted">
      <GitBranch size={12} aria-hidden className="shrink-0" />
      <span aria-label={`Base branch ${detail.base.name}`} className="min-w-0 text-fade font-mono">{detail.base.name}</span>
      <ArrowLeft size={12} aria-hidden className="shrink-0" />
      {deletedFork ? (
        <span className="shrink-0 whitespace-nowrap">Fork deleted</span>
      ) : (
        <span aria-label={`Head branch ${detail.head.name}`} className="min-w-0 text-fade font-mono">{detail.head.name}</span>
      )}
      <span className="flex-1" />
      <FileCode size={12} aria-hidden className="shrink-0" />
      <span className="shrink-0 whitespace-nowrap">
        {detail.changedFiles} {detail.changedFiles === 1 ? "file" : "files"}
      </span>
      {detail.additions > 0 ? (
        <span aria-label={`${detail.additions} additions`} className="shrink-0 text-[var(--diff-add-strong)]">+{detail.additions}</span>
      ) : null}
      {detail.deletions > 0 ? (
        <span aria-label={`${detail.deletions} deletions`} className="shrink-0 text-[var(--diff-remove-strong)]">−{detail.deletions}</span>
      ) : null}
    </div>
  );
}

function LoadingHead({ known }: { known: PullRequestKnownHead | null }) {
  return (
    <div aria-busy="true" className="flex flex-col gap-1.5">
      <div className="flex h-5 items-center gap-1.5 text-caption text-muted">
        {known ? <Author author={known.author} /> : <Skeleton className="h-3 w-1/3" />}
      </div>
      <Skeleton className="h-3 w-2/3" />
    </div>
  );
}

function PullRequestDetailHeaderComponent({
  detail = null,
  known = null,
  ownRepository = null,
  isNarrow = false,
}: PullRequestDetailHeaderProps) {
  // The title lives in the pinned row above, so the head starts with who and when instead of saying it twice.
  return (
    <header
      aria-label="Pull request summary identity"
      data-pr-head=""
      className={cn("flex flex-col gap-1.5 pb-3 pt-2", isNarrow ? "px-4" : "px-6")}
    >
      {detail ? (
        <>
          <div className="flex h-5 min-w-0 items-center gap-1.5 text-caption text-muted">
            <Author author={detail.author} />
            <Age {...ageFor(detail)} />
            <span className="flex-1" />
            {trailingSlot(detail, ownRepository)}
          </div>
          <BranchLine detail={detail} />
        </>
      ) : (
        <LoadingHead known={known} />
      )}
    </header>
  );
}

/** Who and when, the branches, and the size of one pull request: the head the detail view scrolls away. */
export const PullRequestDetailHeader = memo(PullRequestDetailHeaderComponent);

PullRequestDetailHeader.displayName = "PullRequestDetailHeader";
