import { destinationOf, hasInAppBrowser, type LinkDestination, type LinkSettings } from "@/features/links/link-destinations";
import { isMac } from "@/lib/platform";

/** The words after "Click:" for each place a pull request opens. */
const DESTINATION_HINT: Record<LinkDestination, string> = {
  panel: "right panel",
  browser: "in-app Browser",
  system: "system browser",
};

/** The two lines of a card's footer: what a click and a Ctrl or Cmd+click do with a pull request link. */
export interface PullRequestClickHints {
  readonly click: string;
  readonly modifiedClick: string;
}

function hintOf(destination: LinkDestination): string {
  // The web app has no in-app Browser, so both browser choices open a new tab.
  if (destination !== "panel" && !hasInAppBrowser()) return "new tab";
  return DESTINATION_HINT[destination];
}

/** The hints a card shows, read from the person's Links settings so a changed binding changes them. */
export function pullRequestClickHints(links: LinkSettings): PullRequestClickHints {
  const modifier = isMac ? "⌘" : "Ctrl";
  return {
    click: `Click: ${hintOf(destinationOf("pullRequest", "click", links))}`,
    modifiedClick: `${modifier}+click: ${hintOf(destinationOf("pullRequest", "modifiedClick", links))}`,
  };
}
