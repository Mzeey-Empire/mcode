import type { EndCap } from "@/components/ui/virtual-viewport";
import type { MessageListItem } from "./message-list-virtualization";
import { isAgentDisplayActive } from "./virtual-items";

/** Whether the rows still show a turn at work: its live status, its streaming answer or its narrative. */
export function hasLiveTurnRows(items: readonly MessageListItem[]): boolean {
  return items.some((item) => item.type === "live-work-fold"
    || item.type === "live-turn-header"
    || item.type === "narrative-flow"
    || item.type === "narrative-indicator"
    || (item.type === "message" && isAgentDisplayActive(item.agentDisplayState)));
}

function isReplyLead(item: MessageListItem | undefined, answerId: string): boolean {
  if (!item) return false;
  if (item.type === "message") return item.message.role === "system" && Boolean(item.message.visual);
  return (item.type === "work-fold" || item.type === "turn-meta-line") && item.messageId === answerId;
}

/**
 * The first row of the newest turn's settled reply: its fold or time line, then any visuals, then the answer.
 * Undefined when the turn wrote no answer.
 */
export function settledReplyStartKey(items: readonly MessageListItem[]): string | undefined {
  let lastUser = -1;
  items.forEach((item, index) => {
    if (item.type === "message" && item.message.role === "user" && !item.message.is_internal && !item.message.systemNotice) lastUser = index;
  });
  const answer = items.findIndex((item, index) => index > lastUser && item.type === "message" && item.message.role === "assistant");
  const answerItem = items[answer];
  if (answerItem?.type !== "message") return undefined;
  let start = answer;
  while (isReplyLead(items[start - 1], answerItem.message.id)) start -= 1;
  return items[start].key;
}

function isContinuationNotice(item: MessageListItem): boolean {
  return item.type === "message" && (item.message.systemNotice?.kind === "provider-turn" || item.message.systemNotice?.kind === "delegated-task");
}

/**
 * Whether the rows that arrived below the old ones begin another turn: a live block, or the notice that
 * a wake-up or provider continuation puts in the transcript. A reader held on a settled reply moves on then.
 */
export function startsNewTurn(previous: readonly MessageListItem[], next: readonly MessageListItem[]): boolean {
  const known = new Set(previous.map((item) => item.key));
  const added = next.filter((item) => !known.has(item.key));
  return hasLiveTurnRows(added) || added.some(isContinuationNotice);
}

function lastAnswerKey(items: readonly MessageListItem[]): string | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.type === "message" && item.message.role === "assistant") return item.key;
  }
  return undefined;
}

/**
 * Whether an answer landed at the tail since the previous rows. Older history paging in above changes
 * neither the last answer nor this, and a first load (no previous rows) is not an arrival.
 */
export function newAnswerLanded(previous: readonly MessageListItem[], next: readonly MessageListItem[]): boolean {
  if (previous.length === 0) return false;
  const key = lastAnswerKey(next);
  return key !== undefined && key !== lastAnswerKey(previous);
}

/**
 * What following the end may do when the rows change. A turn that settles while the reader follows the end
 * keeps its reply's start in view: the rows that settling adds below it (the work it outlived, the footer) would
 * otherwise scroll the answer off the top before it is read. A reply already read past its start, as a long
 * streamed answer is, keeps following. A turn at work lifts the cap.
 */
export function endCapForRows({ previous, next, following, previousTopOf, line }: {
  readonly previous: readonly MessageListItem[];
  readonly next: readonly MessageListItem[];
  readonly following: boolean;
  /** Where a row of the previous layout started, from the top inset's edge. */
  readonly previousTopOf: (key: string) => number | undefined;
  /** How far below the top inset's edge the reply's start rests: the bottom of the pinned prompt band. */
  readonly line: number;
}): EndCap | undefined | "keep" {
  if (hasLiveTurnRows(next)) return undefined;
  if (!following || !hasLiveTurnRows(previous)) return "keep";
  const key = settledReplyStartKey(next);
  if (key === undefined) return "keep";
  const top = previousTopOf(key);
  if (top !== undefined && top < line) return "keep";
  return { key, top: line };
}
