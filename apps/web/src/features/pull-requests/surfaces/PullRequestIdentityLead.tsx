import type { PullRequestIdentity, PullRequestSummary } from "@mcode/contracts/pull-requests";
import type { ThreadPullRequestState } from "@mcode/contracts/models/thread-pull-request";
import { Ban, ExternalLink } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { getPullRequestStateVisual } from "@/lib/pr-status";
import { cn } from "@/lib/utils";
import { shouldHideOwnRepository } from "./pull-request-identity-fit";
import { safePullRequestHttpUrl } from "./safePullRequestHttpUrl";

/** The state a pull request's icon shows: a draft is an open pull request that is not ready. */
export function pullRequestVisualState(
  state: PullRequestSummary["state"],
  readiness: PullRequestSummary["readiness"],
): ThreadPullRequestState {
  return state === "open" && readiness === "draft" ? "draft" : state;
}

/** The `owner/repository` text of an identity. */
export function pullRequestRepositoryName(identity: Pick<PullRequestIdentity, "owner" | "repository">): string {
  return `${identity.owner}/${identity.repository}`;
}

/** Props for {@link PullRequestIdentityLead}. */
export interface PullRequestIdentityLeadProps {
  identity: Pick<PullRequestIdentity, "owner" | "repository" | "number">;
  /** Null while only the identity is known; the title is simply left off. */
  title: string | null;
  state: ThreadPullRequestState;
  /** Where the number and title lead. Left as plain text when it is not a safe web address. */
  url: string | null;
  /**
   * The repository the thread works in, lowercased. Its name is the one that may give way to the title;
   * any other repository's name always stays. Null outside a thread.
   */
  ownRepository: string | null;
  /** The pull request could not be read: a ban stands in for the state icon. */
  unavailable?: boolean;
}

function useYieldingOwnRepository(enabled: boolean, hasTitle: boolean) {
  const titleRef = useRef<HTMLSpanElement>(null);
  const repositoryRef = useRef<HTMLSpanElement>(null);
  const repositoryWidth = useRef(0);
  const [hidden, setHidden] = useState(false);

  useLayoutEffect(() => {
    const title = titleRef.current;
    if (!enabled || !hasTitle || !title) return;
    const measure = (): void => {
      if (repositoryRef.current) repositoryWidth.current = repositoryRef.current.offsetWidth;
      setHidden((current) =>
        shouldHideOwnRepository({
          hidden: current,
          titleNaturalWidth: title.scrollWidth,
          titleVisibleWidth: title.clientWidth,
          repositoryWidth: repositoryWidth.current,
        }),
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(title);
    return () => observer.disconnect();
  }, [enabled, hasTitle]);

  return { titleRef, repositoryRef, hidden: enabled && hasTitle && hidden };
}

/**
 * The pull request's identity on one line: state icon, repository, number, and a title that fades instead of
 * pushing the controls out. The repository of the thread's own project gives way first when the title would be
 * cut; another repository's name never does, because it is what tells the pull request apart.
 */
export function PullRequestIdentityLead({ identity, title, state, url, ownRepository, unavailable = false }: PullRequestIdentityLeadProps) {
  const { Icon, color } = getPullRequestStateVisual(state);
  const repository = pullRequestRepositoryName(identity);
  const isOwn = ownRepository !== null && repository.toLowerCase() === ownRepository;
  const { titleRef, repositoryRef, hidden } = useYieldingOwnRepository(isOwn, title !== null);
  const href = url ? safePullRequestHttpUrl(url) : null;
  // The repository, number and title read as one link, so the whole name is the target and hover underlines only the name.
  const label = (
    <>
      {hidden ? null : (
        <span ref={repositoryRef} className="shrink-0 whitespace-nowrap text-body-small font-medium text-muted group-hover/identity:underline group-hover/identity:underline-offset-3">
          {repository}
        </span>
      )}
      <span className="shrink-0 font-mono text-caption tabular-nums text-link group-hover/identity:underline group-hover/identity:underline-offset-3">
        #{identity.number}
      </span>
      {title !== null ? (
        <span ref={titleRef} className="min-w-0 text-fade text-body-small font-medium text-ink">
          {title}
        </span>
      ) : null}
      {href ? <ExternalLink aria-hidden className="size-3 shrink-0 text-muted" /> : null}
    </>
  );
  const labelClass = "group/identity -ml-1 flex h-8 min-w-0 items-center gap-1.5 rounded-sm px-1";

  return (
    <div data-testid="pull-request-identity" className="flex min-w-0 flex-1 items-center">
      <span className="grid size-8 shrink-0 place-items-center">
        {unavailable ? <Ban aria-hidden className="size-4 text-muted" /> : <Icon aria-hidden className={cn("size-4", color)} />}
      </span>
      {href ? (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={title !== null ? `${repository}#${identity.number} ${title}, open on GitHub` : `${repository}#${identity.number}, open on GitHub`}
          className={labelClass}
        >
          {label}
        </a>
      ) : (
        <span className={labelClass}>{label}</span>
      )}
    </div>
  );
}
