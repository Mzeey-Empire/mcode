/** The newest row and how tall it was when the reader last had the end of the transcript in view. */
export interface TailMark {
  readonly key: string;
  readonly height: number;
}

/**
 * Whether rows arrived or grew at the tail since the reader last saw it. A disclosure opened above
 * pushes seen rows below the viewport without changing the tail, so it is not new content.
 * A reader who never reached the tail, as after restoring mid-thread, has unseen content below.
 */
export function hasUnseenTail(seen: TailMark | null, tail: TailMark | undefined, slack: number): boolean {
  if (!tail) return false;
  if (!seen) return true;
  return tail.key !== seen.key || tail.height > seen.height + slack;
}

/** Remembers the tail the reader last saw, so the jump pill appears only for content they have not read. */
export class UnseenTailWatch {
  private seen: TailMark | null = null;

  constructor(private readonly slack: number) {}

  /**
   * Reports whether the reader is caught up with the tail. Leaving the tail counts as having seen it,
   * because it may have grown since the last report.
   */
  caughtUp(tail: TailMark | undefined, atEnd: boolean, wasFollowing: boolean): boolean {
    if ((atEnd || wasFollowing) && tail) this.seen = tail;
    return atEnd || !hasUnseenTail(this.seen, tail, this.slack);
  }
}
