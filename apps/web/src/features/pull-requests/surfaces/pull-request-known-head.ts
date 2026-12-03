import type { PullRequestSummary } from "@mcode/contracts/pull-requests";

/**
 * What the detail view can paint before the detail read lands: the identity row and the state icon. An inbox
 * row satisfies it, and so does a panel tab's identity lookup, which is why the view asks for no more.
 */
export type PullRequestKnownHead = Pick<
  PullRequestSummary,
  "identity" | "url" | "title" | "state" | "readiness" | "author"
>;
