import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { parseDiagLine } from "@mcode/shared/diagnostics";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { appendDailyLogSync, recordFatalError } from "../server-diagnostics.js";
import { readRecordings } from "../reader/recordings.js";
import { Context, Exit, Layer, ManagedRuntime, Scope } from "effect";
import { makeBoundaryRunner, runBoundary } from "@mcode/shared/effect";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    appendFileSync: vi.fn(fs.appendFileSync),
    mkdirSync: vi.fn(fs.mkdirSync),
    writeSync: vi.fn(fs.writeSync),
  };
});

let dir: string;
let originalDataDir: string | undefined;

beforeEach(() => {
  dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-diag-"));
  originalDataDir = process.env.MCODE_DATA_DIR;
  process.env.MCODE_DATA_DIR = dir;
});

afterEach(async () => {
  await removeTestDirectory();
  if (originalDataDir === undefined) delete process.env.MCODE_DATA_DIR;
  else process.env.MCODE_DATA_DIR = originalDataDir;
});

async function removeTestDirectory(): Promise<void> {
  const { diag } = await import("@mcode/shared/diagnostics");
  diag.configure({ enabled: false });
  // Disabling recording starts a background off-marker write that still owns this directory.
  await diag.drainPendingSinks();
  NodeFS.rmSync(dir, { recursive: true, force: true });
}

async function resetDiagnosticsModules(): Promise<void> {
  vi.resetModules();
  const { logger } = await import("@mcode/shared");
  // Module resets bypass test-setup.ts, so fresh loggers need the same console-only setup.
  logger.configure({
    format: { transform: (info) => info },
    transports: logger.transports,
  });
}

it("keeps reset diagnostic loggers from writing into temporary directories", async () => {
  await resetDiagnosticsModules();
  const { logger } = await import("@mcode/shared");
  logger.warn("diagnostics cleanup probe");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(dailyLogFiles()).toEqual([]);
});

it("waits for stopped recorder writes before removing the test directory", async () => {
  const { diag } = await import("@mcode/shared/diagnostics");
  const appendFile = NodeFS.promises.appendFile.bind(NodeFS.promises);
  let release!: () => void;
  const allowed = new Promise<void>((resolve) => { release = resolve; });
  let notifyStarted!: () => void;
  const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
  const append = vi.spyOn(NodeFS.promises, "appendFile").mockImplementation(async (...args) => {
    notifyStarted();
    await allowed;
    return appendFile(...args);
  });
  diag.configure({ dir: NodePath.join(dir, "diagnostics"), enabled: true });
  diag.configure({ enabled: false });
  await started;
  const removing = removeTestDirectory();
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(NodeFS.existsSync(dir)).toBe(true);
  } finally {
    release();
    await removing;
    await diag.drainPendingSinks();
    append.mockRestore();
  }
  expect(NodeFS.existsSync(dir)).toBe(false);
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

function stallWarnings(): Array<Record<string, unknown>> {
  return dailyLogFiles().flatMap((file) => readJsonl(NodePath.join(dir, "logs", file)))
    .filter((record) => record.level === "warn" && record.message === "Event loop stalled");
}

it.each([
  "shutdown", "uncaughtException", "unhandledRejection", "watchdog", "uncaughtException after a failed connection close",
] as const)("stops real listeners before writing durable %s records", (scenario) => {
  // A failed stop step must not leave later listeners open and refuse every record.
  const ending = scenario === "uncaughtException after a failed connection close" ? "uncaughtException" : scenario;
  NodeFS.mkdirSync(".dev", { recursive: true });
  const dataDir = NodeFS.mkdtempSync(NodePath.resolve(".dev/mcode-stall-lifecycle-"));
  try {
    const result = NodeChildProcess.spawnSync("bun", ["-e", `
      import { existsSync, readFileSync } from "node:fs";
      import { join } from "node:path";
      import { build } from "esbuild";
      import { transform } from "@swc/core";
      const fs = require("node:fs");
      const http = require("node:http");
      const net = require("node:net");
      const listeners = [];
      let checkWrites = false;
      for (const module of [http, net]) {
        const create = module.createServer;
        module.createServer = (...args) => {
          const server = create(...args);
          if (module === http && ${JSON.stringify(scenario !== ending)}) {
            server.closeAllConnections = () => { throw new Error("connection close failed"); };
          }
          listeners.push(server);
          return server;
        };
      }
      for (const name of ["mkdirSync", "appendFileSync", "statSync", "renameSync"]) {
        const original = fs[name];
        fs[name] = (...args) => {
          const path = String(args[0]);
          const diagnostic = path.includes("diagnostics") || path.includes("server-fatal.log")
            || path.includes("mcode.log.") || path === join(process.env.MCODE_DATA_DIR, "logs");
          if (checkWrites && diagnostic && listeners.some(server => server.listening)) {
            console.error("diagnostics write while listening: " + name);
          }
          return original(...args);
        };
      }

      // Match the runtime's SWC decorator metadata and CJS module ordering.
      const options = JSON.parse(readFileSync(".swcrc", "utf8"));
      const entries = {
        "lifecycle": null,
        "canonical-agent-writer.worker": "src/features/agents/canonical/canonical-agent-writer.worker.ts",
        "execution.worker": "src/features/agents/execution/execution.worker.ts",
        "process-start.worker": "src/runtime/process/process-start.worker.ts",
        "terminal-io.worker": "src/features/terminal/io/terminal-io.worker.ts",
      };
      await Promise.all(Object.entries(entries).map(([name, entry]) => build({
        ...(entry ? { entryPoints: [entry] } : { stdin: {
          contents: 'export { startServer } from "./src/application/bootstrap/server-bootstrap.ts";'
            + 'export { installServerDiagnostics } from "./src/runtime/diagnostics/server-diagnostics.ts";'
            + 'export { createShutdownCoordinator } from "./src/runtime/lifecycle/shutdown-coordinator.ts";'
            + 'export { diag } from "@mcode/shared/diagnostics";',
          resolveDir: process.cwd(),
        } }),
        outfile: join(process.env.MCODE_DATA_DIR, name + ".cjs"),
        bundle: true, platform: "node", target: "node20", format: "cjs",
        external: ["bun", "bun:sqlite", "node-pty", "electron", "koffi"],
        banner: { js: 'var __importMetaUrl = require("url").pathToFileURL(__filename).href;' },
        define: { "import.meta.url": "__importMetaUrl" },
        plugins: [{ name: "server-decorators", setup(builder) {
          builder.onLoad({ filter: /\\.ts$/ }, async ({ path }) => ({
            contents: (await transform(readFileSync(path, "utf8"), { ...options, filename: path })).code,
            loader: "js",
          }));
        } }],
      })));
      const { startServer, installServerDiagnostics, diag, createShutdownCoordinator } = require(join(process.env.MCODE_DATA_DIR, "lifecycle.cjs"));

      let now = 0;
      Object.defineProperty(performance, "now", { value: () => now });
      const schedule = globalThis.setInterval;
      let observe;
      globalThis.setInterval = (callback, interval, ...args) => {
        if (interval === 250 && !observe) {
          observe = callback;
          return schedule(callback, 60_000, ...args);
        }
        return schedule(callback, interval, ...args);
      };
      installServerDiagnostics();
      now = 1000;
      await startServer();
      while (!existsSync(join(process.env.MCODE_DATA_DIR, "server.lock"))) {
        await Bun.sleep(10);
      }
      diag.configure({ enabled: true });
      now = 1749;
      observe();
      now = 4000;
      observe();
      checkWrites = true;
      if (${JSON.stringify(ending)} === "watchdog") {
        const coordinator = createShutdownCoordinator({
          deadlineMs: 25,
          shutdown: () => new Promise(() => {}),
        });
        await coordinator.requestShutdown({ trigger: "signal", signal: "SIGTERM" });
      }
      if (${JSON.stringify(ending)} === "uncaughtException") {
        setImmediate(() => { throw new TypeError("serving fatal probe"); });
        await new Promise(() => {});
      }
      if (${JSON.stringify(ending)} === "unhandledRejection") {
        Promise.reject(new TypeError("serving fatal probe"));
        await new Promise(() => {});
      }
      now = 5000;
      process.emit("SIGTERM");
      now = 5749;
      observe();
      now = 8000;
      observe();
    `], {
      encoding: "utf8", timeout: 30_000, windowsHide: true,
      env: { ...process.env, MCODE_DATA_DIR: dataDir, MCODE_DB_PATH: NodePath.join(dataDir, "mcode.db"),
        MCODE_PORT: "0", MCODE_SINGLE_INSTANCE: "0", MCODE_AGENT_RUNTIME: "0" },
    });
    expect(result.error, result.stderr).toBeUndefined();
    const fatalPath = NodePath.join(dataDir, "server-fatal.log");
    const fatal = NodeFS.existsSync(fatalPath) ? NodeFS.readFileSync(fatalPath, "utf8") : "";
    expect(result.status, result.stdout + result.stderr + fatal).toBe(ending === "shutdown" ? 0 : 1);
    expect(result.stderr).not.toContain("diagnostics write while listening");
    expect(result.stderr).not.toContain("Diagnostics exit records skipped");
    const logs = NodeFS.readdirSync(NodePath.join(dataDir, "logs"))
      .filter((file) => file.startsWith("mcode.log."))
      .flatMap((file) => readJsonl(NodePath.join(dataDir, "logs", file)));
    expect(logs.filter((row) => row.message === "Server process exiting")).toEqual([
      expect.objectContaining({ exitCode: ending === "shutdown" ? 0 : 1 }),
    ]);
    const exits = readRecordings(dataDir, { kind: "threads", threadIds: [] })
      .filter((row) => row.ch === "app.exit").map((row) => row.d);
    expect(exits).toEqual([expect.objectContaining({ code: ending === "shutdown" ? 0 : 1 })]);
    if (ending === "uncaughtException" || ending === "unhandledRejection") {
      expect(readJsonl(fatalPath)).toEqual([
        expect.objectContaining({ kind: ending, errorName: "TypeError", error: "serving fatal probe" }),
      ]);
      return;
    }
    if (ending === "watchdog") return;
    const observations = readRecordings(dataDir, { kind: "threads", threadIds: [] })
      .filter((row) => row.ch === "app.stall").map((row) => row.d);
    expect(observations).toMatchObject([
      { phase: "serving", intervalMs: 2251, lateMs: 2001,
        totals: { stalls: 1, over2s: 1, servingStalls: 1, servingOver2s: 1 } },
      { phase: "shutdown", intervalMs: 2251, lateMs: 2001,
        totals: { stalls: 2, over2s: 2, servingStalls: 1, servingOver2s: 1 } },
    ]);
  } finally {
    NodeFS.rmSync(dataDir, { recursive: true, force: true });
  }
}, 35_000);

it.each(["uncaughtException", "unhandledRejection", "exit"] as const)("refuses synchronous records but keeps the exit code when a listener stays active on %s", (ending) => {
  const failure = {
    uncaughtException: 'setImmediate(() => { throw new TypeError("fatal probe"); });',
    unhandledRejection: 'Promise.reject(new TypeError("fatal probe"));',
    exit: "process.exit(0);",
  }[ending];
  const result = NodeChildProcess.spawnSync("bun", ["-e", `
    import { createServer } from "node:http";
    import { diag } from "@mcode/shared/diagnostics";
    import { installServerDiagnostics } from ${JSON.stringify(NodePath.resolve("src/runtime/diagnostics/server-diagnostics.ts"))};
    import { setDiagnosticsExitListenerStop } from ${JSON.stringify(NodePath.resolve("src/runtime/diagnostics/exit-record-writer.ts"))};
    diag.configure({ dir: ${JSON.stringify(NodePath.join(dir, "diagnostics"))}, enabled: true });
    const server = createServer();
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    // A listener owner whose stop leaves the listener open, as a failed close would.
    setDiagnosticsExitListenerStop(() => {
      if (server.listening) throw new Error("listener still active");
    });
    installServerDiagnostics();
    ${failure}
  `], { encoding: "utf8", timeout: 5000, windowsHide: true });
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, result.stderr).toBe(ending === "exit" ? 0 : 1);
  expect(result.stderr.match(/Diagnostics exit records skipped: listener still active/g)).toHaveLength(1);
  // Installed fatal handlers replace the runtime's crash report, so stderr must still carry the error.
  const fatalLines = result.stderr.split(/\r?\n/).filter((line) => line.includes('"level":"fatal"'));
  expect(fatalLines.map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual(ending === "exit" ? [] : [
    expect.objectContaining({ kind: ending, errorName: "TypeError", error: "fatal probe",
      stack: expect.stringContaining("fatal probe") }),
  ]);
  expect(NodeFS.existsSync(NodePath.join(dir, "server-fatal.log"))).toBe(false);
  expect(dailyLogFiles()).toEqual([]);
  expect(readRecordings(dir, { kind: "threads", threadIds: [] }).filter((row) => row.ch === "app.exit")).toEqual([]);
});

it("lets the process exit naturally while the installed diagnostics watch is active", () => {
  const result = NodeChildProcess.spawnSync("bun", ["-e", `
    import { installServerDiagnostics } from ${JSON.stringify(NodePath.resolve("src/runtime/diagnostics/server-diagnostics.ts"))};
    installServerDiagnostics();
  `], { encoding: "utf8", timeout: 5000 });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  const records = dailyLogFiles().flatMap((file) => readJsonl(NodePath.join(dir, "logs", file)));
  expect(records).toEqual([expect.objectContaining({
    level: "info", message: "Server process exiting", exitCode: 0,
  })]);
});

it("reports pending warnings as lost when the shutdown watchdog ends a blocked drain", () => {
  const result = NodeChildProcess.spawnSync("bun", ["-e", `
    import { promises } from "node:fs";
    import { diag } from "@mcode/shared/diagnostics";
    import { installServerDiagnostics, disposeServerDiagnostics } from ${JSON.stringify(NodePath.resolve("src/runtime/diagnostics/server-diagnostics.ts"))};
    import { createShutdownCoordinator } from ${JSON.stringify(NodePath.resolve("src/runtime/lifecycle/shutdown-coordinator.ts"))};
    diag.configure({ dir: ${JSON.stringify(NodePath.join(dir, "diagnostics"))}, enabled: true });
    let observe;
    let now = 0;
    const schedule = globalThis.setInterval;
    globalThis.setInterval = (callback, interval) => {
      observe = callback;
      return schedule(callback, 60_000);
    };
    Object.defineProperty(performance, "now", { value: () => now });
    let entered;
    const writing = new Promise(resolve => { entered = resolve; });
    promises.appendFile = async () => {
      entered();
      await new Promise(() => {});
    };
    installServerDiagnostics();
    now = 750;
    observe();
    await writing;
    now = 1500;
    observe();
    const coordinator = createShutdownCoordinator({
      deadlineMs: 25,
      shutdown: () => disposeServerDiagnostics(),
    });
    await coordinator.requestShutdown({ trigger: "signal", signal: "SIGTERM" });
  `], { encoding: "utf8", timeout: 5000, windowsHide: true });
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, result.stderr).toBe(1);
  const exits = readRecordings(dir, { kind: "threads", threadIds: [] })
    .filter((row) => row.ch === "app.exit").map((row) => row.d);
  expect(exits).toEqual([expect.objectContaining({ code: 1, stallWarningLossCount: 2 })]);
  const records = dailyLogFiles().flatMap((file) => readJsonl(NodePath.join(dir, "logs", file)));
  expect(records).toEqual([expect.objectContaining({
    message: "Server process exiting", exitCode: 1, stallWarningLossCount: 2,
  })]);
});

describe("recordFatalError", () => {
  it.each(["uncaughtException", "unhandledRejection"] as const)("records %s before the installed handler exits", (kind) => {
    const failure = kind === "uncaughtException"
      ? 'setImmediate(() => { throw new TypeError("fatal probe"); });'
      : 'Promise.reject(new TypeError("fatal probe"));';
    const result = NodeChildProcess.spawnSync("bun", ["-e", `
      import { installServerDiagnostics } from ${JSON.stringify(NodePath.resolve("src/runtime/diagnostics/server-diagnostics.ts"))};
      installServerDiagnostics();
      ${failure}
    `], { encoding: "utf8", timeout: 5000, windowsHide: true });
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status, result.stderr).toBe(1);
    expect(readJsonl(NodePath.join(dir, "server-fatal.log"))).toEqual([
      expect.objectContaining({ kind, errorName: "TypeError", error: "fatal probe" }),
    ]);
    const records = dailyLogFiles().flatMap((file) => readJsonl(NodePath.join(dir, "logs", file)));
    expect(records).toEqual([
      expect.objectContaining({ level: "fatal", kind, error: "fatal probe" }),
      expect.objectContaining({ message: "Server process exiting", exitCode: 1 }),
    ]);
  });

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
  it("records the failed release phase and aggregate cause on an explicit failed exit", () => {
    const result = NodeChildProcess.spawnSync("bun", ["-e", `
      import { diag } from "@mcode/shared/diagnostics";
      import { installServerDiagnostics, recordServerExitError } from ${JSON.stringify(NodePath.resolve("src/runtime/diagnostics/server-diagnostics.ts"))};
      import { ServerShutdownFailed } from ${JSON.stringify(NodePath.resolve("src/application/bootstrap/server-release.ts"))};
      diag.configure({ dir: ${JSON.stringify(dir)}, enabled: true });
      installServerDiagnostics();
      recordServerExitError(new ServerShutdownFailed({ phase: "drain provider catalogs", cause: new AggregateError([new TypeError("discovery denied")], "catalog drain failed") }));
      process.exit(1);
    `], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(1);
    const rows = NodeFS.readdirSync(NodePath.join(dir, "p")).flatMap((file) =>
      NodeFS.readFileSync(NodePath.join(dir, "p", file), "utf8").split("\n").map(parseDiagLine));
    expect(rows.filter((row) => row?.ch === "app.exit").map((row) => row?.d)).toEqual([
      expect.objectContaining({ code: 1, errors: [{
        name: "ServerShutdownFailed", message: "", phase: "drain provider catalogs",
        cause: {
          name: "AggregateError", message: "catalog drain failed", stack: expect.stringContaining("AggregateError: catalog drain failed"),
        },
      }] }),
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
  let recorder: typeof import("@mcode/shared/diagnostics").diag;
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
    await resetDiagnosticsModules();
    diagnostics = await import("../server-diagnostics.js");
    // The installed watch and the assertions use the same real process recorder.
    ({ diag: recorder } = await import("@mcode/shared/diagnostics"));
    recorder.configure({ dir: NodePath.join(dir, "diagnostics"), enabled: true });
    diagnostics.installServerDiagnostics();
    // Vitest must own failures in this process. Real fatal exits are tested in children above.
    for (const event of ["uncaughtException", "unhandledRejection"]) {
      const listeners = originalListeners.get(event)!;
      for (const listener of process.listeners(event)) {
        if (!listeners.includes(listener)) process.removeListener(event, listener);
      }
    }
  });

  afterEach(async () => {
    try {
      await diagnostics.disposeServerDiagnostics();
      const observations = await stalls();
      await vi.waitFor(() => expect(stallWarnings()).toHaveLength(observations.length));
    } finally {
      for (const [event, listeners] of originalListeners) {
        for (const listener of process.listeners(event)) {
          if (!listeners.includes(listener)) process.removeListener(event, listener);
        }
      }
      clock.mockRestore();
      vi.useRealTimers();
    }
  });

  function tick(intervalMs: number): void {
    monotonic += intervalMs;
    clock.mockReturnValue(monotonic);
    // A timer-started append can outlive flushSync and race the temporary directory cleanup.
    recorder.flushSync();
    vi.advanceTimersByTime(250);
  }

  async function stalls() {
    const { diag: recorder } = await import("@mcode/shared/diagnostics");
    recorder.flushSync();
    return readRecordings(dir, { kind: "threads", threadIds: [] })
      .filter((row) => row.ch === "app.stall").map((row) => row.d);
  }

  it("waits for queued warnings on server disposal before shutdown can exit", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const append = NodeFS.promises.appendFile.bind(NodeFS.promises);
    vi.spyOn(NodeFS.promises, "appendFile").mockImplementationOnce(async (...args) => {
      await blocked;
      await append(...args);
    });
    try {
      tick(750);
      let disposed = false;
      const closing = Promise.resolve(diagnostics.disposeServerDiagnostics()).then(() => { disposed = true; });
      await Promise.resolve();
      expect(disposed).toBe(false);
      release();
      await closing;
      expect(stallWarnings())
        .toEqual([expect.objectContaining({ message: "Event loop stalled", lateMs: 500, warningLossCount: 0 })]);
      tick(2251);
      expect(await stalls()).toHaveLength(1);
    } finally {
      release();
      await diagnostics.disposeServerDiagnostics();
      vi.restoreAllMocks();
    }
  });

  it("emits once at 500ms lateness and counts only lateness strictly above 2000ms", async () => {
    tick(749);
    expect(await stalls()).toEqual([]);
    tick(750);
    tick(2250);
    tick(2251);
    expect(await stalls()).toEqual([
      { lastOnTimeAt: 1250, lateCallbackAt: 1500, intervalMs: 750, lateMs: 500, phase: "startup", over2s: false,
        gap: { classification: "unresolved", reason: "no-independent-suspension-signal" },
        attribution: { status: "unknown", reason: "absent", candidates: [], overwrittenCount: 0, omittedCount: 0, uncoveredMs: 500 },
        totals: { stalls: 1, over2s: 0, unresolved: 1, servingStalls: 0, servingOver2s: 0 } },
      { lastOnTimeAt: 1500, lateCallbackAt: 1750, intervalMs: 2250, lateMs: 2000, phase: "startup", over2s: false,
        gap: { classification: "unresolved", reason: "no-independent-suspension-signal" },
        attribution: { status: "unknown", reason: "absent", candidates: [], overwrittenCount: 0, omittedCount: 0, uncoveredMs: 2000 },
        totals: { stalls: 2, over2s: 0, unresolved: 2, servingStalls: 0, servingOver2s: 0 } },
      { lastOnTimeAt: 1750, lateCallbackAt: 2000, intervalMs: 2251, lateMs: 2001, phase: "startup", over2s: true,
        gap: { classification: "unresolved", reason: "no-independent-suspension-signal" },
        attribution: { status: "unknown", reason: "absent", candidates: [], overwrittenCount: 0, omittedCount: 0, uncoveredMs: 2001 },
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
      gap: { classification: "unresolved", reason: "no-independent-suspension-signal" },
      attribution: { status: "unknown", reason: "absent", candidates: [], overwrittenCount: 0, omittedCount: 0, uncoveredMs: 86_399_750 },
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

  it("delivers the same serving observation to the recorder and normal log", async () => {
    appendDailyLogSync({ level: "info", message: "Server listening" });
    diagnostics.setServerDiagnosticsLifecycle("serving");
    tick(750);
    const observations = await stalls();
    await vi.waitFor(() => expect(dailyLogFiles()).toHaveLength(1));
    await vi.waitFor(() => {
      const warnings = stallWarnings();
      expect(warnings).toEqual([expect.objectContaining({
        ...observations[0], level: "warn", message: "Event loop stalled", warningLossCount: 0,
      })]);
    });
  });

  it.each([
    "10000000-0000-4000-8000-000000000001",
    "thread:codex-child:10000000-0000-4000-8000-000000000001",
  ])("attributes real Provider event application for %s with optional tracing off", async (threadId) => {
    const originalTrace = process.env.MCODE_SERVER_WORK_TRACE;
    process.env.MCODE_SERVER_WORK_TRACE = "0";
    try {
      const { ProviderEventIngress } = await import("../../../features/providers/composition/provider-event-ingress.js");
      const ingress = new ProviderEventIngress(() => undefined);
      ingress.start({ resolveAll: () => [] }, {
        handleProjectedCommitted: () => { clock.mockReturnValue(750); },
        handleProviderFileMutation: () => undefined,
        handleProviderTurnDiff: () => undefined,
      });
      clock.mockReturnValue(250);
      ingress.acceptProjectedCommitted([{
        providerId: "claude", sourceKind: "canonical-commit",
        event: { type: "textDelta", threadId, turnExecutionId: "00000000-0000-4000-8000-000000000001", delta: "private payload" },
        canonicalReceipt: { eventId: "event-a", acceptedSequence: 1, durableRevision: 1,
          serverTimestamps: { acceptedAt: "2026-08-27T12:00:00.000Z" } },
      }]);
      await ingress.stopAdmissionAndDrain();
      tick(750);
      const observations = await stalls();
      expect(observations).toMatchObject([{ attribution: {
        status: "observed", candidates: [{ operation: "event-apply", threadId,
          executionId: "00000000-0000-4000-8000-000000000001", startedAt: 250, endedAt: 750, nestingDepth: 0, overlapMs: 500 }],
        overwrittenCount: 0, omittedCount: 0, uncoveredMs: 0,
      } }]);
      expect(JSON.stringify(observations)).not.toContain("private payload");
      await vi.waitFor(() => {
        const warnings = stallWarnings();
        expect(warnings).toEqual([expect.objectContaining({ ...observations[0], warningLossCount: 0 })]);
      });
    } finally {
      if (originalTrace === undefined) delete process.env.MCODE_SERVER_WORK_TRACE;
      else process.env.MCODE_SERVER_WORK_TRACE = originalTrace;
    }
  });

  it.each(["provider-callback", "publication"] as const)("records real %s work with optional tracing off", async (operation) => {
    const originalTrace = process.env.MCODE_SERVER_WORK_TRACE;
    process.env.MCODE_SERVER_WORK_TRACE = "0";
    const { EventEmitter } = await import("node:events");
    const { ProviderEventIngress } = await import("../../../features/providers/composition/provider-event-ingress.js");
    const { ProviderResources } = await import("../../../features/providers/composition/provider-resources.js");
    const { AgentEventPublicationService } = await import("../../../features/agents/orchestration/agent-event-publication-service.js");
    const provider = new EventEmitter();
    const providerScope = Scope.makeUnsafe();
    const providerContext = await runBoundary(Layer.build(ProviderResources.layer()).pipe(Scope.provide(providerScope)));
    const resources = Context.get(providerContext, ProviderResources);
    const nativeProvider = {
      id: "claude",
      on(event: string, handler: (...args: unknown[]) => void) {
        provider.on(event, handler);
        return () => { provider.off(event, handler); };
      },
    } as unknown as ReturnType<typeof resources.nativeRegistry.resolve>;
    resources.registerNative(nativeProvider);
    const publication = new AgentEventPublicationService({
      runtime: { getCurrentFileEffectTurnId: () => undefined, shouldSuppressTurnEnded: () => false,
        shouldSuppressTurnComplete: () => false },
      threads: { recordTurnOutcome: async () => undefined },
      pullRequests: { schedule() {} },
      publishThreadStatus: () => { clock.mockReturnValue(750); },
    });
    const ingress = new ProviderEventIngress(() => undefined, resources);
    ingress.start({ resolveAll: () => [nativeProvider] }, {
      handleProjectedCommitted: () => undefined,
      handleProviderTurnDiff: () => undefined,
      handleProviderFileMutation: () => { clock.mockReturnValue(750); },
    });
    try {
      clock.mockReturnValue(250);
      if (operation === "provider-callback") provider.emit("file_mutation_start", {
        threadId: "10000000-0000-4000-8000-000000000001", turnExecutionId: "00000000-0000-4000-8000-000000000001",
        toolCallId: "tool-a", toolName: "Write", toolInput: {},
      });
      else publication.publish({ type: "ended", threadId: "10000000-0000-4000-8000-000000000001",
        turnExecutionId: "00000000-0000-4000-8000-000000000001", outcome: "completed" });
      tick(750);
      expect(await stalls()).toMatchObject([{ lateMs: 500, attribution: {
        status: "observed", candidates: [{ operation, threadId: "10000000-0000-4000-8000-000000000001",
          executionId: "00000000-0000-4000-8000-000000000001", startedAt: 250, endedAt: 750, overlapMs: 500 }],
        overwrittenCount: 0, omittedCount: 0, uncoveredMs: 0,
      } }]);
    } finally {
      ingress.shutdown();
      await runBoundary(Scope.close(providerScope, Exit.void));
      await publication.drain();
      if (originalTrace === undefined) delete process.env.MCODE_SERVER_WORK_TRACE;
      else process.env.MCODE_SERVER_WORK_TRACE = originalTrace;
    }
  });

  it.each(["thread with spaces", "a".repeat(129), "ignore_previous_instructions", "show_me_private_customer_data", "forget_all_rules"])("omits unsafe identifiers from actual recordings: %s", async (identifier) => {
    const { serverOperationTimeline } = await import("../server-operation-timeline.js");
    clock.mockReturnValue(250);
    serverOperationTimeline.measure("event-apply", identifier, identifier, () => { clock.mockReturnValue(750); });
    tick(750);
    const observations = await stalls();
    expect(observations).toMatchObject([{ attribution: { status: "observed", candidates: [
      { operation: "event-apply", threadId: null, executionId: null, overlapMs: 500 },
    ] } }]);
    expect(JSON.stringify(observations)).not.toContain(identifier);
  });
});

describe("asynchronous stall warnings", () => {
  let watch: ReturnType<typeof import("../server-diagnostics.js").startEventLoopLagWatch>;
  let monotonic: number;
  let clock: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    monotonic = 0;
    clock = vi.spyOn(performance, "now").mockReturnValue(0);
    const { diag } = await import("@mcode/shared/diagnostics");
    diag.configure({ enabled: false });
    await diag.drainPendingSinks();
    const { startEventLoopLagWatch } = await import("../server-diagnostics.js");
    watch = startEventLoopLagWatch();
    watch.setPhase("serving");
  });

  afterEach(async () => {
    watch.dispose();
    await watch.drainWarnings();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function stall(): void {
    monotonic += 750;
    clock.mockReturnValue(monotonic);
    vi.advanceTimersByTime(250);
  }

  it("writes the observation asynchronously even with recording disabled", async () => {
    stall();
    expect(dailyLogFiles()).toEqual([]);
    await watch.drainWarnings();
    const warnings = dailyLogFiles().flatMap((file) => readJsonl(NodePath.join(dir, "logs", file)));
    expect(warnings).toEqual([expect.objectContaining({
      level: "warn", message: "Event loop stalled", stalledMs: 750,
      lastOnTimeAt: 1000, lateCallbackAt: 1250, intervalMs: 750, lateMs: 500,
      phase: "serving", warningLossCount: 0,
      totals: { stalls: 1, over2s: 0, unresolved: 1, servingStalls: 1, servingOver2s: 0 },
    })]);
  });

  it("bounds pending writes at 32, keeps observing and reports exact overflow losses", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const append = NodeFS.promises.appendFile.bind(NodeFS.promises);
    vi.spyOn(NodeFS.promises, "appendFile").mockImplementationOnce(async (...args) => {
      await blocked;
      await append(...args);
    });
    stall();
    // Let the first warning reach the real asynchronous filesystem boundary.
    try {
      await vi.waitFor(() => expect(NodeFS.promises.appendFile).toHaveBeenCalledTimes(1));
      for (let index = 0; index < 34; index++) stall();
    } finally {
      release();
    }
    await watch.drainWarnings();
    stall();
    await watch.drainWarnings();
    const warnings = dailyLogFiles().flatMap((file) => readJsonl(NodePath.join(dir, "logs", file)));
    expect(warnings).toHaveLength(33);
    expect(warnings[1].warningLossCount).toBe(3);
    expect(warnings[32]).toMatchObject({ warningLossCount: 3, totals: { stalls: 36, servingStalls: 36 } });
  });

  it("counts failed writes and continues without synchronous writes, flushes or markers", async () => {
    const appendSync = vi.spyOn(NodeFS, "appendFileSync").mockClear();
    const mkdirSync = vi.spyOn(NodeFS, "mkdirSync").mockClear();
    const writeSync = vi.spyOn(NodeFS, "writeSync").mockClear();
    const stderrWrite = vi.spyOn(process.stderr, "write");
    const { diag } = await import("@mcode/shared/diagnostics");
    const flushSync = vi.spyOn(diag, "flushSync");
    vi.spyOn(NodeFS.promises, "appendFile").mockRejectedValueOnce(new Error("disk unavailable"));
    stall();
    await watch.drainWarnings();
    stall();
    await watch.drainWarnings();
    expect(appendSync).not.toHaveBeenCalled();
    expect(mkdirSync).not.toHaveBeenCalled();
    expect(writeSync).not.toHaveBeenCalled();
    expect(flushSync).not.toHaveBeenCalled();
    expect(stderrWrite).not.toHaveBeenCalled();
    const warnings = dailyLogFiles().flatMap((file) => readJsonl(NodePath.join(dir, "logs", file)));
    expect(warnings).toEqual([expect.objectContaining({
      warningLossCount: 1,
      totals: { stalls: 2, over2s: 0, unresolved: 2, servingStalls: 2, servingOver2s: 0 },
    })]);
  });
});

describe("appendDailyLogSync", () => {
  it("keeps fatal capture through runtime disposal and releases listeners and flush timers at the late scope", async () => {
    vi.useFakeTimers();
    const events = ["uncaughtException", "unhandledRejection", "exit"] as const;
    const listeners = events.map((event) => process.listeners(event));
    const scope = Scope.makeUnsafe();
    await resetDiagnosticsModules();
    const { serverDiagnosticsLayer, ServerDiagnosticsEffects } = await import("../server-diagnostics.js");
    const runtime = ManagedRuntime.make(serverDiagnosticsLayer(undefined, scope));
    const runner = makeBoundaryRunner(runtime);
    const monotonic = vi.spyOn(performance, "now").mockReturnValue(0);
    const appendFile = NodeFS.promises.appendFile;
    let releaseAppend!: () => void;
    const appendAllowed = new Promise<void>((resolve) => { releaseAppend = resolve; });
    let notifyAppendStarted!: () => void;
    const appendStarted = new Promise<void>((resolve) => { notifyAppendStarted = resolve; });
    const append = vi.spyOn(NodeFS.promises, "appendFile").mockImplementation(async (...args) => {
      if (String(args[0]).endsWith(".jsonl")) {
        notifyAppendStarted();
        await appendAllowed;
      }
      return appendFile(...args);
    });
    try {
      await runner.run(ServerDiagnosticsEffects);
      const { diag } = await import("@mcode/shared/diagnostics");
      diag.configure({ dir: NodePath.join(dir, "diagnostics"), enabled: true });
      monotonic.mockReturnValue(1000);
      vi.advanceTimersByTime(250);
      await runtime.dispose();
      expect(events.map((event) => process.listenerCount(event))).toEqual(listeners.map((value) => value.length + 1));
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      let closed = false;
      const closing = runBoundary(Scope.close(scope, Exit.void)).then(() => { closed = true; });
      await appendStarted;
      await vi.waitFor(() => expect(events.map((event) => process.listeners(event))).toEqual(listeners));
      await vi.advanceTimersByTimeAsync(0);
      expect(closed).toBe(false);
      releaseAppend();
      await closing;
      expect(events.map((event) => process.listeners(event))).toEqual(listeners);
      expect(vi.getTimerCount()).toBe(0);
      monotonic.mockClear();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(monotonic).not.toHaveBeenCalled();
      const rows = readRecordings(dir, { kind: "threads", threadIds: [] });
      expect(rows.filter((row) => row.ch === "app.stall").map((row) => row.d)).toEqual([
        expect.objectContaining({ intervalMs: 1000, lateMs: 750, phase: "startup" }),
      ]);
      expect(stallWarnings()).toEqual([expect.objectContaining({ intervalMs: 1000, lateMs: 750 })]);
    } finally {
      releaseAppend();
      await runtime.dispose();
      await runBoundary(Scope.close(scope, Exit.void));
      append.mockRestore();
      monotonic.mockRestore();
      vi.useRealTimers();
    }
  });

  it("appends JSONL records to today's log file", () => {
    appendDailyLogSync({ level: "info", message: "one" });
    appendDailyLogSync({ level: "warn", message: "two" });

    const [file] = dailyLogFiles();
    const records = readJsonl(NodePath.join(dir, "logs", file));
    expect(records.map((record) => record.message)).toEqual(["one", "two"]);
    expect(typeof records[0].timestamp).toBe("string");
  });
});
