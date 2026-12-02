import {
  liveStackEntries,
  stackMergeNumbers,
  type PullRequestStack,
  type StackEntry,
  type StackMergeScope,
} from "@mcode/contracts/models/pull-request-stack";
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
export type PullRequestMergeBarGlyph = "ready" | "stack" | "failed" | "running" | "draft" | "info";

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

/**
 * What a merge from a GitHub stack takes and what the menu says about it. GitHub merges every unmerged pull
 * request below the one it is asked to merge, so even "This pull request" can take more than one.
 */
export interface PullRequestMergeBarStack {
  /** The scope in force: the whole stack falls back to this pull request while a draft is in it. */
  readonly scope: StackMergeScope;
  /** What the merge takes, bottom first. The last one is the pull request the merge is asked for. */
  readonly members: readonly number[];
  /** The unmerged pull request this one sits on, or null at the bottom. */
  readonly parent: number | null;
  /** A member other than this pull request that GitHub says cannot merge now, or null. */
  readonly blocked: number | null;
  /** The menu row for merging this pull request, with the pull requests it takes below it. */
  readonly ownText: string;
  /** The menu row for merging every unmerged pull request of the stack. */
  readonly wholeText: string;
  /** Why the whole stack cannot be chosen, or null when it can. */
  readonly wholeDisabledReason: string | null;
}

/** Everything the bar shows for one open pull request. */
export interface PullRequestMergeBar {
  readonly status: PullRequestMergeBarStatus;
  readonly action: PullRequestMergeBarAction;
  /** The method the action uses. */
  readonly method: PullRequestMergeMethod;
  /** Set when the pull request is in a GitHub stack: every merge of it goes through the stack merge. */
  readonly stack: PullRequestMergeBarStack | null;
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
  /**
   * The stack GitHub reports for this pull request. A chain derived from branches is never merged: it orders
   * rows, but only GitHub merges a stack all or nothing.
   */
  readonly stack?: PullRequestStack | null;
  /** The scope the viewer picked. */
  readonly stackScope?: StackMergeScope;
  /** GitHub's merge queue took the merge, and the pull request has not merged yet. */
  readonly queued?: boolean;
}

const NO_ACTION = { kind: "none" } as const;

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function sequence(numbers: readonly number[]): string {
  return numbers.map((number) => `#${number}`).join(", then ");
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

function readySubText(detail: PullRequestDetail, failures: BlockingFailures): string | null {
  const parts: string[] = [];
  if (nobodyApproved(detail)) parts.push("No approvals yet");
  if (detail.checks.running > 0) parts.push(`${plural(detail.checks.running, "check")} running`);
  if (detail.checks.failing > 0) parts.push(failedText({ count: detail.checks.failing, names: failures.names }));
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** The first member of a merge, besides this pull request, that GitHub says cannot merge now. */
function blockedMember(stack: PullRequestStack, members: readonly number[], number: number): number | null {
  const blocked = stack.entries.find(
    (entry) => entry.number !== number && members.includes(entry.number) && entry.readiness === "blocked",
  );
  return blocked?.number ?? null;
}

function ownScopeText(own: readonly number[], number: number, base: string): string {
  return own.length > 1 ? `${sequence(own)} · all or nothing` : `#${number} into ${base}`;
}

/** The unmerged members of a GitHub stack and this pull request's place among them, or null when it is not stacked. */
function liveMembers(
  stack: PullRequestStack | null | undefined,
  number: number,
): { stack: PullRequestStack; live: StackEntry[]; index: number } | null {
  if (!stack || stack.source !== "github") return null;
  const live = liveStackEntries(stack);
  const index = live.findIndex((entry) => entry.number === number);
  return index < 0 || live.length < 2 ? null : { stack, live, index };
}

/**
 * Plan a merge from a GitHub stack, or null when the pull request is not one of two or more unmerged members.
 * The whole stack is refused while any member is a draft, so a draft never merges by being swept in.
 */
export function planStackMerge(
  source: PullRequestStack | null | undefined,
  number: number,
  requested: StackMergeScope,
  base: string,
): PullRequestMergeBarStack | null {
  const found = liveMembers(source, number);
  if (!found) return null;
  const { stack, live, index } = found;
  const own = stackMergeNumbers(stack, number, "pull-request");
  const whole = stackMergeNumbers(stack, number, "stack");
  const draft = live.find((entry) => entry.state === "draft" && whole.includes(entry.number));
  const scope = requested === "stack" && !draft ? "stack" : "pull-request";
  const members = scope === "stack" ? whole : own;
  return {
    scope,
    members,
    parent: live[index - 1]?.number ?? null,
    blocked: blockedMember(stack, members, number),
    ownText: ownScopeText(own, number, base),
    wholeText: `${sequence(whole)} · all or nothing`,
    wholeDisabledReason: draft ? `#${draft.number} is a draft` : null,
  };
}

/** A merge that takes more than this pull request, which the bar words as a stack. */
function takesMany(stack: PullRequestMergeBarStack | null): stack is PullRequestMergeBarStack {
  return stack !== null && stack.members.length > 1;
}

interface Viewer {
  readonly canMerge: boolean;
  readonly canBypass: boolean;
  readonly canSchedule: boolean;
  readonly canCancel: boolean;
}

function viewerOf(
  input: PullRequestMergeBarInput,
  mergeState: PullRequestMergeState,
  stack: PullRequestMergeBarStack | null,
): Viewer {
  const merge = input.mergeCapabilityAllowed;
  const canMerge = merge && mergeState.viewerCanMerge;
  return {
    canMerge,
    // The stack merge has no bypass, so even a viewer who may bypass gets no "anyway" for a stacked pull request.
    canBypass: canMerge && stack === null && input.detail.viewerCanBypassMergeRequirements === true,
    // Scheduling is a merge action too, so a viewer without merge permission gets no Merge when ready. GitHub's
    // auto-merge is not known to take a stack, so a merge of several pull requests is never scheduled.
    canSchedule: canMerge && !takesMany(stack) && mergeState.viewerCanEnableAutoMerge && mergeState.autoMergeAllowed,
    canCancel: merge && mergeState.viewerCanDisableAutoMerge,
  };
}

function mergeAction(label: string, style: "primary" | "bypass", disabledReason: string | null = null) {
  return { kind: "merge", style, label, disabledReason } as const;
}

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

/** The ready row of a merge that takes several pull requests: it names them, or the one that holds them back. */
function stackReadyRow(
  stack: PullRequestMergeBarStack,
  methodAction: string,
  viewer: Viewer,
): Pick<PullRequestMergeBar, "status" | "action"> {
  if (stack.blocked !== null) return { status: status("failed", "error", `Blocked by #${stack.blocked}`), action: NO_ACTION };
  return {
    status: status("stack", "ok", `Stack of ${stack.members.length} ready`, `${sequence(stack.members)} · all or nothing`),
    action: viewer.canMerge ? mergeAction(methodAction, "primary") : NO_ACTION,
  };
}

function readyRow(
  input: PullRequestMergeBarInput,
  failures: BlockingFailures,
  methodAction: string,
  viewer: Viewer,
  stack: PullRequestMergeBarStack | null,
): Pick<PullRequestMergeBar, "status" | "action"> {
  if (takesMany(stack)) return stackReadyRow(stack, methodAction, viewer);
  return {
    status: status("ready", "ok", "Ready to merge", readySubText(input.detail, failures)),
    action: viewer.canMerge ? mergeAction(methodAction, "primary") : NO_ACTION,
  };
}

function rowFor(
  input: PullRequestMergeBarInput,
  mergeState: PullRequestMergeState,
  methodAction: string,
  stack: PullRequestMergeBarStack | null,
): Pick<PullRequestMergeBar, "status" | "action"> {
  const viewer = viewerOf(input, mergeState, stack);
  const failures = blockingFailures(input.detail, input.checks);
  switch (mergeState.status) {
    case "clean":
    case "has_hooks":
    case "unstable":
      return readyRow(input, failures, methodAction, viewer, stack);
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

/** What a merge in flight or queued names beneath its status: the sequence it takes, or just this pull request. */
function mergingSubText(number: number, stack: PullRequestMergeBarStack | null): string {
  return takesMany(stack) ? sequence(stack.members) : `#${number}`;
}

/**
 * What a merge in flight says it merges into. A pull request above the bottom of its stack has its parent's branch
 * as its base, which is not where the stack lands, and the stack does not carry the bottom's base.
 */
function mergingText(base: string, stack: PullRequestMergeBarStack | null): string {
  return stack !== null && stack.parent !== null ? "Merging stack" : `Merging into ${base}`;
}

function scheduledRow(viewer: Viewer, method: PullRequestMergeMethod): Pick<PullRequestMergeBar, "status" | "action"> {
  return {
    status: status("running", "neutral", "Auto-merge is on", `${METHOD_COPY[method].verb} when checks pass`),
    action: viewer.canCancel ? { kind: "cancel-auto-merge" } : NO_ACTION,
  };
}

/** The rows that come before GitHub's merge state is read: a merge under way or queued, and a draft. */
function inFlightOrDraftBar(
  input: PullRequestMergeBarInput,
  stack: PullRequestMergeBarStack | null,
): Pick<PullRequestMergeBar, "status" | "action"> | null {
  const { detail } = input;
  const number = detail.identity.number;
  if (input.merging) {
    return { status: status("running", "neutral", mergingText(detail.base.name, stack), mergingSubText(number, stack)), action: NO_ACTION };
  }
  if (input.queued) {
    return { status: status("running", "neutral", "In the merge queue", mergingSubText(number, stack)), action: NO_ACTION };
  }
  if (detail.readiness !== "draft") return null;
  const after = stack?.parent ?? null;
  return {
    status: status("draft", "neutral", "Draft", after === null ? null : `Merges after #${after}`),
    action: input.readinessCapabilityAllowed ? { kind: "ready-for-review" } : NO_ACTION,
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
  const stack = planStackMerge(input.stack, detail.identity.number, input.stackScope ?? "pull-request", detail.base.name);
  const early = inFlightOrDraftBar(input, stack);
  if (early) return { method, stack, ...early };
  const mergeState = detail.mergeState;
  if (!mergeState) return null;
  if (mergeState.autoMerge && !mergeState.queueRequired) {
    return { method, stack, ...scheduledRow(viewerOf(input, mergeState, stack), method) };
  }
  const action = METHOD_COPY[method].action;
  const row = rowFor(input, mergeState, takesMany(stack) ? `${action} stack` : action, stack);
  // A queue-required base takes a merge only through the queue. Only GitHub's stack merge reaches it, and it
  // queues the whole group or none, so a pull request in a GitHub stack keeps its action.
  return { method, stack, ...row, action: mergeState.queueRequired && stack === null ? NO_ACTION : row.action };
}
