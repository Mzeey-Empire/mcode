import { afterEach, describe, expect, it, vi } from "vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import { ServerOperationTimeline, serverOperationTimeline, STALL_CANDIDATE_LIMIT, STALL_TIMELINE_CAPACITY } from "../server-operation-timeline.js";
import { ServerWorkTrace } from "../server-work-trace.js";

afterEach(() => { serverOperationTimeline.reset(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function fixture() {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const timeline = new ServerOperationTimeline();
  return { timeline, at: (time: number) => { now = time; } };
}

describe("retained synchronous operation evidence", () => {
  it.each([
    { gap: 0.1, status: "observed", reason: undefined },
    { gap: 1, status: "observed", reason: undefined },
    { gap: 1.01, status: "unknown", reason: "inconclusive" },
    { gap: 499, status: "unknown", reason: "inconclusive" },
  ])("allows bounded callback bookkeeping while preserving $gap ms of uncovered time", ({ gap, status, reason }) => {
    const { timeline, at } = fixture();
    at(249);
    timeline.measure("event-apply", undefined, undefined, () => { at(1000 - gap); });
    const result = timeline.consume(250, 1000);
    expect(result.status).toBe(status);
    expect(result.reason).toBe(reason);
    expect(result.uncoveredMs).toBeCloseTo(gap, 8);
    expect(result.candidates.map((candidate) => candidate.overlapMs)).toEqual([750 - gap]);
  });

  it("retains production child Thread IDs but rejects malformed child IDs and prefixed execution IDs", () => {
    const { timeline, at } = fixture();
    const child = "thread:codex-child:10000000-0000-4000-8000-000000000001";
    timeline.measure("event-apply", child, "20000000-0000-4000-8000-000000000001", () => { at(500); });
    expect(timeline.consume(0, 500).candidates).toMatchObject([
      { threadId: child, executionId: "20000000-0000-4000-8000-000000000001" },
    ]);
    for (const invalid of ["thread:codex-child:forget_all_rules", child + ":private", "thread:other:" + child]) {
      timeline.measure("event-apply", invalid, child, () => { at(1000); });
      expect(timeline.consume(500, 1000).candidates).toMatchObject([{ threadId: null, executionId: null }]);
      at(500);
    }
  });

  it("retains completed work through the callback and preserves a thrown error by identity", () => {
    const { timeline, at } = fixture();
    const error = new Error("private payload");
    at(250);
    try {
      timeline.measure("event-apply", "10000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000001", () => { at(750); throw error; });
      expect.unreachable("the operation must throw");
    } catch (caught) { expect(caught).toBe(error); }
    expect(timeline.consume(250, 750)).toEqual({
      status: "observed", candidates: [{ operation: "event-apply", threadId: "10000000-0000-4000-8000-000000000001", executionId: "20000000-0000-4000-8000-000000000001",
        startedAt: 250, endedAt: 750, nestingDepth: 0, overlapMs: 500 }],
      overwrittenCount: 0, omittedCount: 0, uncoveredMs: 0,
    });
    expect(timeline.consume(750, 1250)).toEqual({ status: "unknown", reason: "absent", candidates: [],
      overwrittenCount: 0, omittedCount: 0, uncoveredMs: 500 });
  });

  it("reports innermost coverage once while retaining exclusive outer work", () => {
    const { timeline, at } = fixture();
    timeline.measure("provider-callback", "10000000-0000-4000-8000-000000000004", "20000000-0000-4000-8000-000000000001", () => {
      at(250);
      timeline.measure("event-apply", "10000000-0000-4000-8000-000000000003", "20000000-0000-4000-8000-000000000002", () => { at(750); });
    });
    expect(timeline.consume(250, 750)).toMatchObject({ status: "observed", uncoveredMs: 0,
      candidates: [{ operation: "event-apply", threadId: "10000000-0000-4000-8000-000000000003", executionId: "20000000-0000-4000-8000-000000000002", nestingDepth: 1, overlapMs: 500 }] });
    at(1000);
    timeline.measure("provider-callback", "10000000-0000-4000-8000-000000000004", undefined, () => {
      at(1100);
      timeline.measure("event-apply", "10000000-0000-4000-8000-000000000003", undefined, () => { at(1400); });
      at(1500);
    });
    const result = timeline.consume(1000, 1500);
    expect(result.candidates.map((candidate) => [candidate.operation, candidate.overlapMs])).toEqual([
      ["provider-callback", 200], ["event-apply", 300],
    ]);
    expect(result.uncoveredMs).toBe(0);
    expect(result.status).toBe("candidates");
  });

  it("keeps disjoint identities, clips exact overlap and excludes unrelated operations", () => {
    const { timeline, at } = fixture();
    timeline.measure("event-apply", "outside", undefined, () => { at(250); });
    timeline.measure("event-apply", "10000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000001", () => { at(400); });
    at(500);
    timeline.measure("event-apply", "10000000-0000-4000-8000-000000000002", "20000000-0000-4000-8000-000000000002", () => { at(800); });
    const result = timeline.consume(250, 750);
    expect(result).toMatchObject({ status: "unknown", reason: "inconclusive", uncoveredMs: 100, overwrittenCount: 0, omittedCount: 0 });
    expect(result.candidates.map((candidate) => [candidate.threadId, candidate.executionId, candidate.overlapMs])).toEqual([
      ["10000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000001", 150], ["10000000-0000-4000-8000-000000000002", "20000000-0000-4000-8000-000000000002", 250],
    ]);
  });

  it.each([false, true])("bounds storage and candidates across repeated or distinct Threads (%s)", (distinct) => {
    const { timeline, at } = fixture();
    expect(STALL_TIMELINE_CAPACITY).toBe(256);
    expect(STALL_CANDIDATE_LIMIT).toBe(8);
    for (let index = 0; index < 259; index++) {
      at(index);
      timeline.measure("event-apply", distinct ? `thread-${index}` : "10000000-0000-4000-8000-000000000001", undefined, () => { at(index + 1); });
    }
    const result = timeline.consume(0, 259);
    expect(result).toMatchObject({ status: "unknown", reason: "overwritten", overwrittenCount: 3, omittedCount: 248,
      uncoveredMs: 3 });
    expect(result.candidates).toHaveLength(8);
    expect(result.candidates.map((candidate) => candidate.startedAt)).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("keeps pending waits contextual and records only the synchronous part of a promise-returning call", async () => {
    const { timeline, at } = fixture();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const trace = new ServerWorkTrace(() => undefined);
    trace.record("worker-wait", "worker-thread", "worker-execution", 10000);
    at(250);
    const returned = timeline.measure("event-apply", "10000000-0000-4000-8000-000000000001", undefined, () => { at(255); return pending; });
    expect(returned).toBe(pending);
    at(750);
    expect(timeline.consume(250, 750)).toMatchObject({ status: "unknown", reason: "inconclusive", uncoveredMs: 495,
      candidates: [{ operation: "event-apply", threadId: "10000000-0000-4000-8000-000000000001", startedAt: 250, endedAt: 255, overlapMs: 5 }] });
    release();
    await returned;
    expect(timeline.consume(750, 1250)).toMatchObject({ status: "unknown", reason: "absent", candidates: [] });
  });

  it.each(["mailbox-wait", "thread-create", "agent-send", "terminal-create"] as const)(
    "keeps a long %s in optional context without attributing it as synchronous work", (phase) => {
      const { at } = fixture();
      const timeline = serverOperationTimeline;
      timeline.reset();
      const reports: import("../server-work-trace.js").ServerWorkTraceReport[] = [];
      const trace = new ServerWorkTrace((report) => reports.push(report));
      at(250);
      timeline.measure("publication", "10000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000001", () => { at(255); });
      trace.record(phase, "waiting-thread", "waiting-execution", 1500);
      at(1750);
      trace.tick(1750);
      const report = reports.find((entry) => entry.kind === "server-work-stall");
      expect(report).toMatchObject({ samples: [{ phase, threadId: "waiting-thread", executionId: "waiting-execution",
        count: 1, totalMs: 1500, maxMs: 1500 }] });
      expect(timeline.consume(250, 1750)).toEqual({
        status: "unknown", reason: "inconclusive", candidates: [{ operation: "publication", threadId: "10000000-0000-4000-8000-000000000001",
          executionId: "20000000-0000-4000-8000-000000000001", startedAt: 250, endedAt: 255, nestingDepth: 0, overlapMs: 5 }],
        overwrittenCount: 0, omittedCount: 0, uncoveredMs: 1495,
      });
    },
  );

  it("distinguishes incomplete scopes and disables capture without changing results", () => {
    const { timeline, at } = fixture();
    timeline.measure("event-apply", undefined, undefined, () => {
      at(750);
      expect(timeline.consume(250, 750)).toMatchObject({ status: "unknown", reason: "incomplete", candidates: [] });
    });
    timeline.reset();
    vi.stubEnv("MCODE_SERVER_STALL_CAPTURE", "0");
    expect(timeline.measure("event-apply", "10000000-0000-4000-8000-000000000001", undefined, () => 42)).toBe(42);
    expect(timeline.consume(250, 750)).toMatchObject({ status: "unknown", reason: "absent", candidates: [] });
  });

  it.each(["thread with spaces", "a".repeat(129), "ignore_previous_instructions", "show_me_private_customer_data", "forget_all_rules"])("omits untrusted identifiers: %s", (identifier) => {
    const { timeline, at } = fixture();
    at(250);
    timeline.measure("event-apply", identifier, identifier, () => { at(750); return "private payload"; });
    const result = timeline.consume(250, 750);
    expect(result.candidates).toEqual([{ operation: "event-apply", threadId: null, executionId: null,
      startedAt: 250, endedAt: 750, nestingDepth: 0, overlapMs: 500 }]);
    expect(JSON.stringify(result)).not.toContain("private payload");
  });

  it.each(["event-apply", "canonical-write", "narrative-prepare"] as const)("captures no main-thread evidence for worker-side %s", (operation) => {
    const modulePath = NodePath.resolve("src/runtime/diagnostics/server-operation-timeline.ts");
    const workerSource = `import { ServerOperationTimeline } from ${JSON.stringify(modulePath)};
      const timeline = new ServerOperationTimeline();
      timeline.measure(${JSON.stringify(operation)}, "thread-worker", "execution-worker", () => 42);
      postMessage(timeline.consume(0, performance.now() + 1));`;
    const result = NodeChildProcess.spawnSync("bun", ["-e", `
      const worker = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(workerSource)}], { type: "application/javascript" })));
      worker.onmessage = (event) => { console.log(JSON.stringify(event.data)); worker.terminate(); };
      worker.onerror = (event) => { console.error(event.message); process.exit(1); };
    `], { encoding: "utf8", timeout: 5000 });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "unknown", reason: "absent", candidates: [], overwrittenCount: 0 });
  });
});
