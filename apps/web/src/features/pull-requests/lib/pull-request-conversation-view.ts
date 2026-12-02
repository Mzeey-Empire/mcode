import type { PullRequestConversationItem } from "@mcode/contracts/pull-requests";

/** Which end of the conversation comes first. */
export type ConversationOrder = "newest" | "oldest";

/** How the Comments list is filtered and ordered. */
export interface ConversationView {
  /** Show only review threads that still need an answer. */
  readonly unresolvedOnly: boolean;
  readonly order: ConversationOrder;
}

/** Newest first, with every thread and comment shown. */
export const DEFAULT_CONVERSATION_VIEW: ConversationView = { unresolvedOnly: false, order: "newest" };

function isOpenThread(item: PullRequestConversationItem): boolean {
  return item.kind === "review_thread" && !item.isResolved;
}

/**
 * Apply the filter and order to the loaded conversation. Only review threads can be unresolved, so the
 * filter hides general comments as well as resolved threads.
 */
export function arrangeConversation(
  items: readonly PullRequestConversationItem[],
  view: ConversationView,
): PullRequestConversationItem[] {
  const shown = view.unresolvedOnly ? items.filter(isOpenThread) : [...items];
  const direction = view.order === "newest" ? -1 : 1;
  // Array.prototype.sort is stable, so items posted in the same instant keep the order the server gave them.
  return shown.sort((a, b) => direction * (Date.parse(a.createdAt) - Date.parse(b.createdAt)));
}

/**
 * The line shown on the folded Comments header: how many threads still need an answer. Null while nothing
 * is loaded and the counts say there is something to load, so the header never claims a state it cannot know.
 */
export function conversationSummary(
  items: readonly PullRequestConversationItem[],
  totalCount: number,
): string | null {
  if (items.length === 0) return totalCount === 0 ? "None" : null;
  const open = items.filter(isOpenThread).length;
  if (open === 0) return "All resolved";
  return `${open} unresolved ${open === 1 ? "thread" : "threads"}`;
}
