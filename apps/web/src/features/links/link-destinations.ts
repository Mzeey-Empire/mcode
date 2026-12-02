import type { PullRequestLinkDestination, Settings } from "@mcode/contracts/models/settings";
import { pullRequestOfUrl } from "@/features/pull-requests/pull-request-url";

/**
 * The two kinds of link that follow their own click rule. A pull request link can open a tab in the right
 * panel; any other web link cannot, so its rule offers fewer places.
 */
export type LinkKind = "pullRequest" | "web";

/** Where a link opens. `web` links never use `panel`. */
export type LinkDestination = PullRequestLinkDestination;

/** The click rule of every link kind, as stored in Settings. */
export type LinkSettings = Settings["links"];

/** Which click picks a destination. */
export type LinkClickKind = "click" | "modifiedClick";

/** Every place a pull request link can open, in the order menus list them. */
export const PULL_REQUEST_DESTINATIONS: readonly LinkDestination[] = ["panel", "browser", "system"];

/** Every place any other web link can open, in the order menus list them. */
export const WEB_DESTINATIONS: readonly LinkDestination[] = ["browser", "system"];

/** Whether this client has an in-app Browser; the web app does not, so its "browser" is a new tab. */
export function hasInAppBrowser(): boolean {
  return Boolean(window.desktopBridge?.preview);
}

/** The places a link of this kind can open. */
export function destinationsOf(kind: LinkKind): readonly LinkDestination[] {
  return kind === "pullRequest" ? PULL_REQUEST_DESTINATIONS : WEB_DESTINATIONS;
}

/** Whether the address is an http(s) link the click rule governs; project files and mail links are not. */
export function isWebLink(url: string): boolean {
  const trimmed = url.trim();
  return /^https?:\/\//i.test(trimmed) && URL.canParse(trimmed);
}

/** Which rule a web link follows: a GitHub pull request address follows the pull request rule. */
export function linkKindOf(url: string): LinkKind {
  return pullRequestOfUrl(url) ? "pullRequest" : "web";
}

/** Whether the person held the modifier that picks the alternative destination: Ctrl, or Cmd on a Mac. */
export function isModifiedClick(event: { readonly ctrlKey: boolean; readonly metaKey: boolean }): boolean {
  return event.ctrlKey || event.metaKey;
}

/** Where a click on a link of this kind opens it. */
export function destinationOf(kind: LinkKind, click: LinkClickKind, links: LinkSettings): LinkDestination {
  return kind === "pullRequest" ? links.pullRequest[click] : links.web[click];
}

/** The clicks that open a link of this kind at `destination`; both when the two rules agree, none when neither does. */
export function clicksTo(kind: LinkKind, destination: LinkDestination, links: LinkSettings): LinkClickKind[] {
  return (["click", "modifiedClick"] as const).filter((click) => destinationOf(kind, click, links) === destination);
}
