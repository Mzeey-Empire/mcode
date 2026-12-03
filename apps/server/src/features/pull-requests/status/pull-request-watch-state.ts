import { z } from "zod";
import { PullRequestWakeEntrySchema } from "@mcode/contracts/models/message";
import type { PullRequestWatchEndReason } from "@mcode/contracts/models/thread-pull-request";

const commentMarkSchema = z.object({ highestId: z.number().int().nonnegative(), updatedAt: z.string().nullable() });
/** Cursors advance only after all observation pages succeed. */
export const remarkMarksSchema = z.object({
  reviews: z.union([z.array(z.number().int()).nullable(), z.number().int().nonnegative().transform(() => null)]),
  comments: commentMarkSchema, issueComments: commentMarkSchema,
});
/** Incremental remark cursors retained across restarts. */
export type RemarkMarks = z.infer<typeof remarkMarksSchema>;

/** Complete remote observation; remarks contain provenance, never untrusted bodies. */
export const watchObservationSchema = z.object({
  state: z.enum(["open", "draft", "merged", "closed"]),
  head: z.string(), conflicted: z.boolean(), viewer: z.string(),
  checks: z.enum(["none", "unknown", "pending", "passed", "failed"]),
  checkFingerprint: z.string(), failedNames: z.array(z.string().min(1)),
  remarks: z.array(z.object({ id: z.string(), kind: z.enum(["review", "changes-requested", "comment"]),
    author: z.string().nullable(), url: z.string().url() })).default([]),
  remarkMarks: remarkMarksSchema.optional(),
});
/** Snapshot retained only after every remote page succeeds. */
export type WatchObservation = z.infer<typeof watchObservationSchema>;
/** Restart-safe progress and stop counters for one watch instance. */
const baselineObservationSchema = watchObservationSchema.transform(({ remarks, ...observation }) => ({
  ...observation, remarkMarks: observation.remarkMarks
    ? { ...observation.remarkMarks, reviews: observation.remarkMarks.reviews ?? legacyMarks(remarks).reviews }
    : legacyMarks(remarks),
}));

function legacyMarks(remarks: WatchObservation["remarks"]): RemarkMarks {
  const marks: RemarkMarks = { reviews: null, comments: { highestId: 0, updatedAt: null }, issueComments: { highestId: 0, updatedAt: null } };
  const reviewIds = new Set<number>();
  for (const remark of remarks) {
    const [bucket, id] = remark.id.split(":");
    if (bucket === "reviews" && id && Number.isSafeInteger(Number(id))) reviewIds.add(Number(id));
    if (bucket === "comments" || bucket === "issue-comments") {
      const mark = bucket === "comments" ? marks.comments : marks.issueComments;
      mark.highestId = Math.max(mark.highestId, Number(id) || 0);
    }
  }
  if (reviewIds.size > 0) marks.reviews = [...reviewIds].sort((a, b) => a - b);
  return marks;
}

export const watchBaselineSchema = z.object({
  generation: z.string(), observation: baselineObservationSchema,
  headChangedAt: z.number(), checksChangedAt: z.number(), failures: z.number().int().nonnegative(),
  commentOnly: z.number().int().nonnegative(),
});
/** Persisted polling baseline, fenced by its serialized previous value. */
export type WatchBaseline = z.infer<typeof watchBaselineSchema>;
/** Durable wake evidence also retains the author and permalink used by ticket 13. */
export const pendingWatchNoticeSchema = PullRequestWakeEntrySchema().extend({
  author: z.string().nullable().optional(), url: z.string().url().optional(),
});
/** Stored notices are unbounded in count; the delivery claim applies the 32-entry bound. */
export const pendingWatchNoticesSchema = z.array(pendingWatchNoticeSchema);
type Notice = z.infer<typeof pendingWatchNoticeSchema>;
type Change = Pick<Notice, "changeKind"> & Partial<Pick<Notice, "author" | "url">>;
type Context = { previous: WatchBaseline["observation"]; next: WatchObservation };

// The spec's single Wake on list. Head changes alone deliberately produce no wake.
const WAKE_TRIGGERS: readonly ((context: Context) => Change[])[] = [
  ({ previous, next }) => next.checks === "failed" && (previous.head !== next.head || previous.checks !== "failed" || previous.checkFingerprint !== next.checkFingerprint)
    ? [{ changeKind: "checks-failed" }] : [],
  ({ previous, next }) => next.checks === "passed" && (previous.head !== next.head || previous.checks !== "passed")
    ? [{ changeKind: "checks-passed" }] : [],
  ({ next }) => {
    return next.remarks.filter((remark) => remark.author !== next.viewer)
      .map((remark) => ({ changeKind: remark.kind, author: remark.author, url: remark.url }));
  },
  ({ previous, next }) => next.conflicted && !previous.conflicted ? [{ changeKind: "conflicted" }] : [],
  ({ previous, next }) => next.state === "closed" && previous.state !== "closed" ? [{ changeKind: "closed" }] : [],
];

/** Initial baseline starts the missing-check and stalled-check clocks at watch admission. */
export function initialWatchBaseline(generation: string, observation: WatchObservation, now: number): WatchBaseline {
  return { generation, observation: baselineObservationSchema.parse(observation), headChangedAt: now, checksChangedAt: now, failures: 0, commentOnly: 0 };
}

function endReason(until: "checks" | "merged", baseline: WatchBaseline, now: number, changes: Change[]): PullRequestWatchEndReason | null {
  const observation = baseline.observation;
  if (observation.state === "merged" || observation.state === "closed") return observation.state;
  if (baseline.failures >= 8) return "read-failures";
  if (until === "checks" && changes.some(isCheckResult)) return "until-reached";
  return timeoutReason(until, baseline, now);
}

function isCheckResult(change: Change) {
  return change.changeKind === "checks-failed" || change.changeKind === "checks-passed";
}

function timeoutReason(until: "checks" | "merged", baseline: WatchBaseline, now: number): PullRequestWatchEndReason | null {
  const observation = baseline.observation;
  if (observation.checks === "none" && now - baseline.headChangedAt >= 15 * 60_000) return "no-checks";
  if (until === "checks" && observation.checks === "pending" && now - baseline.checksChangedAt >= 60 * 60_000) return "checks-stalled";
  if (baseline.commentOnly >= 10) return "comment-only-limit";
  return null;
}

/** Pure state transition used inside the same transaction as the appended notices. */
function updateBaseline(previous: WatchBaseline, next: WatchObservation | null, now: number, changes: Change[]): WatchBaseline {
  if (next === null) return { ...previous, failures: previous.failures + 1 };
  const headChanged = previous.observation.head !== next.head;
  const checksChanged = headChanged || previous.observation.checkFingerprint !== next.checkFingerprint;
  const commentOnly = changes.length > 0 && changes.every((change) => change.changeKind === "comment" || change.changeKind === "review" || change.changeKind === "changes-requested");
  return { ...previous, observation: baselineObservationSchema.parse(next),
    headChangedAt: headChanged ? now : previous.headChangedAt, checksChangedAt: checksChanged ? now : previous.checksChangedAt,
    failures: 0,
    commentOnly: commentOnly ? previous.commentOnly + 1 : changes.length > 0 || checksChanged ? 0 : previous.commentOnly };
}

function makeNotice(input: { instance: string; number: number; repository: string }, baseline: WatchBaseline, change: Change): Notice {
  return { ...change, number: input.number, repository: input.repository,
    watchInstance: input.instance, failedCheckCount: change.changeKind === "checks-failed" ? baseline.observation.failedNames.length : 0,
    failedCheckNames: change.changeKind === "checks-failed" ? baseline.observation.failedNames.slice(0, 16).map((name) => name.slice(0, 256)) : [],
    endReason: null };
}

/** Compute one explicit transition without mutating the prior baseline. */
export function advanceWatch(input: { instance: string; number: number; repository: string; until: "checks" | "merged" }, previous: WatchBaseline, next: WatchObservation | null, now: number) {
  const changes = next === null || next.state === "merged" ? [] : WAKE_TRIGGERS.flatMap((trigger) => trigger({ previous: previous.observation, next }));
  const baseline = updateBaseline(previous, next, now, changes);
  const endedReason = endReason(input.until, baseline, now, changes);
  const notices = changes.map((change) => makeNotice(input, baseline, change));
  if (endedReason !== null && endedReason !== "merged") {
    const terminal = notices.at(-1);
    if (terminal) terminal.endReason = endedReason;
    else notices.push({ number: input.number, repository: input.repository, watchInstance: input.instance,
      changeKind: "watch-ended", failedCheckCount: 0, failedCheckNames: [], endReason: endedReason });
  }
  return { baseline, notices: pendingWatchNoticesSchema.parse(notices), endedReason };
}
