import type {
  PullRequestCheck,
  PullRequestDetail,
  PullRequestMergeMethod,
  PullRequestMergeState,
} from "@mcode/contracts/pull-requests";

/** How the merge bar words and describes one merge method. */
export interface PullRequestMergeMethodCopy {
  readonly method: PullRequestMergeMethod;
  /** The main button's label for this method. */
  readonly action: string;
  /** The menu row's name. */
  readonly menu: string;
  /** What the method does to the base branch, shown under the menu row's name. */
  readonly description: string;
  /** The scheduled auto-merge's verb, as in "Squashes when checks pass". */
  readonly verb: string;
}

const METHOD_COPY: Record<PullRequestMergeMethod, PullRequestMergeMethodCopy> = {
  squash: {
    method: "squash",
    action: "Squash and merge",
    menu: "Squash",
    description: "One commit on the base branch",
    verb: "Squashes",
  },
  merge: {
    method: "merge",
    action: "Merge",
    menu: "Merge commit",
    description: "Keep every commit",
    verb: "Merges",
  },
  rebase: {
    method: "rebase",
    action: "Rebase and merge",
    menu: "Rebase",
    description: "Replay commits onto the base branch",
    verb: "Rebases",
  },
};

const METHOD_ORDER: readonly PullRequestMergeMethod[] = ["squash", "merge", "rebase"];

/** The wording of one merge method. */
export function pullRequestMergeMethodCopy(method: PullRequestMergeMethod): PullRequestMergeMethodCopy {
  return METHOD_COPY[method];
}

/** The methods the repository allows, in the menu's order. */
export function allowedPullRequestMergeMethods(
  detail: Pick<PullRequestDetail, "mergeMethods">,
): readonly PullRequestMergeMethodCopy[] {
  return METHOD_ORDER.filter((method) => detail.mergeMethods.includes(method)).map((method) => METHOD_COPY[method]);
}

/**
 * The method the bar acts with: the viewer's choice while the repository still allows it, otherwise the
 * repository's default. A scheduled auto-merge keeps the method it was scheduled with.
 */
export function resolvePullRequestMergeMethod(
  detail: Pick<PullRequestDetail, "mergeMethods" | "defaultMergeMethod" | "mergeState">,
  selected: PullRequestMergeMethod | null,
): PullRequestMergeMethod {
  const scheduled = detail.mergeState?.autoMerge?.method;
  if (scheduled) return scheduled;
  return selected && detail.mergeMethods.includes(selected) ? selected : detail.defaultMergeMethod;
}

/** The label the main button wears once the first click armed it. */
export function pullRequestArmedMergeLabel(label: string, now: boolean): string {
  if (now) return "Confirm merge now";
  return `Confirm ${label.charAt(0).toLowerCase()}${label.slice(1)}`;
}

/** The glyph the bar's left side draws. */
export type PullRequestMergeBarGlyph = "ready" | "failed" | "running" | "draft" | "info";

/** The bar's left side: an icon, one line, and an optional line beneath. */
export interface PullRequestMergeBarStatus {
  readonly glyph: PullRequestMergeBarGlyph;
  /** `error` draws the failure red; `ok` draws the success green. */
  readonly tone: "neutral" | "ok" | "error";
  readonly text: string;
  readonly subText: string | null;
}

/** What the bar's right side offers. */
export type PullRequestMergeBarAction =
  | { readonly kind: "none" }
  | { readonly kind: "ready-for-review" }
  /** A direct merge. `bypass` merges past failing required checks and draws the outline button. */
  | {
      readonly kind: "merge";
      readonly style: "primary" | "bypass";
      readonly label: string;
      readonly disabledReason: string | null;
    }
  /** Merge when ready: schedules auto-merge. Its menu carries Merge now only for a viewer who can bypass. */
  | { readonly kind: "schedule"; readonly label: string; readonly allowMergeNow: boolean }
  /** The outline split button that stands in for Merge when ready when it is unavailable but bypass is not. */
  | { readonly kind: "merge-now"; readonly label: string }
  | { readonly kind: "cancel-auto-merge" };

/** Everything the bar shows for one open pull request. */
export interface PullRequestMergeBar {
  readonly status: PullRequestMergeBarStatus;
  readonly action: PullRequestMergeBarAction;
  /** The method the action uses. */
  readonly method: PullRequestMergeMethod;
}

/** The facts the bar chooses its row from. */
export interface PullRequestMergeBarInput {
  readonly detail: PullRequestDetail;
  /** The viewer's chosen method, or null for the repository's default. */
  readonly selectedMethod: PullRequestMergeMethod | null;
  /** The viewer's token may merge at all (`capabilities.merge`). */
  readonly mergeCapabilityAllowed: boolean;
  /** The viewer's token may change readiness (`capabilities.readiness`). */
  readonly readinessCapabilityAllowed: boolean;
  /** Every check of the pull request, or null until the whole list is loaded. Names only the left text. */
  readonly checks: readonly PullRequestCheck[] | null;
  /** A merge is in flight or just accepted and the detail has not caught up. */
  readonly merging: boolean;
  /** The view could not refresh, so a bypass reads as the plain merge it is held back to. */
  readonly stale?: boolean;
}

const NO_ACTION = { kind: "none" } as const;

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function nameList(names: readonly string[]): string {
  if (names.length <= 2) return names.join(", ");
  return `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}

interface BlockingFailures {
  readonly count: number;
  readonly names: readonly string[];
}

/**
 * The failing checks that hold the merge. Once every check is loaded, a failing check GitHub does not require
 * is left out, because it never blocks the merge; before that, the summary's count stands in.
 */
function blockingFailures(detail: PullRequestDetail, checks: readonly PullRequestCheck[] | null): BlockingFailures {
  if (!checks) return { count: detail.checks.failing, names: [] };
  const names = checks
    .filter((check) => check.state === "failing" && check.isRequired !== false)
    .map((check) => check.name);
  return { count: names.length, names };
}

function failedText(failures: BlockingFailures): string {
  return failures.names.length > 0 ? `${nameList(failures.names)} failed` : `${plural(failures.count, "check")} failed`;
}

function blockedByText(failures: BlockingFailures): string {
  return failures.names.length > 0 ? `Blocked by ${nameList(failures.names)}` : `Blocked by ${plural(failures.count, "failing check")}`;
}

function reviewBlockText(detail: PullRequestDetail): string {
  if (detail.reviewDecision === "changes_requested") return "Changes requested";
  if (detail.reviewDecision === "review_required") return "Review required";
  return "Blocked by branch rules";
}

function status(
  glyph: PullRequestMergeBarGlyph,
  tone: PullRequestMergeBarStatus["tone"],
  text: string,
  subText: string | null = null,
): PullRequestMergeBarStatus {
  return { glyph, tone, text, subText };
}

function nobodyApproved(detail: PullRequestDetail): boolean {
  return !detail.reviewers.some((reviewer) => reviewer.state === "approved");
}

/** Optional checks still running or failing keep their text on the left of a ready bar. */
function readySubText(detail: PullRequestDetail, failures: BlockingFailures): string | null {
  const parts: string[] = [];
  if (nobodyApproved(detail)) parts.push("No approvals yet");
  if (detail.checks.running > 0) parts.push(`${plural(detail.checks.running, "check")} running`);
  if (detail.checks.failing > 0) parts.push(failedText({ count: detail.checks.failing, names: failures.names }));
  return parts.length > 0 ? parts.join(" · ") : null;
}

interface Viewer {
  readonly canMerge: boolean;
  readonly canBypass: boolean;
  readonly canSchedule: boolean;
  readonly canCancel: boolean;
}

function viewerOf(input: PullRequestMergeBarInput, mergeState: PullRequestMergeState): Viewer {
  const merge = input.mergeCapabilityAllowed;
  const canMerge = merge && mergeState.viewerCanMerge;
  return {
    canMerge,
    canBypass: canMerge && input.detail.viewerCanBypassMergeRequirements === true,
    // Scheduling is a merge action too, so a viewer without merge permission gets no Merge when ready.
    canSchedule: canMerge && mergeState.viewerCanEnableAutoMerge && mergeState.autoMergeAllowed,
    canCancel: merge && mergeState.viewerCanDisableAutoMerge,
  };
}

function mergeAction(label: string, style: "primary" | "bypass", disabledReason: string | null = null) {
  return { kind: "merge", style, label, disabledReason } as const;
}

/** The row while required checks or reviews hold the merge and nothing has failed. */
function pendingRow(
  input: PullRequestMergeBarInput,
  mergeState: PullRequestMergeState,
  viewer: Viewer,
): Pick<PullRequestMergeBar, "status" | "action"> {
  const { detail } = input;
  const running = detail.checks.running;
  const settingOff = !mergeState.autoMergeAllowed;
  let text = reviewBlockText(detail);
  if (running > 0) text = settingOff ? "Auto-merge is off in this repository" : `${plural(running, "check")} running`;
  const glyph = running > 0 ? "running" : "info";
  let action: PullRequestMergeBarAction = NO_ACTION;
  if (viewer.canSchedule) action = { kind: "schedule", label: "Merge when ready", allowMergeNow: viewer.canBypass };
  else if (viewer.canBypass) action = { kind: "merge-now", label: "Merge now, without waiting" };
  return { status: status(glyph, "neutral", text), action };
}

/** The row while a required check failed. */
function failingRow(
  failures: BlockingFailures,
  methodAction: string,
  viewer: Viewer,
  stale: boolean,
): Pick<PullRequestMergeBar, "status" | "action"> {
  if (viewer.canBypass) {
    return {
      status: status("failed", "error", failedText(failures)),
      // A view that could not refresh may be showing a failure that has since cleared, so it never says "anyway".
      action: mergeAction(stale ? methodAction : `${methodAction} anyway`, "bypass"),
    };
  }
  const action: PullRequestMergeBarAction = viewer.canSchedule
    ? { kind: "schedule", label: "Merge when ready", allowMergeNow: false }
    : NO_ACTION;
  return { status: status("failed", "error", blockedByText(failures)), action };
}

function readyRow(
  input: PullRequestMergeBarInput,
  failures: BlockingFailures,
  methodAction: string,
  viewer: Viewer,
): Pick<PullRequestMergeBar, "status" | "action"> {
  return {
    status: status("ready", "ok", "Ready to merge", readySubText(input.detail, failures)),
    action: viewer.canMerge ? mergeAction(methodAction, "primary") : NO_ACTION,
  };
}

function rowFor(
  input: PullRequestMergeBarInput,
  mergeState: PullRequestMergeState,
  methodAction: string,
): Pick<PullRequestMergeBar, "status" | "action"> {
  const viewer = viewerOf(input, mergeState);
  const failures = blockingFailures(input.detail, input.checks);
  switch (mergeState.status) {
    case "clean":
    case "has_hooks":
    case "unstable":
      return readyRow(input, failures, methodAction, viewer);
    case "behind":
      return { status: status("info", "neutral", "Behind the base branch"), action: NO_ACTION };
    case "dirty":
      return { status: status("failed", "error", "Conflicts with the base branch"), action: NO_ACTION };
    case "unknown":
      return {
        status: status("running", "neutral", "Checking whether it can merge"),
        action: viewer.canMerge
          ? mergeAction(methodAction, "primary", "Checking whether it can merge")
          : NO_ACTION,
      };
    case "blocked":
      return failures.count > 0
        ? failingRow(failures, methodAction, viewer, input.stale === true)
        : pendingRow(input, mergeState, viewer);
  }
}

function scheduledRow(viewer: Viewer, method: PullRequestMergeMethod): Pick<PullRequestMergeBar, "status" | "action"> {
  return {
    status: status("running", "neutral", "Auto-merge is on", `${METHOD_COPY[method].verb} when checks pass`),
    action: viewer.canCancel ? { kind: "cancel-auto-merge" } : NO_ACTION,
  };
}

/**
 * Choose what the merge bar shows for one pull request, from GitHub's merge state and what the viewer may do.
 * Returns null when the bar has nothing to say: a merged or closed pull request, or a server that sends no merge
 * state.
 *
 * The check summary only words the left side. It never grants or removes an action; GitHub's own merge state
 * does. A base that requires a merge queue, a conflict, and a branch that is behind its base all leave the bar
 * with text and no merge action.
 */
export function derivePullRequestMergeBar(input: PullRequestMergeBarInput): PullRequestMergeBar | null {
  const { detail } = input;
  if (detail.state !== "open") return null;
  const method = resolvePullRequestMergeMethod(detail, input.selectedMethod);
  const copy = METHOD_COPY[method];
  if (input.merging) {
    return {
      method,
      status: status("running", "neutral", `Merging into ${detail.base.name}`, `#${detail.identity.number}`),
      action: NO_ACTION,
    };
  }
  if (detail.readiness === "draft") {
    return {
      method,
      status: status("draft", "neutral", "Draft"),
      action: input.readinessCapabilityAllowed ? { kind: "ready-for-review" } : NO_ACTION,
    };
  }
  const mergeState = detail.mergeState;
  if (!mergeState) return null;
  if (mergeState.autoMerge && !mergeState.queueRequired) {
    return { method, ...scheduledRow(viewerOf(input, mergeState), method) };
  }
  const row = rowFor(input, mergeState, copy.action);
  // A queue-required base takes merges only through the queue (native stack scope aside, ticket 23).
  return { method, ...row, action: mergeState.queueRequired ? NO_ACTION : row.action };
}

