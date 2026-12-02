import type { PullRequestDetail, PullRequestReviewer } from "@mcode/contracts/pull-requests";
import { Users } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { safePullRequestHttpUrl } from "./safePullRequestHttpUrl";

function reviewerLabel(reviewer: PullRequestReviewer): string {
  if (reviewer.target.kind === "user") return reviewer.target.actor.login;
  return `${reviewer.target.organization}/${reviewer.target.slug}`;
}

function reviewerAvatarUrl(reviewer: PullRequestReviewer): string | null {
  if (reviewer.target.kind !== "user" || !reviewer.target.actor.avatarUrl) return null;
  return safePullRequestHttpUrl(reviewer.target.actor.avatarUrl);
}

function reviewerStateLabel(state: PullRequestReviewer["state"]): string {
  switch (state) {
    case "requested":
      return "Review requested";
    case "approved":
      return "Approved";
    case "changes_requested":
      return "Changes requested";
    case "commented":
      return "Commented";
    case "dismissed":
      return "Dismissed";
    case "pending":
      return "Review pending";
  }
}

function reviewerStateTone(state: PullRequestReviewer["state"]): string {
  if (state === "approved") return "bg-[var(--diff-add-strong)]";
  if (state === "changes_requested") return "bg-destructive";
  if (state === "requested" || state === "pending") return "bg-primary";
  if (state === "commented") return "bg-muted";
  return "bg-muted/45";
}

/** The reviewers of a pull request as avatars with their review state in the tooltip; nothing when there are none. */
export function PullRequestReviewers({ detail }: { detail: Pick<PullRequestDetail, "reviewers"> }) {
  if (detail.reviewers.length === 0) return null;
  return (
    <div className="flex min-w-0 items-center gap-2 text-caption text-muted">
      <Users size={14} aria-hidden className="shrink-0" />
      <span>Reviewers</span>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-ink/90">
        {detail.reviewers.map((reviewer) => {
          const label = reviewerLabel(reviewer);
          const stateLabel = reviewerStateLabel(reviewer.state);
          const avatar = reviewerAvatarUrl(reviewer);
          return (
            <Tooltip key={label}>
              <TooltipTrigger
                render={
                  <span
                    role="img"
                    tabIndex={0}
                    aria-label={`${label}, ${stateLabel}`}
                    className="relative inline-flex size-5 shrink-0 rounded-full outline-none ring-offset-page focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2"
                  />
                }
              >
                {avatar ? (
                  <img src={avatar} alt="" className="size-5 rounded-full object-cover" />
                ) : (
                  <span aria-hidden className="inline-flex size-5 items-center justify-center rounded-full bg-hover text-xs font-medium uppercase text-muted">
                    {label.charAt(0)}
                  </span>
                )}
                <span
                  aria-hidden
                  data-review-state={reviewer.state}
                  className={cn("absolute -bottom-0.5 -right-0.5 size-2 rounded-full border border-page", reviewerStateTone(reviewer.state))}
                />
              </TooltipTrigger>
              <TooltipContent sideOffset={6}>
                <span>{label}</span>
                <span className="opacity-65">· {stateLabel}</span>
              </TooltipContent>
            </Tooltip>
          );
        })}
      </div>
    </div>
  );
}
