import { isMainThread } from "node:worker_threads";
import type { EventPayload } from "@mcode/shared/diagnostics";
import { safeId, type ServerWorkPhase } from "./server-work-trace.js";

/** Completed scopes retained between lag observations, independent of Thread/event counts. */
export const STALL_TIMELINE_CAPACITY = 256;
/** Maximum operation candidates emitted by one observation, independent of workload size. */
export const STALL_CANDIDATE_LIMIT = 8;

type SynchronousPhase = Exclude<ServerWorkPhase, "worker-wait" | "mailbox-wait">;
type Attribution = Exclude<EventPayload<"app.stall">["attribution"], string>;
type Operation = Attribution["candidates"][number];

function attributionId(value: string | undefined): string | null {
  const identifier = safeId(value);
  if (!identifier || /(?:ignore|instructions?|prompts?|system|assistant|secrets?|password|tokens?)/i.test(identifier)) return null;
  return identifier;
}

/** Retains only synchronous main-thread intervals; recording waits never enters this timeline. */
export class ServerOperationTimeline {
  private readonly operations: Array<Operation | undefined> = new Array(STALL_TIMELINE_CAPACITY);
  private next = 0;
  private size = 0;
  private depth = 0;
  private overwrittenCount = 0;

  /** Measures only the invocation, preserving its return value or thrown error unchanged. */
  measure<T>(operation: SynchronousPhase, threadId: string | undefined, executionId: string | undefined, work: () => T): T {
    if (!isMainThread || process.env.MCODE_SERVER_STALL_CAPTURE === "0") return work();
    const startedAt = performance.now();
    const nestingDepth = this.depth++;
    try {
      return work();
    } finally {
      const endedAt = performance.now();
      this.depth--;
      if (this.size === STALL_TIMELINE_CAPACITY) this.overwrittenCount++;
      else this.size++;
      this.operations[this.next] = {
        operation, threadId: attributionId(threadId), executionId: attributionId(executionId),
        startedAt, endedAt, nestingDepth, overlapMs: 0,
      };
      this.next = (this.next + 1) % STALL_TIMELINE_CAPACITY;
    }
  }

  /** Discards consumed evidence at each observation or lifecycle boundary. */
  reset(): void {
    this.operations.fill(undefined);
    this.next = 0;
    this.size = 0;
    this.overwrittenCount = 0;
  }

  /** Attributes exclusive overlap with the late interval, never ranking disjoint candidates. */
  consume(startedAt: number, endedAt: number): Attribution {
    const operations = this.operations.filter((operation): operation is Operation =>
      operation !== undefined && operation.startedAt < endedAt && operation.endedAt > startedAt);
    const points = [...new Set([startedAt, endedAt, ...operations.flatMap((operation) =>
      [Math.max(startedAt, operation.startedAt), Math.min(endedAt, operation.endedAt)])])].sort((a, b) => a - b);
    const coverage = new Map<Operation, number>();
    for (let index = 1; index < points.length; index++) {
      const start = points[index - 1]!;
      const end = points[index]!;
      let innermost: Operation | undefined;
      for (const operation of operations) {
        if (operation.startedAt <= start && operation.endedAt >= end
          && (!innermost || operation.nestingDepth > innermost.nestingDepth)) innermost = operation;
      }
      if (innermost) coverage.set(innermost, (coverage.get(innermost) ?? 0) + end - start);
    }
    const candidates = [...coverage].map(([operation, overlapMs]) => ({ ...operation, overlapMs }))
      .sort((a, b) => a.startedAt - b.startedAt);
    const coveredMs = candidates.reduce((total, candidate) => total + candidate.overlapMs, 0);
    const omittedCount = Math.max(0, candidates.length - STALL_CANDIDATE_LIMIT);
    let reason: Attribution["reason"];
    if (this.overwrittenCount > 0) reason = "overwritten";
    else if (this.depth > 0) reason = "incomplete";
    else if (candidates.length === 0) reason = "absent";
    else if (candidates.length === 1 && coveredMs < endedAt - startedAt) reason = "inconclusive";
    let status: Attribution["status"] = "unknown";
    if (!reason) status = candidates.length === 1 ? "observed" : "candidates";
    const result: Attribution = {
      status,
      ...(reason ? { reason } : {}),
      candidates: candidates.slice(0, STALL_CANDIDATE_LIMIT),
      overwrittenCount: this.overwrittenCount, omittedCount,
      uncoveredMs: Math.max(0, endedAt - startedAt - coveredMs),
    };
    this.reset();
    return result;
  }
}

/** Server-owned capture shared by serving scopes and the authoritative lag watch. */
export const serverOperationTimeline = new ServerOperationTimeline();
