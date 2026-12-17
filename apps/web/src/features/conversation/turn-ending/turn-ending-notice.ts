import type { AgentTurnEnding, InterruptionCause, PersistedTurnFailure, SystemStopReason } from "@mcode/contracts/compat/agent-model";
import type { TurnOutcome } from "@mcode/contracts/models/turn-outcome";
import type { TurnFileEvidence } from "@mcode/contracts/models/turn-file-evidence";
import { workFoldLabel } from "../turn/WorkFold";
import { usageLimitLabel } from "./usage-limit";

/** Everything the end-notice table reads about one logical turn's latest attempt. */
export interface TurnEndingInput {
  status: TurnOutcome;
  ending: AgentTurnEnding | null;
  providerStartedAt: string | null;
  durationMs: number | null;
  /** Display name of the thread's provider, for example "Codex". */
  providerLabel: string;
  /** True while the provider status reports the user signed out. */
  providerSignedOut: boolean;
  /** The thread's first turn, whose pre-frame ending the startup trail owns. */
  isStartupTurn: boolean;
  /** Only the thread's latest turn can be retried or resumed. */
  isLatestTurn: boolean;
  executionId: string | null;
}

/** A user action a filled notice can offer. */
export type TurnEndAction = "retry" | "sign_in" | "resume";

/** A quiet one-line ending: no fill, muted title. */
export interface QuietNotice {
  style: "quiet";
  /** A stop is the default; a paused ending is one the composer tray can still resume; files reports changed-file evidence. */
  icon?: "paused" | "files";
  title: string;
  detail?: string;
}

/** A filled ending with a cause, optional raw Details, and actions. */
export interface FilledNotice {
  style: "filled";
  icon: "failed" | "interrupted";
  title: string;
  detail?: string;
  /** Raw provider text plus the turn line, shown behind "Details". */
  details?: string;
  primary?: { action: TurnEndAction; label: string };
}

/** The notice under a settled turn. */
export type TurnEndNoticeView = QuietNotice | FilledNotice;

/** How one turn ending renders: its work fold label (null hides the fold) and its notice. */
export interface TurnEndingView {
  foldLabel: string | null;
  notice: TurnEndNoticeView | null;
}

/** Value equality, because projections rebuild notices on every canonical change. */
export function sameTurnEndNotice(left: TurnEndNoticeView, right: TurnEndNoticeView): boolean {
  const before = noticeFields(left);
  const after = noticeFields(right);
  return before.length === after.length && before.every((field, index) => field === after[index]);
}

function noticeFields(notice: TurnEndNoticeView): ReadonlyArray<string | undefined> {
  if (notice.style === "quiet") return [notice.style, notice.icon, notice.title, notice.detail];
  return [notice.style, notice.icon, notice.title, notice.detail, notice.details, notice.primary?.action, notice.primary?.label];
}

const UNAVAILABLE_REASONS: Readonly<Record<Extract<TurnFileEvidence, { state: "unavailable" }>["reason"], string>> = {
  "capture-failed": "Git snapshot failed",
  "timed-out": "Timed out",
  "observation-lost": "File tracking was interrupted",
  restarted: "Mcode restarted first",
};

/**
 * The notice an ended turn's file evidence shows, or null when the changes bar
 * (recorded) or nothing (untracked) already tells the truth.
 *
 * Tracking shows nothing. The server resolves every execution, but the client learns the result from one
 * subscription-scoped push, so a client that missed it holds `tracking` for good. A row that claims work
 * is in progress then lingers under finished turns, and it would read the same on turns that used no tools.
 * The result row or the changes bar appears when the evidence lands.
 */
export function fileEvidenceNotice(evidence: TurnFileEvidence, hasChangesBar = true): QuietNotice | null {
  if (evidence.state === "recorded" && !hasChangesBar && evidence.filesChanged.length > 0) {
    const count = evidence.filesChanged.length;
    return { style: "quiet", icon: "files", title: `Changed ${count} ${count === 1 ? "file" : "files"}` };
  }
  if (evidence.state !== "unavailable") return null;
  const count = evidence.knownPaths.length;
  const reported = count === 0 ? "" : ` The agent reported ${count} changed ${count === 1 ? "file" : "files"}.`;
  return { style: "quiet", icon: "files", title: "Changed files unavailable", detail: `${UNAVAILABLE_REASONS[evidence.reason]}.${reported}` };
}

const STATUS_PHRASES: Readonly<Record<number, string>> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  408: "Request Timeout",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
  529: "Overloaded",
};

const MCODE_STOP_NOTICES: Readonly<Record<Exclude<SystemStopReason, "thread_deleted">, QuietNotice>> = {
  approval_unanswerable: { style: "quiet", title: "Stopped by Mcode", detail: "Mcode couldn't answer an approval request" },
  thread_control: { style: "quiet", title: "Stopped by another thread" },
};

/** What a recording's owner knows about a failed turn that the persisted failure does not say. */
export interface ReplayFailureContext {
  /** Why playback stopped. "diverged" means the input no longer matches the recording. */
  cause: "diverged" | null;
  /** Retry restarts that led to this run; 0 for a first run. */
  retries: number;
  /** Wall time the failure was first seen, in epoch milliseconds. */
  failedAt: number | null;
}

/** Zero-padded local 24-hour time, so two failures a few seconds apart read differently. */
function clockTime(epochMs: number): string {
  const at = new Date(epochMs);
  return [at.getHours(), at.getMinutes(), at.getSeconds()].map((part) => String(part).padStart(2, "0")).join(":");
}

/**
 * A failed turn's notice told from a recording's side. A divergence says why playback stopped in plain words
 * and keeps the process error behind Details. A turn that failed after a Retry says so, with the retry count and
 * time at the head of the detail line, so a repeat of the same failure is not mistaken for a Retry that did
 * nothing. The title stays the same across retries, so it does not reflow or reword.
 */
export function replayFailureNotice(notice: TurnEndNoticeView, replay: ReplayFailureContext): TurnEndNoticeView {
  if (notice.style !== "filled" || notice.icon !== "failed") return notice;
  const diverged = replay.cause === "diverged";
  if (!diverged && replay.retries === 0) return notice;
  const base = diverged ? "Replay stopped" : notice.title;
  const cause = diverged ? "The input no longer matches the recording. Retry restarts it, or choose another recording." : notice.detail;
  const detail = replay.retries > 0 ? [repeatLead(replay), cause].filter((part) => part).join(" · ") : cause;
  return { ...notice, title: replay.retries > 0 ? `${base} again` : base, ...(detail ? { detail } : {}) };
}

/** "Retry 2 · 21:55:37", or the time alone after the first Retry. */
function repeatLead(replay: ReplayFailureContext): string {
  const retry = replay.retries > 1 ? `Retry ${replay.retries}` : null;
  const time = replay.failedAt === null ? null : clockTime(replay.failedAt);
  return [retry, time].filter((part) => part !== null).join(" · ");
}

const HIDDEN: TurnEndingView = { foldLabel: null, notice: null };

/** Maps a turn's persisted ending to its fold label and end notice. */
export function turnEndingView(input: TurnEndingInput): TurnEndingView {
  if (input.status === "completed") return { foldLabel: workFoldLabel("completed", input.durationMs), notice: null };
  const providerStarted = input.providerStartedAt !== null;
  if (input.isStartupTurn && !providerStarted) return HIDDEN;
  const foldLabel = providerStarted ? workFoldLabel(input.status, input.durationMs) : null;
  if (input.status === "cancelled") return cancelledView(input, foldLabel);
  if (input.status === "interrupted") return { foldLabel, notice: interruptedNotice(input) };
  return { foldLabel, notice: erroredNotice(input) };
}

function cancelledView(input: TurnEndingInput, foldLabel: string | null): TurnEndingView {
  // Rows written before stop causes existed read as a user stop.
  const stop = input.ending?.outcome === "cancelled" ? input.ending.stop : { by: "user" as const };
  if (stop.by === "mcode") {
    return stop.reason === "thread_deleted" ? HIDDEN : { foldLabel, notice: MCODE_STOP_NOTICES[stop.reason] };
  }
  return input.providerStartedAt === null
    ? { foldLabel: null, notice: { style: "quiet", title: `Stopped before ${input.providerLabel} started` } }
    : { foldLabel, notice: { style: "quiet", title: "You stopped" } };
}

const INTERRUPTION_DETAILS: Readonly<Record<Exclude<InterruptionCause, "usage_limit">, (provider: string) => string>> = {
  app_closed: (provider) => `Mcode closed while ${provider} was working`,
  provider_exited: (provider) => `${provider} stopped unexpectedly`,
  saving_stopped: (provider) => `Mcode stopped saving ${provider}'s output`,
  unknown: (provider) => `${provider} stopped before finishing`,
};

function interruptedNotice(input: TurnEndingInput): TurnEndNoticeView {
  const cause = input.ending?.outcome === "interrupted" ? input.ending.cause : "unknown";
  // The composer tray owns a usage limit's Resume and Switch model, so the transcript only records the stop.
  if (cause === "usage_limit") return { style: "quiet", icon: "paused", title: `Interrupted · ${input.providerLabel} usage limit` };
  const notice: FilledNotice = {
    style: "filled",
    icon: "interrupted",
    title: "Interrupted",
    detail: INTERRUPTION_DETAILS[cause](input.providerLabel),
    primary: { action: "resume", label: "Resume" },
  };
  return input.isLatestTurn ? notice : withoutActions(notice);
}

function erroredNotice(input: TurnEndingInput): FilledNotice {
  const failure = input.ending?.outcome === "errored" ? input.ending.failure : null;
  const notice = failure ? failureNotice(failure, input) : unclassifiedNotice(input);
  return input.isLatestTurn ? notice : withoutActions(notice);
}

// Every action retries or resumes the turn, which the server refuses once a newer turn exists.
function withoutActions({ primary: _primary, ...notice }: FilledNotice): FilledNotice {
  return notice;
}

function unclassifiedNotice(input: TurnEndingInput): FilledNotice {
  return { style: "filled", icon: "failed", title: `${input.providerLabel} couldn't finish this turn`, primary: RETRY };
}

const RETRY = { action: "retry", label: "Retry" } as const;

function failureNotice(failure: PersistedTurnFailure, input: TurnEndingInput): FilledNotice {
  const details = rawDetails(failure.message, input.executionId);
  switch (failure.kind) {
    case "retryable":
      return { style: "filled", icon: "failed", title: `${input.providerLabel} stopped responding`, detail: retryableDetail(failure), details, primary: RETRY };
    case "fatal":
      return { style: "filled", icon: "failed", title: `${input.providerLabel} couldn't finish this turn`, detail: firstLine(failure.message), details, primary: RETRY };
    case "usage_limit":
      // Rows written before usage limits became interruptions keep a plain failure with Retry.
      return { style: "filled", icon: "failed", title: `${input.providerLabel} usage limit reached`, detail: usageLimitLabel(failure.limitType), details, primary: RETRY };
    case "auth":
      return {
        style: "filled",
        icon: "failed",
        title: `${input.providerLabel} is signed out`,
        detail: `Threads on ${input.providerLabel} can't run until you sign in`,
        primary: input.providerSignedOut ? { action: "sign_in", label: "Sign in" } : RETRY,
      };
  }
}

function retryableDetail(failure: PersistedTurnFailure): string {
  const phrase = failure.status === undefined ? undefined : STATUS_PHRASES[failure.status];
  if (!phrase) return firstLine(failure.message);
  const made = failure.retries?.made ?? 0;
  if (made === 0) return phrase;
  return `${phrase} after ${made} ${made === 1 ? "retry" : "retries"}`;
}

function rawDetails(message: string, executionId: string | null): string {
  return executionId ? `${message}\nturn ${executionId.slice(0, 8)}` : message;
}

function firstLine(text: string): string {
  return text.split("\n", 1)[0]!.trim();
}
