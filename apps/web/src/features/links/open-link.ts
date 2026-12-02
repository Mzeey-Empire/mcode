import { openUrlInPreview } from "@/features/preview/navigation/open-url-in-preview";
import { openPullRequestTabInPanel } from "@/features/pull-requests/panel/open-pull-request-panel";
import { pullRequestOfUrl } from "@/features/pull-requests/pull-request-url";
import { useSettingsStore } from "@/stores/settingsStore";
import {
  destinationOf,
  isModifiedClick,
  isWebLink,
  linkKindOf,
  type LinkDestination,
} from "./link-destinations";

/** Opens an address in the system browser; the web app has no other browser, so it opens a new tab. */
export function openInSystemBrowser(url: string): void {
  const openExternal = window.desktopBridge?.openExternalUrl;
  if (openExternal) {
    void openExternal(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

/**
 * Opens a link at one destination. A destination that cannot serve this link opens the system browser
 * instead, so a click never goes nowhere: the right panel needs a thread and a pull request address, and the
 * in-app Browser needs a thread to own the tab.
 */
export function openLinkAt(url: string, destination: LinkDestination, threadId: string | null | undefined): void {
  if (!isWebLink(url)) return;
  if (destination === "panel") {
    const pullRequest = pullRequestOfUrl(url);
    if (pullRequest && threadId && openPullRequestTabInPanel(threadId, pullRequest.repository, pullRequest.number)) return;
  } else if (destination === "browser" && threadId) {
    openUrlInPreview({ url, threadId });
    return;
  }
  openInSystemBrowser(url);
}

/** A click on a link and what it needs to pick a destination. */
export interface LinkClick {
  readonly url: string;
  /** The thread that owns the click; null opens everything outside the app. */
  readonly threadId: string | null | undefined;
  readonly event: { readonly ctrlKey: boolean; readonly metaKey: boolean };
}

/**
 * Opens a link by the person's Links settings: a plain click follows the Click choice and a Ctrl or
 * Cmd+click follows the other one. A pull request address follows the pull request choices, any other web
 * address the web ones.
 */
export function openLink({ url, threadId, event }: LinkClick): void {
  const links = useSettingsStore.getState().settings.links;
  const destination = destinationOf(linkKindOf(url), isModifiedClick(event) ? "modifiedClick" : "click", links);
  openLinkAt(url, destination, threadId);
}
