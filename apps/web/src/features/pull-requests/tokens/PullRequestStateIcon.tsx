import { GitPullRequest } from "lucide-react";
import { getPullRequestStateVisual } from "@/lib/pr-status";
import { cn } from "@/lib/utils";
import type { PullRequestTokenState } from "./pull-request-token-model";

/**
 * A pull request's state glyph in the state's colour. A state the client does not know draws the plain pull
 * request glyph in the surrounding colour, so a token never claims a state it has not read.
 */
export function PullRequestStateIcon({ state, size = 14, className }: { state: PullRequestTokenState | null; size?: number; className?: string }) {
  if (state === null) return <GitPullRequest size={size} aria-hidden className={cn("shrink-0", className)} />;
  const { Icon, color } = getPullRequestStateVisual(state);
  return <Icon size={size} aria-hidden className={cn("shrink-0", color, className)} />;
}

/** The text colour class of a state; an unknown state keeps the surrounding colour. */
export function pullRequestStateTextClass(state: PullRequestTokenState | null): string {
  return state === null ? "" : getPullRequestStateVisual(state).color;
}
