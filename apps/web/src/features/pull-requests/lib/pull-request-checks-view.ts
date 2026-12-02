import type { PullRequestCheck, PullRequestCheckState, PullRequestDetail } from "@mcode/contracts/pull-requests";
import { formatDuration } from "@/lib/time";

/** The detail fields the Checks section reads its counts from: the same ones the tab row's check status reads. */
export type PullRequestChecksCounts = Pick<PullRequestDetail, "checks" | "checkCount">;

/** Checks that need a look come first: failures, then running ones, then every other state. */
const LISTED_ORDER: Readonly<Record<PullRequestCheckState, number>> = {
  failing: 0,
  cancelled: 0,
  pending: 1,
  unknown: 2,
  neutral: 3,
  skipped: 3,
  passing: 4,
};

/** The checks Summary lists and the passing ones it folds, each in the order they should show. */
export interface SplitChecks {
  readonly listed: readonly PullRequestCheck[];
  readonly passed: readonly PullRequestCheck[];
}

/**
 * Splits the loaded checks into those Summary lists (everything not passing, failures first) and the passing
 * ones it folds under "N passed". Checks of equal rank keep the order GitHub returned them in.
 */
export function splitChecks(checks: readonly PullRequestCheck[]): SplitChecks {
  const listed: PullRequestCheck[] = [];
  const passed: PullRequestCheck[] = [];
  for (const check of checks) (check.state === "passing" ? passed : listed).push(check);
  listed.sort((a, b) => LISTED_ORDER[a.state] - LISTED_ORDER[b.state]);
  return { listed, passed };
}

/**
 * The number on the fold, "N passed". It is the pull request's own passing count, which is true before every
 * check page has loaded, so it matches the tab row's status; a loaded page can only raise it.
 */
export function passedCheckCount(detail: PullRequestChecksCounts, loadedPassed: number): number {
  return Math.max(detail.checks.passing, loadedPassed);
}

/**
 * What the folded Checks heading says, from the same counts the tab row's status uses: "1 failing",
 * "2 running", "9 passed", the plain count when nothing passed, or "None".
 */
export function checksFoldSummary(detail: PullRequestChecksCounts): string {
  if (detail.checkCount === 0) return "None";
  const { failing, running, passing } = detail.checks;
  if (failing > 0) return `${failing} failing`;
  if (running > 0) return `${running} running`;
  if (passing > 0) return `${passing} passed`;
  return `${detail.checkCount} ${detail.checkCount === 1 ? "check" : "checks"}`;
}

/** How long a finished check ran, such as "2m 14s". A running check, or one without both times, has none. */
export function checkDurationLabel(check: PullRequestCheck): string | null {
  if (check.state === "pending" || !check.startedAt || !check.completedAt) return null;
  const seconds = Math.round((Date.parse(check.completedAt) - Date.parse(check.startedAt)) / 1_000);
  return Number.isFinite(seconds) && seconds >= 0 ? formatDuration(seconds) : null;
}
