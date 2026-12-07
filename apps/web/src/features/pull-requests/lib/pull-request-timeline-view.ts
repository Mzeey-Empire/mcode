import type { PullRequestTimelineItem } from "@mcode/contracts/pull-requests";

type TimelineItemOfKind<Kind extends PullRequestTimelineItem["kind"]> = Extract<
  PullRequestTimelineItem,
  { kind: Kind }
>;

/** One commit of a push. */
export type PullRequestTimelineCommit = TimelineItemOfKind<"commit">;

/** Low-signal events that fold into one counted row when two or more happen in a row. */
export type PullRequestMinorEvent = TimelineItemOfKind<
  "labeled" | "unlabeled" | "renamed" | "review_requested" | "review_request_removed"
>;

/** A comment GitHub hid, with the author's name and GitHub's reason, which the row shows instead of the text. */
export interface PullRequestHiddenComment {
  who: string;
  /** GitHub's reason in words, or null when GitHub gave none. */
  reason: string | null;
}

/** One line of the Timeline, after commits are grouped into pushes and low-signal events are folded. */
export type PullRequestTimelineRow =
  | {
      kind: "item";
      /** Stable identity: the event's provider ID. */
      id: string;
      at: string;
      item: PullRequestTimelineItem;
      /** Set when GitHub hid the comment; the row folds until the reader opens it. */
      hidden: PullRequestHiddenComment | null;
    }
  | {
      kind: "push";
      /** The first commit's provider ID. */
      id: string;
      /** The last commit's date, the moment the push finished. */
      at: string;
      commits: readonly PullRequestTimelineCommit[];
    }
  | {
      kind: "minor";
      /** The first event's provider ID. */
      id: string;
      at: string;
      events: readonly PullRequestMinorEvent[];
    };

const MINOR_EVENT_KINDS: ReadonlySet<PullRequestTimelineItem["kind"]> = new Set([
  "labeled",
  "unlabeled",
  "renamed",
  "review_requested",
  "review_request_removed",
]);

/** True for the low-signal events that fold into a counted row when two or more come in a row. */
export function isMinorEvent(item: PullRequestTimelineItem): item is PullRequestMinorEvent {
  return MINOR_EVENT_KINDS.has(item.kind);
}

/**
 * Oldest first, as GitHub lists events. The opening row stays first even when a commit predates it, and
 * a repeated provider ID keeps its latest copy so a re-read row never shows twice.
 */
export function sortTimelineItems(items: readonly PullRequestTimelineItem[]): PullRequestTimelineItem[] {
  const byId = new Map<string, PullRequestTimelineItem>();
  for (const item of items) byId.set(item.providerNodeId, item);
  return [...byId.values()].sort((left, right) => {
    const openedFirst = Number(right.kind === "opened") - Number(left.kind === "opened");
    if (openedFirst !== 0) return openedFirst;
    const byTime = Date.parse(left.occurredAt) - Date.parse(right.occurredAt);
    return byTime === 0 ? left.providerNodeId.localeCompare(right.providerNodeId) : byTime;
  });
}

/** GitHub's minimize reason as the words it shows, such as OFF_TOPIC as "off-topic". */
export function formatMinimizedReason(reason: string | null | undefined): string | null {
  const words = reason?.trim().toLowerCase().replace(/_/g, "-");
  return words ? words : null;
}

/** What to show in place of a comment GitHub hid, or null when the comment is visible. */
export function hiddenComment(item: PullRequestTimelineItem): PullRequestHiddenComment | null {
  if (item.kind === "issue_comment") {
    return item.isMinimized === true
      ? { who: item.actor?.login ?? "A user", reason: formatMinimizedReason(item.minimizedReason) }
      : null;
  }
  if (item.kind === "review_thread") {
    // A thread reads as its first comment: that comment names the author and carries the file link.
    const first = item.comments[0];
    return first?.isMinimized === true
      ? { who: first.author?.login ?? "A user", reason: formatMinimizedReason(first.minimizedReason) }
      : null;
  }
  return null;
}

function itemRow(item: PullRequestTimelineItem): PullRequestTimelineRow {
  return { kind: "item", id: item.providerNodeId, at: item.occurredAt, item, hidden: hiddenComment(item) };
}

function sameAuthor(left: PullRequestTimelineCommit, right: PullRequestTimelineCommit): boolean {
  return (left.actor?.providerNodeId ?? null) === (right.actor?.providerNodeId ?? null);
}

/**
 * Turn the loaded events into the rows the Timeline shows, oldest first: consecutive commits by one author
 * become one push, and two or more low-signal events in a row become one counted row. A lone low-signal
 * event stays a plain row, because folding one event hides nothing.
 */
export function buildTimelineRows(items: readonly PullRequestTimelineItem[]): PullRequestTimelineRow[] {
  const rows: PullRequestTimelineRow[] = [];
  let commits: PullRequestTimelineCommit[] = [];
  let events: PullRequestMinorEvent[] = [];

  const flushCommits = (): void => {
    const first = commits[0];
    const last = commits.at(-1);
    if (first && last) rows.push({ kind: "push", id: first.providerNodeId, at: last.occurredAt, commits });
    commits = [];
  };
  const flushEvents = (): void => {
    const first = events[0];
    if (events.length >= 2 && first) {
      rows.push({ kind: "minor", id: first.providerNodeId, at: first.occurredAt, events });
    } else {
      for (const event of events) rows.push(itemRow(event));
    }
    events = [];
  };

  for (const item of sortTimelineItems(items)) {
    if (item.kind === "commit") {
      flushEvents();
      const previous = commits.at(-1);
      if (previous && !sameAuthor(previous, item)) flushCommits();
      commits.push(item);
    } else if (isMinorEvent(item)) {
      flushCommits();
      events.push(item);
    } else {
      flushCommits();
      flushEvents();
      rows.push(itemRow(item));
    }
  }
  flushCommits();
  flushEvents();
  return rows;
}

/**
 * The provider IDs a row's open state is kept under. A run of minor events counts as open while any member
 * is, so an older page that adds events to the run does not close it.
 */
export function timelineRowMemberIds(row: PullRequestTimelineRow): readonly string[] {
  return row.kind === "minor" ? row.events.map((event) => event.providerNodeId) : [row.id];
}

function sameItems(left: readonly PullRequestTimelineItem[], right: readonly PullRequestTimelineItem[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

/**
 * Whether two rows show the same thing. Rows are rebuilt whenever the loaded events change, so a row compares by
 * the events it holds: only a row whose own events changed repaints when a page arrives.
 */
export function timelineRowsEqual(left: PullRequestTimelineRow, right: PullRequestTimelineRow): boolean {
  if (left.kind === "item" && right.kind === "item") {
    return left.item === right.item;
  }
  if (left.kind === "push" && right.kind === "push") return sameItems(left.commits, right.commits);
  if (left.kind === "minor" && right.kind === "minor") return sameItems(left.events, right.events);
  return false;
}

/** "3 minor events"; only used for a run of two or more. */
export function minorEventsLabel(count: number): string {
  return `${count} minor events`;
}

/**
 * GitHub's comparison page for a force-push, or null when either commit is unknown. The repository name is
 * encoded per segment so a name from the server cannot add path segments.
 */
export function githubCompareUrl(
  repository: { owner: string; name: string },
  beforeOid: string | null,
  afterOid: string | null,
): string | null {
  if (!beforeOid || !afterOid) return null;
  const owner = encodeURIComponent(repository.owner);
  const name = encodeURIComponent(repository.name);
  return `https://github.com/${owner}/${name}/compare/${beforeOid}...${afterOid}`;
}
