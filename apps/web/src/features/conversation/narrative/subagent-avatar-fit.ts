/** Widths, in px, of the header's avatar strip, from the group header's design. */
const AVATAR_SIZE = 24;
const AVATAR_STEP = 28;
const STRIP_PADDING = 16;
const OVERFLOW_LABEL = 28;
/** The air kept between the strip and the words after it, so a word never touches an avatar. */
const MIN_FREE = 8;

/** Avatars the header draws at most, and at most in a narrow column. */
export const WIDE_AVATAR_CAP = 5;
export const NARROW_AVATAR_CAP = 3;
/** At this container width and below, the header draws the narrow cap. */
export const NARROW_HEADER_PX = 390;

function stripWidth(count: number, total: number): number {
  const marks = count * AVATAR_STEP - (AVATAR_STEP - AVATAR_SIZE);
  return STRIP_PADDING + marks + (total > count ? OVERFLOW_LABEL : 0);
}

/**
 * How many avatars the header draws. It starts at the cap and drops one at a time, down to 1, until the
 * strip leaves {@link MIN_FREE} between itself and what follows, so avatars give way before the words, time and chevron do.
 * `room` is what the row has left once those are placed; undefined while the row has not been measured.
 */
export function avatarsThatFit({ total, narrow, room }: {
  readonly total: number;
  readonly narrow: boolean;
  readonly room: number | undefined;
}): number {
  let count = Math.min(total, narrow ? NARROW_AVATAR_CAP : WIDE_AVATAR_CAP);
  if (room === undefined) return count;
  while (count > 1 && stripWidth(count, total) + MIN_FREE > room) count -= 1;
  return count;
}
