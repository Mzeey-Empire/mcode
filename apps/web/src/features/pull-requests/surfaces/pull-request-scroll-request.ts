/**
 * A pending request to bring something into view, such as the Checks section or a comment just posted. It is a
 * flag the receiver clears once handled, not a counter, because the request often arrives from another view:
 * the receiver then mounts with the request already made, and a counter it had never seen change would be
 * mistaken for an old one.
 */
export interface PullRequestScrollRequest {
  readonly requested: boolean;
  readonly onHandled: () => void;
}

/** A request that is never pending, for views rendered without an owner that raises one. */
export const NO_SCROLL_REQUEST: PullRequestScrollRequest = { requested: false, onHandled: () => undefined };
