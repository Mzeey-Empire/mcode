type RelativeAge = { readonly now: true } | { readonly now: false; readonly count: number; readonly unit: "m" | "h" | "d" };

function relativeAge(iso: string, now: number): RelativeAge {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return { now: true };
  // Floor each unit so a label never rounds up into the next unit before the
  // boundary is actually reached (e.g. 59m must not read as "1h ago").
  const sec = Math.max(0, Math.floor((now - then) / 1000));
  if (sec < 45) return { now: true };
  const min = Math.floor(sec / 60);
  if (min < 60) return { now: false, count: min, unit: "m" };
  const hr = Math.floor(min / 60);
  if (hr < 24) return { now: false, count: hr, unit: "h" };
  return { now: false, count: Math.floor(hr / 24), unit: "d" };
}

/** Format an ISO timestamp as a short relative label, e.g. "just now", "6m ago", "3h ago", "2d ago". */
export function formatRelative(iso: string, now: number = Date.now()): string {
  const age = relativeAge(iso, now);
  return age.now ? "just now" : `${age.count}${age.unit} ago`;
}

/**
 * Format an ISO timestamp as a bare age, e.g. "now", "6m", "3h", "2d", for lists where the column already says it is
 * an age, such as comment times, timeline rows and commit pickers.
 */
export function formatRelativeCompact(iso: string, now: number = Date.now()): string {
  const age = relativeAge(iso, now);
  return age.now ? "now" : `${age.count}${age.unit}`;
}
