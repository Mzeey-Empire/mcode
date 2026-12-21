import * as NodeFS from "node:fs";
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Effect, Layer } from "effect";
import { runWithLayer } from "../../effect/testing.js";
import { logger } from "../../logging/index.js";
import { DiagRecorder, parseDiagLine, threadRecordingFileId, type DiagRecord } from "../index.js";
import { Sink } from "../internal/sink.js";

/** Names of the sink's synchronous filesystem calls made while `active`, so a test can prove there were none. */
const syncCalls = vi.hoisted(() => ({ active: false, names: [] as string[] }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const watch = <Args extends unknown[], Result>(name: string, call: (...args: Args) => Result) =>
    (...args: Args): Result => {
      if (syncCalls.active) syncCalls.names.push(name);
      return call(...args);
    };
  return {
    ...actual,
    appendFileSync: watch("appendFileSync", actual.appendFileSync),
    mkdirSync: watch("mkdirSync", actual.mkdirSync),
    statSync: watch("statSync", actual.statSync),
    renameSync: watch("renameSync", actual.renameSync),
  };
});

const SEGMENT_BYTES = 4 * 1024 * 1024;
const MAX_OPEN_SPANS = 10_000;
const FLUSH_INTERVAL_MS = 250;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

describe("diagnostics recorder", () => {
  let dir: string;
  let recorder: DiagRecorder;

  beforeEach(() => {
    dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-diag-"));
    recorder = new DiagRecorder();
  });

  afterEach(async () => {
    vi.useRealTimers();
    recorder.configure({ enabled: false });
    recorder.flushSync();
    // Turning recording off drains the sink in the background. A drain still resuming when the
    // next test fakes its timers would schedule onto that fake clock.
    await recorder.drainPendingSinks();
    syncCalls.active = false;
    vi.restoreAllMocks();
    NodeFS.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  function threadFile(threadId: string, segment = ".jsonl"): string {
    return NodePath.join(dir, "t", threadRecordingFileId(threadId, recorder.runId) + segment);
  }

  function parseFile(file: string): DiagRecord[] {
    const lines = NodeFS.readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line !== "");
    return lines.map((line) => {
      const record = parseDiagLine(line);
      if (!record) throw new Error("Unparseable recording line: " + line.slice(0, 80));
      return record;
    });
  }

  function processRecords(): DiagRecord[] {
    const folder = NodePath.join(dir, "p");
    if (!NodeFS.existsSync(folder)) return [];
    return NodeFS.readdirSync(folder).flatMap((name) => parseFile(NodePath.join(folder, name)));
  }

  /** Events of the one run that recorded the thread, each once, as the reader keeps them. */
  function threadEvents(threadId: string): DiagRecord[] {
    const folder = NodePath.join(dir, "t");
    const names = NodeFS.existsSync(folder)
      ? NodeFS.readdirSync(folder).filter((name) => name.startsWith(threadId + "."))
      : [];
    const oldestFirst = names.sort((a, b) => Number(b.endsWith(".1.jsonl")) - Number(a.endsWith(".1.jsonl")));
    // A flush that rewrites an unconfirmed append can leave a record twice; its run's number is unique.
    const seen = new Set<number>();
    return oldestFirst.flatMap((name) => parseFile(NodePath.join(folder, name))).filter((record) => {
      if (record.k !== "ev" || seen.has(record.n)) return false;
      seen.add(record.n);
      return true;
    });
  }

  function runStates(records: readonly DiagRecord[]): string[] {
    return records.flatMap((record) => (record.k === "run" ? [record.state] : []));
  }

  /** The sink's synchronous filesystem calls since this was called; the serving thread must make none. */
  function watchSyncSinkCalls(): () => string[] {
    syncCalls.names = [];
    syncCalls.active = true;
    return () => syncCalls.names;
  }

  function setModifiedTime(file: string, modifiedAtMs: number): void {
    const seconds = modifiedAtMs / 1000;
    NodeFS.utimesSync(file, seconds, seconds);
  }

  it("off skips payload evaluation and all filesystem output", () => {
    recorder.configure({ dir, enabled: false });
    const payload = vi.fn(() => ({ operation: "start" }));

    recorder.emit("cursor.session", { th: "a" }, payload);
    recorder.flushSync();

    expect(payload).not.toHaveBeenCalled();
    expect(NodeFS.readdirSync(dir)).toEqual([]);
  });

  it("writes records from several threads to separate files readable after flushSync", () => {
    recorder.configure({ dir, enabled: true });

    for (const threadId of ["a", "b", "c"]) {
      recorder.emit("cursor.session", { th: threadId }, () => ({ operation: "from-" + threadId }));
    }
    recorder.flushSync();

    for (const threadId of ["a", "b", "c"]) {
      const events = parseFile(threadFile(threadId)).filter((record) => record.k === "ev");
      expect(events.map((record) => record.th)).toEqual([threadId]);
      expect(events.map((record) => record.d)).toEqual([{ operation: "from-" + threadId }]);
    }
  });

  it("gives each process its own file for a thread they both record", () => {
    const other = new DiagRecorder();
    try {
      recorder.configure({ dir, enabled: true });
      other.configure({ dir, enabled: true });
      recorder.emit("cursor.session", { th: "a" }, () => ({ operation: "mine" }));
      other.emit("cursor.session", { th: "a" }, () => ({ operation: "theirs" }));
      recorder.flushSync();
      other.flushSync();

      const otherFile = NodePath.join(dir, "t", threadRecordingFileId("a", other.runId) + ".jsonl");
      const operations = (file: string) => parseFile(file).flatMap((record) => (record.k === "ev" ? [record.d] : []));
      expect(operations(threadFile("a"))).toEqual([{ operation: "mine" }]);
      expect(operations(otherFile)).toEqual([{ operation: "theirs" }]);
    } finally {
      other.configure({ enabled: false });
    }
  });

  it("preserves every pre-fatal record when flushSync is followed immediately by exit", () => {
    const moduleUrl = new URL("../recorder.ts", import.meta.url).href;
    const child = NodeChildProcess.spawnSync("bun", ["--eval", `
      import { DiagRecorder } from ${JSON.stringify(moduleUrl)};
      const recorder = new DiagRecorder();
      recorder.configure({ dir: process.argv[1], enabled: true });
      for (let i = 0; i < 1000; i++) {
        recorder.emit("cursor.session", { th: "crash" }, () => ({ operation: "burst-" + i }));
      }
      recorder.emit("cursor.session", { th: "crash" }, () => ({ operation: "fatal" }));
      recorder.flushSync();
      process.exit(17);
    `, dir], { encoding: "utf8" });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(17);
    expect(threadEvents("crash").map((record) => record.d)).toEqual([
      ...Array.from({ length: 1000 }, (_, i) => ({ operation: "burst-" + i })),
      { operation: "fatal" },
    ]);
  });

  it("rotates a noisy thread to a previous segment without touching another thread", async () => {
    recorder.configure({ dir, enabled: true });
    recorder.emit("cursor.session", { th: "quiet" }, () => ({ operation: "start" }));
    recorder.flushSync();
    const quietBefore = NodeFS.readFileSync(threadFile("quiet"), "utf8");

    for (let batch = 0; batch < 10; batch += 1) {
      for (let i = 0; i < 1000; i += 1) {
        recorder.emit("cursor.session", { th: "noisy" }, () => ({ operation: "x".repeat(512) }));
      }
      recorder.flushSync();
    }

    await vi.waitFor(() => expect(threadEvents("noisy")).toHaveLength(10_000), { interval: 5 });
    const previous = threadFile("noisy", ".1.jsonl");
    expect(NodeFS.statSync(previous).size).toBeLessThanOrEqual(SEGMENT_BYTES);
    expect(NodeFS.statSync(threadFile("noisy")).size).toBeLessThanOrEqual(SEGMENT_BYTES);
    expect(NodeFS.readFileSync(threadFile("quiet"), "utf8")).toBe(quietBefore);
  });

  describe("background flushing", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    });

    async function fakeMsUntilFirstEvent(threadId: string): Promise<number> {
      const startedAt = Date.now();
      await vi.waitFor(
        () => {
          expect(parseFile(threadFile(threadId)).some((record) => record.k === "ev")).toBe(true);
        },
        { interval: 5, timeout: 2000 },
      );
      return Date.now() - startedAt;
    }

    it("holds a small record until the flush interval has passed", async () => {
      recorder.configure({ dir, enabled: true });

      recorder.emit("cursor.session", { th: "a" }, () => ({ operation: "start" }));
      const waitedMs = await fakeMsUntilFirstEvent("a");

      expect(waitedMs).toBeGreaterThanOrEqual(FLUSH_INTERVAL_MS);
    });

    it("flushes early once 64 KB are pending", async () => {
      recorder.configure({ dir, enabled: true });

      for (let i = 0; i < 200; i += 1) {
        recorder.emit("cursor.session", { th: "a" }, () => ({ operation: "x".repeat(500) }));
      }
      const waitedMs = await fakeMsUntilFirstEvent("a");

      expect(waitedMs).toBeLessThan(FLUSH_INTERVAL_MS);
    });
  });

  it("copies ids and elapsed time to an end, and keeps an end that has no begin", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    recorder.configure({ dir, enabled: true });

    recorder.begin("approval", "request", { th: "a", turn: "turn" }, () => ({ provider: "codex" }));
    vi.setSystemTime(1250);
    recorder.end("approval", "request", "ok", () => ({ status: "accepted" }));
    recorder.end("approval", "unknown", "rejected");
    recorder.flushSync();

    const matched = parseFile(threadFile("a")).find((record) => record.k === "end");
    expect(matched).toMatchObject({ th: "a", turn: "turn", sp: "request", ms: 250 });
    const unmatched = processRecords().find((record) => record.k === "end");
    expect(unmatched).toMatchObject({ sp: "unknown", ok: "rejected" });
    expect(unmatched).not.toHaveProperty("ms");
  });

  it("evicts the oldest open span once 10000 are open", () => {
    recorder.configure({ dir, enabled: true });
    for (let i = 0; i <= MAX_OPEN_SPANS; i += 1) {
      recorder.begin("approval", "span-" + i, { th: "a" });
    }

    recorder.end("approval", "span-0", "ok");
    recorder.end("approval", "span-1", "ok");
    recorder.end("approval", "span-" + MAX_OPEN_SPANS, "ok");
    recorder.flushSync();

    const threadEnds = parseFile(threadFile("a")).filter((record) => record.k === "end");
    expect(threadEnds.map((record) => (record.k === "end" ? record.sp : ""))).toEqual([
      "span-1",
      "span-" + MAX_OPEN_SPANS,
    ]);
    const orphanEnds = processRecords().filter((record) => record.k === "end");
    expect(orphanEnds.map((record) => (record.k === "end" ? record.sp : ""))).toEqual(["span-0"]);
  });

  it("drops records past the pending cap and reports the count", async () => {
    recorder.configure({ dir, enabled: true });
    const emitted = 10_000;

    for (let i = 0; i < emitted; i += 1) {
      recorder.emit("cursor.session", { th: "a" }, () => ({ operation: "x".repeat(512) }));
    }
    recorder.flushSync();

    await vi.waitFor(
      () => {
        const written = threadEvents("a").length;
        const markers = processRecords().filter((record) => record.k === "run" && record.state === "dropped");
        expect(written).toBeLessThan(emitted);
        expect(markers).toHaveLength(1);
        expect(markers[0]).toMatchObject({ dropped: emitted - written });
      },
      { interval: 5 },
    );
  });

  it("reports a saturated sink's loss through its own writes, with no synchronous filesystem call", async () => {
    recorder.configure({ dir, enabled: true });
    const syncCalls = watchSyncSinkCalls();
    const emitted = 10_000;

    for (let i = 0; i < emitted; i += 1) {
      recorder.emit("cursor.session", { th: "a" }, () => ({ operation: "x".repeat(512) }));
    }

    // The drop marker follows the event append, so wait for it before reading the large thread file.
    await vi.waitFor(() => {
      const markers = processRecords().filter((record) => record.k === "run" && record.state === "dropped");
      expect(markers).toHaveLength(1);
    }, { interval: 5, timeout: 5000 });
    const written = threadEvents("a").length;
    const markers = processRecords().filter((record) => record.k === "run" && record.state === "dropped");
    expect(written).toBeLessThan(emitted);
    expect(markers).toMatchObject([{ dropped: emitted - written }]);
    expect(syncCalls()).toEqual([]);
  }, 15_000);

  it("marks off and on transitions", () => {
    recorder.configure({ dir, enabled: true });
    recorder.configure({ enabled: false });
    recorder.configure({ enabled: true });
    recorder.flushSync();

    expect(runStates(processRecords())).toEqual(["on", "off", "on"]);
  });

  it("cancels a pending flush timer when recording is disabled", async () => {
    vi.useFakeTimers();
    recorder.configure({ dir, enabled: true });
    recorder.emit("cursor.session", { th: "a" }, () => ({ operation: "pending" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);

    recorder.configure({ enabled: false });
    await vi.advanceTimersByTimeAsync(0);

    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
    await vi.waitFor(() => {
      expect(threadEvents("a").map((record) => record.d)).toEqual([{ operation: "pending" }]);
      expect(runStates(processRecords())).toEqual(["on", "off"]);
    }, { interval: 5 });
  });

  it("turning recording off writes its off marker in the background, without a synchronous call", async () => {
    recorder.configure({ dir, enabled: true });
    recorder.emit("cursor.session", { th: "a" }, () => ({ operation: "start" }));
    const syncCalls = watchSyncSinkCalls();

    recorder.configure({ enabled: false });

    await vi.waitFor(() => expect(runStates(processRecords())).toEqual(["on", "off"]), { interval: 5 });
    expect(syncCalls()).toEqual([]);
  });

  describe("after a write failure", () => {
    function blockThreadFolder(): void {
      NodeFS.writeFileSync(NodePath.join(dir, "t"), "");
    }

    function unblockThreadFolder(): void {
      NodeFS.rmSync(NodePath.join(dir, "t"), { force: true });
    }

    function blockProcessFolder(): void {
      const folder = NodePath.join(dir, "p");
      NodeFS.rmSync(folder, { recursive: true, force: true });
      NodeFS.writeFileSync(folder, "");
    }

    function unblockProcessFolder(): void {
      NodeFS.rmSync(NodePath.join(dir, "p"), { force: true });
    }

    /** Retention sweeps log their own warnings against the blocked folder; only the failure warning counts. */
    function failureWarnings(warn: { mock: { calls: unknown[][] } }): unknown[][] {
      return warn.mock.calls.filter(([message]) => message === "Diagnostics recording disabled after a failure");
    }

    /** Like processRecords, but skips the torn fragment a test planted. */
    function readableProcessRecords(): DiagRecord[] {
      const folder = NodePath.join(dir, "p");
      return NodeFS.readdirSync(folder).flatMap((name) =>
        NodeFS.readFileSync(NodePath.join(folder, name), "utf8")
          .split("\n")
          .flatMap((line) => parseDiagLine(line) ?? []),
      );
    }

    function droppedMarkers(): DiagRecord[] {
      return processRecords().filter((record) => record.k === "run" && record.state === "dropped");
    }

    it("stops recording and logs the failure once, however many records follow", () => {
      const warn = vi.spyOn(logger, "warn").mockReturnValue(logger);
      recorder.configure({ dir, enabled: true });
      blockThreadFolder();

      recorder.emit("cursor.session", { th: "a" }, () => ({ operation: "lost" }));
      recorder.flushSync();
      const payload = vi.fn(() => ({ operation: "ignored" }));
      for (let i = 0; i < 5; i += 1) {
        recorder.emit("cursor.session", { th: "a" }, payload);
        recorder.flushSync();
      }

      expect(payload).not.toHaveBeenCalled();
      expect(failureWarnings(warn)).toHaveLength(1);
      // The thread's on marker and the event never reached disk.
      expect(failureWarnings(warn)).toMatchObject([[expect.any(String), { lostRecords: 2 }]]);
    });

    it("writes no marker when a background flush fails, and leaves the serving thread free of synchronous calls", async () => {
      const warn = vi.spyOn(logger, "warn").mockReturnValue(logger);
      recorder.configure({ dir, enabled: true });
      blockThreadFolder();
      const syncCalls = watchSyncSinkCalls();

      recorder.emit("cursor.session", { th: "a" }, () => ({ operation: "lost" }));
      await vi.waitFor(() => expect(failureWarnings(warn)).toHaveLength(1), { interval: 5 });

      expect(syncCalls()).toEqual([]);
      expect(droppedMarkers()).toEqual([]);
      expect(failureWarnings(warn)).toMatchObject([[expect.any(String), { lostRecords: 2 }]]);
    });

    it("counts every record a failed flush loses, including those the memory cap dropped", async () => {
      const warn = vi.spyOn(logger, "warn").mockReturnValue(logger);
      recorder.configure({ dir, enabled: true });
      blockThreadFolder();
      const emitted = 10_000;

      for (let i = 0; i < emitted; i += 1) {
        recorder.emit("cursor.session", { th: "a" }, () => ({ operation: "x".repeat(512) }));
      }
      await vi.waitFor(() => expect(failureWarnings(warn)).toHaveLength(1), { interval: 5 });

      // Every event and the thread's on marker; only the process's own on marker reached disk.
      expect(failureWarnings(warn)).toMatchObject([[expect.any(String), { lostRecords: emitted + 1 }]]);
    });

    it("shows the loss in the first records written once recording is turned back on", async () => {
      const warn = vi.spyOn(logger, "warn").mockReturnValue(logger);
      recorder.configure({ dir, enabled: true });
      blockThreadFolder();
      recorder.emit("cursor.session", { th: "a" }, () => ({ operation: "lost" }));
      await vi.waitFor(() => expect(failureWarnings(warn)).toHaveLength(1), { interval: 5, timeout: 5000 });

      unblockThreadFolder();
      recorder.configure({ enabled: true });
      recorder.emit("cursor.session", { th: "a" }, () => ({ operation: "after-retry" }));
      const syncCalls = watchSyncSinkCalls();

      await vi.waitFor(
        () => {
          expect(threadEvents("a").map((record) => record.d)).toEqual([{ operation: "after-retry" }]);
          expect(droppedMarkers()).toMatchObject([{ dropped: 2 }]);
        },
        { interval: 5, timeout: 5000 },
      );
      expect(syncCalls()).toEqual([]);
    }, 15_000);

    it("reports a failed off-marker drain when recording is turned back on", async () => {
      vi.spyOn(logger, "warn").mockReturnValue(logger);
      recorder.configure({ dir, enabled: true });
      recorder.flushSync();
      blockProcessFolder();
      const syncCalls = watchSyncSinkCalls();

      recorder.configure({ enabled: false });
      await recorder.drainPendingSinks();

      expect(syncCalls()).toEqual([]);
      unblockProcessFolder();
      recorder.configure({ enabled: true });
      recorder.flushSync();

      expect(runStates(processRecords())).toEqual(["on", "dropped"]);
      // Only the off marker was pending when its drain failed.
      expect(droppedMarkers()).toMatchObject([{ dropped: 1 }]);
      recorder.configure({ enabled: false });
      await recorder.drainPendingSinks();
    });

    it("counts the carried loss again when the first write after recovery fails too", async () => {
      const warn = vi.spyOn(logger, "warn").mockReturnValue(logger);
      recorder.configure({ dir, enabled: true });
      blockThreadFolder();
      recorder.emit("cursor.session", { th: "a" }, () => ({ operation: "lost" }));
      await vi.waitFor(() => expect(failureWarnings(warn)).toHaveLength(1), { interval: 5 });

      recorder.configure({ enabled: true });
      recorder.emit("cursor.session", { th: "a" }, () => ({ operation: "lost-too" }));
      await vi.waitFor(() => expect(failureWarnings(warn)).toHaveLength(2), { interval: 5 });

      // The first failure's 2 records, plus the thread marker and event lost on the second attempt.
      expect(failureWarnings(warn)[1]).toMatchObject([expect.any(String), { lostRecords: 4 }]);
    });

    it("keeps a reported loss outstanding when the flush carrying its marker fails", async () => {
      const warn = vi.spyOn(logger, "warn").mockReturnValue(logger);
      recorder.configure({ dir, enabled: true });
      blockThreadFolder();
      recorder.emit("cursor.session", { th: "a" }, () => ({ operation: "lost" }));
      await vi.waitFor(() => expect(failureWarnings(warn)).toHaveLength(1), { interval: 5 });
      unblockThreadFolder();

      // The first flush after recovery succeeds and queues the dropped marker for the next one.
      recorder.configure({ enabled: true });
      recorder.emit("cursor.session", { th: "a" }, () => ({ operation: "after-retry" }));
      await vi.waitFor(() => expect(threadEvents("a")).toHaveLength(1), { interval: 5 });
      blockProcessFolder();
      await vi.waitFor(() => expect(failureWarnings(warn)).toHaveLength(2), { interval: 5 });

      // The 2 records the first failure lost were being reported, plus the 2 marker lines now lost.
      expect(failureWarnings(warn)[1]).toMatchObject([expect.any(String), { lostRecords: 4 }]);

      unblockProcessFolder();
      recorder.configure({ enabled: true });
      await vi.waitFor(() => expect(droppedMarkers()).toMatchObject([{ dropped: 4 }]), { interval: 5 });
    });

    it("starts on a fresh line after a failure, so a torn tail cannot swallow the next record", async () => {
      const warn = vi.spyOn(logger, "warn").mockReturnValue(logger);
      recorder.configure({ dir, enabled: true });
      blockThreadFolder();
      recorder.emit("cursor.session", { th: "a" }, () => ({ operation: "lost" }));
      await vi.waitFor(() => expect(failureWarnings(warn)).toHaveLength(1), { interval: 5 });
      await vi.waitFor(() => expect(processRecords().length).toBeGreaterThan(0), { interval: 5 });
      const [processFile] = NodeFS.readdirSync(NodePath.join(dir, "p"));
      // A write cut short by a full disk leaves a fragment with no newline.
      NodeFS.appendFileSync(NodePath.join(dir, "p", processFile!), '{"t":1,"n":1,"ch":"diag"');

      unblockThreadFolder();
      recorder.configure({ enabled: true });
      recorder.emit("cursor.session", { th: "a" }, () => ({ operation: "after-retry" }));
      await vi.waitFor(() => expect(threadEvents("a")).toHaveLength(1), { interval: 5 });
      await vi.waitFor(() => expect(runStates(readableProcessRecords())).toEqual(["on", "on", "dropped"]), { interval: 5 });
    });

    it("reports the same loss again when the owner could not queue its marker", async () => {
      const reported: number[] = [];
      const record = (n: number): DiagRecord => ({
        t: n, n, ch: "diag", k: "run", run: "run", pid: 1, state: "on",
      });

      await runWithLayer(Effect.scoped(Effect.gen(function* () {
        const sink = yield* Sink.make({
          dir,
          runId: "run",
          carriedLoss: 5,
          onFailure: (error) => {
            throw error;
          },
          onDropped: (count) => {
            reported.push(count);
          },
        });
        sink.write(record(1));
        yield* Effect.promise(() => vi.waitFor(() => expect(reported).toEqual([5]), { interval: 5 }));
        sink.write(record(2));
        yield* Effect.promise(() => vi.waitFor(() => expect(reported).toEqual([5, 5]), { interval: 5 }));
      })), Layer.empty);
    });

    it("keeps recording in a new folder when the folder it left fails a delayed write", async () => {
      const warn = vi.spyOn(logger, "warn").mockReturnValue(logger);
      const left = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-diag-left-"));
      recorder.configure({ dir: left, enabled: true });
      recorder.emit("cursor.session", { th: "a" }, () => ({ operation: "before-move" }));
      recorder.flushSync();
      recorder.configure({ enabled: false });
      NodeFS.rmSync(left, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });

      recorder.configure({ dir, enabled: true });
      const warnings: { mock: { calls: unknown[][] } } = warn;
      const leftFolderFailures = () =>
        warnings.mock.calls.filter(([message]) => message === "Diagnostics recording failed in a folder it had already left");
      await vi.waitFor(() => expect([...leftFolderFailures(), ...failureWarnings(warn)]).toHaveLength(1), {
        interval: 5,
        timeout: 2000,
      });
      recorder.emit("cursor.session", { th: "b" }, () => ({ operation: "after-move" }));
      recorder.flushSync();

      const events = parseFile(threadFile("b")).filter((record) => record.k === "ev");
      expect(events.map((record) => record.d)).toEqual([{ operation: "after-move" }]);
      expect(failureWarnings(warn)).toEqual([]);
      expect(leftFolderFailures()).toMatchObject([[expect.any(String), { dir: left, lostRecords: 2 }]]);
    });

    it("writes again when recording is turned back on", () => {
      vi.spyOn(logger, "warn").mockReturnValue(logger);
      recorder.configure({ dir, enabled: true });
      blockThreadFolder();
      recorder.emit("cursor.session", { th: "a" }, () => ({ operation: "lost" }));
      recorder.flushSync();

      unblockThreadFolder();
      recorder.configure({ enabled: true });
      recorder.emit("cursor.session", { th: "a" }, () => ({ operation: "after-retry" }));
      recorder.flushSync();

      const events = parseFile(threadFile("a")).filter((record) => record.k === "ev");
      expect(events.map((record) => record.d)).toEqual([{ operation: "after-retry" }]);
    });
  });

  describe("retention", () => {
    function writeOldRecording(name: string, ageMs: number): string {
      const file = NodePath.join(dir, "t", name + ".jsonl");
      NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
      NodeFS.writeFileSync(file, "");
      setModifiedTime(file, Date.now() - ageMs);
      return file;
    }

    async function flushThread(threadId: string): Promise<void> {
      recorder.emit("cursor.session", { th: threadId }, () => ({ operation: "start" }));
      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL_MS);
      await vi.waitFor(() => {
        expect(parseFile(threadFile(threadId)).some((record) => record.k === "ev")).toBe(true);
      });
    }

    it("deletes week-old recordings when recording turns on, then only once an hour", async () => {
      vi.useFakeTimers();
      const firstExpired = writeOldRecording("expired-1", 8 * DAY_MS);
      recorder.configure({ dir, enabled: true });
      await vi.waitFor(() => {
        expect(NodeFS.existsSync(firstExpired)).toBe(false);
      });

      const secondExpired = writeOldRecording("expired-2", 8 * DAY_MS);
      await flushThread("a");
      expect(NodeFS.existsSync(secondExpired)).toBe(true);

      vi.setSystemTime(Date.now() + HOUR_MS + 1000);
      await flushThread("b");
      await vi.waitFor(() => {
        expect(NodeFS.existsSync(secondExpired)).toBe(false);
      });
    });
  });

  it("run preserves the original rejection and bounds and redacts the recorded error", async () => {
    recorder.configure({ dir, enabled: true });
    const failure = new Error("Bearer xyz " + "x".repeat(1000));

    await expect(recorder.run("agent.send", { th: "a" }, () => Promise.reject(failure))).rejects.toBe(failure);
    recorder.flushSync();

    const end = parseFile(threadFile("a")).find((record) => record.k === "end");
    const redacted = ("Bearer [redacted] " + "x".repeat(1000)).slice(0, 512);
    expect(end).toMatchObject({ ok: "error", d: { error: redacted } });
  });

  it("ignores torn lines", () => {
    expect(parseDiagLine('{"k":"ev"')).toBeUndefined();
  });
});
