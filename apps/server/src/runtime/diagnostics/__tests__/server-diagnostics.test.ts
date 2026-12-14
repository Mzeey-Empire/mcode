import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { parseDiagLine } from "@mcode/shared/diagnostics";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { appendDailyLogSync, recordFatalError } from "../server-diagnostics.js";
import { readRecordings } from "../reader/recordings.js";

let dir: string;
let originalDataDir: string | undefined;

beforeEach(() => {
  dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-diag-"));
  originalDataDir = process.env.MCODE_DATA_DIR;
  process.env.MCODE_DATA_DIR = dir;
});

afterEach(() => {
  if (originalDataDir === undefined) delete process.env.MCODE_DATA_DIR;
  else process.env.MCODE_DATA_DIR = originalDataDir;
  NodeFS.rmSync(dir, { recursive: true, force: true });
});

function readJsonl(path: string): Array<Record<string, unknown>> {
  return NodeFS.readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function dailyLogFiles(): string[] {
  const logsDir = NodePath.join(dir, "logs");
  if (!NodeFS.existsSync(logsDir)) return [];
  return NodeFS.readdirSync(logsDir).filter((file) => file.startsWith("mcode.log."));
}

it("lets the process exit naturally while the installed diagnostics watch is active", () => {
  const result = NodeChildProcess.spawnSync("bun", ["-e", `
    import { installServerDiagnostics } from ${JSON.stringify(NodePath.resolve("src/runtime/diagnostics/server-diagnostics.ts"))};
    installServerDiagnostics();
  `], { encoding: "utf8", timeout: 5000 });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
});

describe("recordFatalError", () => {
  it("records bounded inner failures on an explicit failed exit", () => {
    const result = NodeChildProcess.spawnSync("bun", ["-e", `
      import { diag } from "@mcode/shared/diagnostics";
      import { installServerDiagnostics, recordServerExitError } from ${JSON.stringify(NodePath.resolve("src/runtime/diagnostics/server-diagnostics.ts"))};
      diag.configure({ dir: ${JSON.stringify(dir)}, enabled: true });
      installServerDiagnostics();
      recordServerExitError(new AggregateError([new TypeError("first\\nprivate detail"), new Error("second\\r\\nmore detail")], "Provider shutdown failed"));
      process.exit(1);
    `], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(1);
    const rows = NodeFS.readdirSync(NodePath.join(dir, "p")).flatMap((file) =>
      NodeFS.readFileSync(NodePath.join(dir, "p", file), "utf8").split("\n").map(parseDiagLine));
    expect(rows.filter((row) => row?.ch === "app.exit").map((row) => row?.d)).toEqual([
      expect.objectContaining({ code: 1, errors: [{ name: "TypeError", message: "first" }, { name: "Error", message: "second" }] }),
    ]);
  });
  it("writes the fatal record to today's log and server-fatal.log", () => {
    recordFatalError("uncaughtException", new Error("boom"));

    expect(dailyLogFiles()).toHaveLength(1);
    const daily = readJsonl(NodePath.join(dir, "logs", dailyLogFiles()[0]));
    const fatal = readJsonl(NodePath.join(dir, "server-fatal.log"));

    for (const records of [daily, fatal]) {
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        level: "fatal",
        kind: "uncaughtException",
        error: "boom",
        pid: process.pid,
      });
      expect(String(records[0].stack)).toContain("boom");
      expect(typeof records[0].timestamp).toBe("string");
    }
  });

  it("serializes non-Error rejection reasons", () => {
    recordFatalError("unhandledRejection", "plain string reason");

    const [record] = readJsonl(NodePath.join(dir, "server-fatal.log"));
    expect(record).toMatchObject({
      level: "fatal",
      kind: "unhandledRejection",
      error: "plain string reason",
    });
  });

  it("survives a failure writing one of the targets", () => {
    // A directory where server-fatal.log should be forces appendFileSync to fail.
    NodeFS.mkdirSync(NodePath.join(dir, "server-fatal.log"));

    expect(() => recordFatalError("uncaughtException", new Error("partial"))).not.toThrow();
    expect(dailyLogFiles()).toHaveLength(1);
  });
});

describe("installed event-loop lag watch", () => {
  let diagnostics: typeof import("../server-diagnostics.js");
  let monotonic: number;
  let clock: ReturnType<typeof vi.spyOn>;
  let originalListeners: Map<string, ReturnType<typeof process.listeners>>;

  beforeEach(async () => {
    originalListeners = new Map(["exit", "uncaughtException", "unhandledRejection"].map((event) => [event, process.listeners(event)]));
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    monotonic = 0;
    clock = vi.spyOn(performance, "now");
    clock.mockReturnValue(0);
    vi.resetModules();
    diagnostics = await import("../server-diagnostics.js");
    // The installed watch and the assertions use the same real process recorder.
    const { diag: recorder } = await import("@mcode/shared/diagnostics");
    recorder.configure({ dir: NodePath.join(dir, "diagnostics"), enabled: true });
    diagnostics.installServerDiagnostics();
  });

  afterEach(async () => {
    diagnostics.disposeServerDiagnostics();
    const { diag: recorder } = await import("@mcode/shared/diagnostics");
    recorder.configure({ enabled: false });
    for (const [event, listeners] of originalListeners) {
      for (const listener of process.listeners(event)) {
        if (!listeners.includes(listener)) process.removeListener(event, listener);
      }
    }
    clock.mockRestore();
    vi.useRealTimers();
  });

  function tick(intervalMs: number): void {
    monotonic += intervalMs;
    clock.mockReturnValue(monotonic);
    vi.advanceTimersByTime(250);
  }

  async function stalls() {
    const { diag: recorder } = await import("@mcode/shared/diagnostics");
    recorder.flushSync();
    return readRecordings(dir, { kind: "threads", threadIds: [] })
      .filter((row) => row.ch === "app.stall").map((row) => row.d);
  }

  it("emits once at 500ms lateness and counts only lateness strictly above 2000ms", async () => {
    tick(749);
    expect(await stalls()).toEqual([]);
    tick(750);
    tick(2250);
    tick(2251);
    expect(await stalls()).toEqual([
      { lastOnTimeAt: 1250, lateCallbackAt: 1500, intervalMs: 750, lateMs: 500, phase: "startup", over2s: false,
        gap: { classification: "unresolved", reason: "no-independent-suspension-signal" }, attribution: "unavailable",
        totals: { stalls: 1, over2s: 0, unresolved: 1, servingStalls: 0, servingOver2s: 0 } },
      { lastOnTimeAt: 1500, lateCallbackAt: 1750, intervalMs: 2250, lateMs: 2000, phase: "startup", over2s: false,
        gap: { classification: "unresolved", reason: "no-independent-suspension-signal" }, attribution: "unavailable",
        totals: { stalls: 2, over2s: 0, unresolved: 2, servingStalls: 0, servingOver2s: 0 } },
      { lastOnTimeAt: 1750, lateCallbackAt: 2000, intervalMs: 2251, lateMs: 2001, phase: "startup", over2s: true,
        gap: { classification: "unresolved", reason: "no-independent-suspension-signal" }, attribution: "unavailable",
        totals: { stalls: 3, over2s: 1, unresolved: 3, servingStalls: 0, servingOver2s: 0 } },
    ]);
  });

  it("ignores wall jumps and retains an arbitrarily long unresolved gap once", async () => {
    vi.setSystemTime(1_000_000_000);
    tick(0);
    vi.setSystemTime(-1_000_000_000);
    tick(0);
    expect(await stalls()).toEqual([]);
    tick(86_400_000);
    tick(250);
    expect(await stalls()).toEqual([{
      lastOnTimeAt: -999_999_750, lateCallbackAt: -999_999_500,
      intervalMs: 86_400_000, lateMs: 86_399_750, phase: "startup", over2s: true,
      gap: { classification: "unresolved", reason: "no-independent-suspension-signal" }, attribution: "unavailable",
      totals: { stalls: 1, over2s: 1, unresolved: 1, servingStalls: 0, servingOver2s: 0 },
    }]);
  });

  it("resets lifecycle bounds, separates serving counts and stops on scope disposal", async () => {
    tick(2251);
    monotonic = 10_000;
    clock.mockReturnValue(monotonic);
    diagnostics.setServerDiagnosticsLifecycle("serving");
    tick(250);
    tick(2251);
    monotonic = 20_000;
    clock.mockReturnValue(monotonic);
    diagnostics.setServerDiagnosticsLifecycle("shutdown");
    tick(250);
    tick(2251);
    const beforeDispose = await stalls();
    expect(beforeDispose).toMatchObject([
      { phase: "startup", lateMs: 2001, totals: { stalls: 1, over2s: 1, unresolved: 1, servingStalls: 0, servingOver2s: 0 } },
      { phase: "serving", lastOnTimeAt: 1500, lateCallbackAt: 1750, lateMs: 2001,
        totals: { stalls: 2, over2s: 2, unresolved: 2, servingStalls: 1, servingOver2s: 1 } },
      { phase: "shutdown", lastOnTimeAt: 2000, lateCallbackAt: 2250, lateMs: 2001,
        totals: { stalls: 3, over2s: 3, unresolved: 3, servingStalls: 1, servingOver2s: 1 } },
    ]);
    diagnostics.disposeServerDiagnostics();
    tick(10_000);
    expect(await stalls()).toEqual(beforeDispose);
  });
});

describe("appendDailyLogSync", () => {
  it("appends JSONL records to today's log file", () => {
    appendDailyLogSync({ level: "info", message: "one" });
    appendDailyLogSync({ level: "warn", message: "two" });

    const [file] = dailyLogFiles();
    const records = readJsonl(NodePath.join(dir, "logs", file));
    expect(records.map((record) => record.message)).toEqual(["one", "two"]);
    expect(typeof records[0].timestamp).toBe("string");
  });
});
