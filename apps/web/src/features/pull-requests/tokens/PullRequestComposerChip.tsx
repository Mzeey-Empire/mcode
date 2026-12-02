import { cn } from "@/lib/utils";
import { pullRequestOfUrl } from "../pull-request-url";
import { pullRequestTokenAriaLabel, type KnownPullRequest } from "./pull-request-token-model";
import { PullRequestHoverCard } from "./PullRequestHoverCard";
import { PullRequestStateIcon, pullRequestStateTextClass } from "./PullRequestStateIcon";

/**
 * A pull request picked in the composer's `#` menu, drawn as its icon and number in the state's colour. The title
 * the user just picked it by comes back on hover, in the same card a chat token opens, without the click hints
 * because a click in the composer does not open the pull request. The draft carries the address, not this chip.
 */
export function PullRequestComposerChip({ url, known }: { url: string; known: KnownPullRequest }) {
  const target = pullRequestOfUrl(url);
  if (!target) return <>{url}</>;
  const label = `#${target.number}`;
  return (
    <PullRequestHoverCard target={target} repository={target.repository} known={known} showClickHints={false}>
      <span
        tabIndex={0}
        role="img"
        aria-label={pullRequestTokenAriaLabel(label, known)}
        data-pull-request-token="composer"
        className={cn(
          "mx-px inline-flex cursor-default items-center gap-1 rounded-sm align-baseline text-body-small font-medium outline-none focus-visible:ring-2 focus-visible:ring-focus/70",
          pullRequestStateTextClass(known.state),
        )}
      >
        <PullRequestStateIcon state={known.state} />
        <span className="font-mono text-[length:0.9em]">{label}</span>
      </span>
    </PullRequestHoverCard>
  );
}
