import type { PullRequestBoundedDataMarker, PullRequestDetail } from "@mcode/contracts/pull-requests";
import { Pencil } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { ErrorIcon } from "@/components/ui/icon-map";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { PullRequestCommentBody } from "./PullRequestCommentBody";
import { PullRequestSummarySection } from "./PullRequestSummarySection";
import { safePullRequestHttpUrl } from "./safePullRequestHttpUrl";

/** Opens the pull request on GitHub, where its description is edited. */
function EditOnGitHub({ href }: { href: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Edit on GitHub"
            className={buttonVariants({ variant: "ghost", size: "icon-inline-sm" })}
          />
        }
      >
        <Pencil aria-hidden className="size-3" />
      </TooltipTrigger>
      <TooltipContent>Edit on GitHub</TooltipContent>
    </Tooltip>
  );
}

/** Props for {@link PullRequestDescription}. */
export interface PullRequestDescriptionProps {
  detail: Pick<PullRequestDetail, "url" | "body" | "bodyHtml">;
  /** Marks a description clipped at a transport bound. */
  boundedData: PullRequestBoundedDataMarker | null;
}

/**
 * The pull request's description, always open first, with Edit on GitHub beside its heading. GitHub's own
 * rendering shows its pictures, video and audio; the Markdown source stands in when that is missing.
 */
export function PullRequestDescription({ detail, boundedData }: PullRequestDescriptionProps) {
  const editUrl = safePullRequestHttpUrl(detail.url);
  return (
    <PullRequestSummarySection
      label="Description"
      defaultOpen
      action={editUrl ? <EditOnGitHub href={editUrl} /> : null}
    >
      <section aria-label="Description">
        {detail.body ? (
          <PullRequestCommentBody
            body={detail.body}
            bodyHtml={detail.bodyHtml}
            className="text-ink"
            proseClassName="pr-description"
          />
        ) : (
          <p className="text-caption text-muted">No description</p>
        )}
        {boundedData && (
          <p
            role="status"
            data-bounded-reason={boundedData.reason}
            className="mt-2 flex items-start gap-2 bg-hover/30 px-2.5 py-2 text-xs text-muted"
          >
            <ErrorIcon size={13} aria-hidden className="mt-0.5 shrink-0 text-primary/80" />
            Description truncated at the remote data limit.
          </p>
        )}
      </section>
    </PullRequestSummarySection>
  );
}
