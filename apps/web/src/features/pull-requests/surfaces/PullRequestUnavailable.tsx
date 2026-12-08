import { Ban, ExternalLink, RefreshCw } from "lucide-react";
import type { ReactNode } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { safePullRequestHttpUrl } from "./safePullRequestHttpUrl";

/** Props for {@link PullRequestUnavailable}. */
export interface PullRequestUnavailableProps {
  /** `owner/repository`, as the heading names the pull request that could not be opened. */
  repository: string;
  number: number;
  /** Why it could not be opened; a plain default is used when the read gave no reason. */
  reason: string | null;
  /** The pull request's address, or one built from its repository and number. */
  url: string;
  retrying?: boolean;
  onRetry: () => void;
  /** Further actions, such as Unlink for a stored link (ticket 20). */
  actions?: ReactNode;
}

/** The address of a pull request on GitHub, for Open on GitHub when only its repository and number are known. */
export function githubPullRequestUrl(repository: string, number: number): string {
  return `https://github.com/${repository}/pull/${number}`;
}

/**
 * What a tab shows when its pull request could not be read: what it was, why, and the ways out. Retry reads it
 * again, and Open on GitHub leaves the app, so the person is never stuck on a tab that cannot load.
 */
export function PullRequestUnavailable({ repository, number, reason, url, retrying = false, onRetry, actions }: PullRequestUnavailableProps) {
  const href = safePullRequestHttpUrl(url);
  const name = `${repository}#${number}`;
  return (
    <div role="alert" className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-10 text-center">
      <Ban aria-hidden className="size-6 text-muted" />
      <p className="text-body-small font-medium text-ink">Can’t open {name}</p>
      <p className="max-w-85 text-compact text-muted">
        {reason ?? `Your GitHub account can’t see ${repository}. Sign in to GitHub with an account that has access, then retry.`}
      </p>
      <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
        <Button type="button" variant="secondary" size="compact" aria-busy={retrying} onClick={onRetry}>
          {retrying ? <Spinner size={12} aria-hidden /> : <RefreshCw aria-hidden className="size-3.5" />}
          Retry
        </Button>
        {href ? (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className={cn(buttonVariants({ variant: "ghost", size: "compact" }))}
          >
            <ExternalLink aria-hidden className="size-3.5" />
            Open on GitHub
          </a>
        ) : null}
        {actions}
      </div>
    </div>
  );
}
