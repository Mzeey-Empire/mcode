import type { EndCap, EndFloor } from "@/components/ui/virtual-viewport";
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

function isContinuationNotice(item: MessageListItem): boolean {
  return item.type === "message" && (item.message.systemNotice?.kind === "provider-turn" || item.message.systemNotice?.kind === "delegated-task");
}

/** Where the newest turn's settled reply starts, and the notice that opens the turn when it continues an earlier one. */
export interface SettledTurnStart {
  /** The first row of the reply: its fold or time line, then any visuals, then the answer. */
  readonly replyKey: string;
  /** The wake-up or provider continuation notice that is the turn's first row. Absent for a turn the user started. */
  readonly noticeKey?: string;
}

/** The newest turn is the rows after the last prompt or continuation notice. Undefined when that turn wrote no answer. */
export function settledTurnStart(items: readonly MessageListItem[]): SettledTurnStart | undefined {
  let turnStart = -1;
  items.forEach((item, index) => {
    const prompt = item.type === "message" && item.message.role === "user" && !item.message.is_internal && !item.message.systemNotice;
    if (prompt || isContinuationNotice(item)) turnStart = index;
  });
  const answer = items.findIndex((item, index) => index > turnStart && item.type === "message" && item.message.role === "assistant");
  const answerItem = items[answer];
  if (answerItem?.type !== "message") return undefined;
  let start = answer;
  while (isReplyLead(items[start - 1], answerItem.message.id)) start -= 1;
  const opener = items[turnStart];
  return { replyKey: items[start].key, noticeKey: opener && isContinuationNotice(opener) ? opener.key : undefined };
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

/** Space between the pinned prompt band's bottom edge and the first row of a turn held under it. */
export const HELD_TURN_GAP = 8;

/**
 * Where a held turn's first row rests, measured from the top inset's edge. The band hangs from the chrome's bottom
 * edge, so its measured height plus a gap is the row's distance below the chrome, and the top inset's edge already
 * sits `insetGap` of that below it. A turn that fits between this line and the bottom inset never reaches it, since
 * following the end then keeps its start lower; only a turn too tall to fit is held here.
 */
export function heldTurnLine(bandHeight: number, insetGap: number): number {
  return Math.max(0, bandHeight + HELD_TURN_GAP - insetGap);
}

/** The band's padding under the prompt card (`pb-2` in StickyUserMessage), which the band's bottom edge includes. */
export const BAND_BOTTOM_PADDING = 8;

/**
 * Where a Still running group's first row rests under the band. The group opens with its own 20px lead, the gap
 * between transcript groups, so the lead alone sets the space under the prompt card: the row starts at the card's
 * bottom edge, not at the band's, whose padding and the held gap would each add to it (about 36px to the heading).
 */
export function stillRunningLine(line: number): number {
  return Math.max(0, line - HELD_TURN_GAP - BAND_BOTTOM_PADDING);
}

/**
 * How much of an answer's tail may show under the band before the view lifts it clear: the action row (24px) and its
 * row padding, the gap above it and the one text line the band's edge hides whole.
 */
const ANSWER_TAIL_REACH = 72;

function isAnswerFooterRow(item: MessageListItem): boolean {
  return item.type === "turn-meta-line" || item.type === "still-running" || item.type === "turn-changes" || item.type === "turn-end-notice";
}

/**
 * Where following the end must not rest while a continuation turn (a wake-up or provider continuation) is the newest.
 * Its pinned prompt is an older one, and the answer before it sits between the two. With the turn short, plain
 * end-following scrolls that answer under the band but for its action row, which then sits alone under the prompt
 * with its text gone. The floor lifts the answer's bottom edge to the held line instead, so what follows the answer
 * (its still-running work, or the notice) opens under the band. A turn the reader started has its own prompt between.
 */
export function answerTailFloor(items: readonly MessageListItem[], line: number): EndFloor | undefined {
  let opener = -1;
  items.forEach((item, index) => {
    const prompt = item.type === "message" && item.message.role === "user" && !item.message.is_internal && !item.message.systemNotice;
    if (prompt || isContinuationNotice(item)) opener = index;
  });
  if (opener < 0 || !isContinuationNotice(items[opener])) return undefined;
  let index = opener - 1;
  while (index >= 0 && isAnswerFooterRow(items[index])) index -= 1;
  const answer = items[index];
  if (answer?.type !== "message" || answer.message.role !== "assistant") return undefined;
  // The answer's closing edge is where the group after it begins, so a group that leads with its own gap sits closer.
  const top = items[index + 1]?.type === "still-running" ? stillRunningLine(line) : line;
  return { key: answer.key, top, reach: ANSWER_TAIL_REACH + (line - top) };
}

/**
 * Whether a Still running group has a tile closing up over time. Its row shrinking under the answer is what the view
 * following the end must ride out without dipping. A cut tile is gone in the frame it is set, together with whatever
 * landed below it, so there is no shrink to ride out.
 */
export function hasLeavingWork(items: readonly MessageListItem[]): boolean {
  return items.some((item) => item.type === "still-running"
    && item.members.some((member) => member.exit !== undefined && member.exit !== "cut"));
}

/**
 * Whether a view following the end this close to the top of the transcript should hold its rest while rows shrink and
 * others follow: a live turn swapping its status row for text, or a settled turn's work collapsing into its fold. Near
 * the top the view cannot take a shrink up by scrolling: it drops part of the way, and rises again when the rows that
 * follow arrive. Holding the rest keeps what is above still. Deeper in, a shrink is taken up by scrolling and the
 * text stays where it is on screen, so a hold would only lift it off the bottom edge and leave blank space under it.
 */
export function holdsRestNearTop(scrollTop: number, viewportHeight: number): boolean {
  return scrollTop <= viewportHeight;
}

/**
 * Whether the rows about to be installed may shrink under a view following the end while more rows are on their way.
 * Near the top of the transcript that is a live turn swapping its status row for the text that replaces it, and a
 * settled turn's work collapsing into its fold, whether or not its reply's start is still in view. With a floor under
 * the end it is also a finished tile closing up under the answer a continuation is about to follow.
 */
export function shouldHoldEndRest({ previous, next, following, hasFloors, scrollTop, viewportHeight }: {
  readonly previous: readonly MessageListItem[];
  readonly next: readonly MessageListItem[];
  readonly following: boolean;
  readonly hasFloors: boolean;
  readonly scrollTop: number;
  readonly viewportHeight: number;
}): boolean {
  if (holdsRestNearTop(scrollTop, viewportHeight) && (hasLiveTurnRows(next) || settledAtTail(previous, next, following) !== undefined)) return true;
  return hasFloors && hasLeavingWork(next);
}

/**
 * How far below the held line the end may leave a running Still running block's bottom edge and still lift it clear.
 * The band's solid strip hides one piece whole, and a block with less than 40px beyond it counts as out of view (the
 * "task running" marker stands in for it). A block that shows more than that is left where it falls, since it is read.
 */
const RUNNING_BLOCK_REACH = 96;

/**
 * Where following the end must not rest while work still runs in a Still running block that a continuation notice
 * follows. The turn is short, so it rests low and the block lands under the pinned prompt band, hidden by it and by the
 * strip that keeps a cut tile whole. What reads is an empty band between the prompt and the notice, with the marker
 * pointing at what is hidden. The floor lifts the block's bottom edge to the held line instead, so the notice opens
 * right under the band as it does when no work runs. The block keeps its place in the transcript; scrolling up shows it.
 */
export function runningBlockFloor(items: readonly MessageListItem[], line: number): EndFloor | undefined {
  let opener = -1;
  items.forEach((item, index) => {
    const prompt = item.type === "message" && item.message.role === "user" && !item.message.is_internal && !item.message.systemNotice;
    if (prompt || isContinuationNotice(item)) opener = index;
  });
  if (opener < 0 || !isContinuationNotice(items[opener])) return undefined;
  for (let index = opener - 1; index >= 0 && isAnswerFooterRow(items[index]); index -= 1) {
    const row = items[index];
    if (row.type === "still-running" && row.members.some((member) => member.finishedAt === undefined)) {
      return { key: row.key, top: line, reach: RUNNING_BLOCK_REACH };
    }
  }
  return undefined;
}

/** Every floor under following the end for these rows, see {@link answerTailFloor} and {@link runningBlockFloor}. */
export function endFloors(items: readonly MessageListItem[], line: number): EndFloor[] {
  return [answerTailFloor(items, line), runningBlockFloor(items, line)].filter((floor) => floor !== undefined);
}

/**
 * The turn that just settled under a reader following the end, or undefined when none did: the newest turn has no live
 * rows left and either had them before or arrived already continued. Whether its reply start is still in view is a
 * separate question, see {@link endCapForRows}.
 */
export function settledAtTail(previous: readonly MessageListItem[], next: readonly MessageListItem[], following: boolean): SettledTurnStart | undefined {
  if (!following || hasLiveTurnRows(next)) return undefined;
  const turn = settledTurnStart(next);
  if (!turn) return undefined;
  const arrivedContinued = turn.noticeKey !== undefined && !previous.some((item) => item.key === turn.noticeKey);
  return hasLiveTurnRows(previous) || arrivedContinued ? turn : undefined;
}

/**
 * What following the end may do when the rows change. A turn that settles while the reader follows the end
 * keeps its reply's start in view: the rows that settling adds below it (the work it outlived, the footer) would
 * otherwise scroll the answer off the top before it is read. A reply already read past its start, as a long
 * streamed answer is, keeps following. A turn at work lifts the cap.
 *
 * A turn that continues an earlier one (a wake-up or provider continuation) is held at its notice instead, whether it
 * settled under the reader or arrived already settled: the notice says whose answer follows, and with only the fold
 * under the band the answer reads as the reply to the prompt pinned above it.
 */
export function endCapForRows({ previous, next, following, previousTopOf, line }: {
  readonly previous: readonly MessageListItem[];
  readonly next: readonly MessageListItem[];
  readonly following: boolean;
  /** Where a row of the previous layout started, from the top inset's edge. */
  readonly previousTopOf: (key: string) => number | undefined;
  /** How far below the top inset's edge the reply's start rests, see {@link heldTurnLine}. */
  readonly line: number;
}): EndCap | undefined | "keep" {
  if (hasLiveTurnRows(next)) return undefined;
  const turn = settledAtTail(previous, next, following);
  if (!turn) return "keep";
  const top = previousTopOf(turn.replyKey);
  if (top !== undefined && top < line) return "keep";
  return { key: turn.noticeKey ?? turn.replyKey, top: line };
}
