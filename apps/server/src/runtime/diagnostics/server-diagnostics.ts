/**
 * Crash-time diagnostics for the Bun server process.
 *
 * Winston writes through a buffered stream, so an uncaught error never reaches
 * mcode.log.*. Fatal and exit records bypass that stream after the listener
 * owner stops serving, so immediate exits retain their records without
 * synchronous diagnostics I/O while request listeners are active.
 */

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { getMcodeDir } from "@mcode/shared/paths";
import { diag, type EventPayload } from "@mcode/shared/diagnostics";
import { serverOperationTimeline } from "./server-operation-timeline.js";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { launchTelemetry } from "./launch-telemetry.js";
import { appendExitRecordSync, stopServingForDiagnosticsExit } from "./exit-record-writer.js";

/** Dedicated crash log, beside the rotated server-stderr logs under the data dir. */
const FATAL_LOG_NAME = "server-fatal.log";

/** Poll interval for the event-loop lag watch. */
const LAG_CHECK_MS = 250;

/** Stall duration beyond the check interval that warrants a log entry. */
const LAG_WARN_MS = 500;

// Includes the in-flight write, independent of stall or Thread counts.
const STALL_WARNING_CAPACITY = 32;

function dailyLogPath(date: Date): string {
  // Local calendar date, matching winston-daily-rotate-file's default naming.
  const stamp = [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
  return NodePath.join(getMcodeDir(), "logs", `mcode.log.${stamp}`);
}

/** Stops serving and appends a terminal record without winston's buffered stream. */
export function appendDailyLogSync(record: Record<string, unknown>): void {
  appendExitRecordSync(() => dailyLogPath(new Date()), {
    timestamp: new Date().toISOString(),
    ...record,
  });
}

function describeError(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    const errno = error as NodeJS.ErrnoException;
    return {
      errorName: error.name,
      error: error.message,
      stack: error.stack,
      ...(errno.code !== undefined ? { code: errno.code } : {}),
      ...(errno.errno !== undefined ? { errno: errno.errno } : {}),
      ...(errno.syscall !== undefined ? { syscall: errno.syscall } : {}),
    };
  }
  return { error: String(error) };
}

/**
 * Stop serving and write a fatal record to today's log and server-fatal.log, then let the
 * caller exit. The second file keeps a stable crash history even when the
 * daily file rotates or is the component that failed. When listeners refuse to
 * stop, the record goes to stderr instead.
 */
export function recordFatalError(
  kind: "uncaughtException" | "unhandledRejection",
  error: unknown,
): void {
  const record = {
    timestamp: new Date().toISOString(),
    level: "fatal",
    message: `Fatal ${kind}`,
    kind,
    pid: process.pid,
    uptimeSeconds: Math.round(process.uptime() * 100) / 100,
    ...describeError(error),
  };
  // Installed fatal handlers replace the runtime's own crash report, so a refused boundary
  // must still surface the error beside the refusal line instead of losing it.
  if (!stopServingForDiagnosticsExit()) {
    process.stderr.write(JSON.stringify(record) + "\n");
    return;
  }
  appendExitRecordSync(() => dailyLogPath(new Date()), record);
  appendExitRecordSync(() => NodePath.join(getMcodeDir(), FATAL_LOG_NAME), record);
}

/**
 * Warn-log event-loop stalls so synchronous work blocking Bun's single
 * thread becomes visible in the daily log with a duration attached.
 * Returns lifecycle controls with idempotent cancellation owned by an Effect fiber.
 */
export function startEventLoopLagWatch() {
  serverOperationTimeline.reset();
  let pendingWarnings = 0;
  let warningLossCount = 0;
  let warningWrites = Promise.resolve();

  function enqueueWarning(observation: EventPayload<"app.stall">): void {
    if (pendingWarnings === STALL_WARNING_CAPACITY) {
      warningLossCount++;
      return;
    }
    pendingWarnings++;
    const timestamp = new Date().toISOString();
    const path = dailyLogPath(new Date());
    warningWrites = warningWrites.then(async () => {
      try {
        await NodeFS.promises.mkdir(NodePath.dirname(path), { recursive: true });
        await NodeFS.promises.appendFile(path, JSON.stringify({
          timestamp,
          level: "warn",
          message: "Event loop stalled",
          stalledMs: observation.intervalMs,
          ...observation,
          warningLossCount,
        }) + "\n");
      } catch {
        // Never use a synchronous fallback or failure marker on the serving thread.
        warningLossCount++;
      } finally {
        pendingWarnings--;
      }
    });
  }

  let phase: EventPayload<"app.stall">["phase"] = "startup";
  let lastOnTimeAt = Date.now();
  let lastMonotonic = performance.now();
  const totals = { stalls: 0, over2s: 0, unresolved: 0, servingStalls: 0, servingOver2s: 0 };
  const stopTimer = startBoundary(Effect.callback<never>(() => {
    const timer = setInterval(() => {
      const now = Date.now();
      const monotonic = performance.now();
      const intervalMs = monotonic - lastMonotonic;
      const lateMs = intervalMs - LAG_CHECK_MS;
      if (lateMs >= LAG_WARN_MS) {
        const attribution = serverOperationTimeline.consume(lastMonotonic + LAG_CHECK_MS, monotonic);
        const over2s = lateMs > 2000;
        totals.stalls++;
        totals.unresolved++;
        if (over2s) totals.over2s++;
        if (phase === "serving") {
          totals.servingStalls++;
          if (over2s) totals.servingOver2s++;
        }
        const observation: EventPayload<"app.stall"> = {
          lastOnTimeAt, lateCallbackAt: now, intervalMs, lateMs, phase, over2s,
          // No independent suspension signal reaches the server today, including in web-only mode.
          // Duration alone cannot distinguish suspension from a blocked event loop.
          gap: { classification: "unresolved", reason: "no-independent-suspension-signal" },
          attribution,
          totals: { ...totals },
        };
        diag.emit("app.stall", {}, () => observation);
        enqueueWarning(observation);
      } else serverOperationTimeline.reset();
      lastOnTimeAt = now;
      lastMonotonic = monotonic;
    }, LAG_CHECK_MS);
    // Never let a diagnostics timer keep a shutdown process alive.
    timer.unref();
    return Effect.sync(() => clearInterval(timer));
  }));
  return {
    setPhase(next: EventPayload<"app.stall">["phase"]): void {
      if (next === phase) return;
      phase = next;
      serverOperationTimeline.reset();
      lastOnTimeAt = Date.now();
      lastMonotonic = performance.now();
    },
    dispose(): void { stopTimer(); serverOperationTimeline.reset(); },
    /** Waits for already queued warnings without a synchronous shutdown flush. */
    drainWarnings(): Promise<void> { return warningWrites; },
    /** At process exit, pending writes are undelivered as well as failed/dropped writes. */
    undeliveredWarningCount(): number { return warningLossCount + pendingWarnings; },
  };
}

let installed: { dispose(): Promise<void>; recordExit(code: number): void } | undefined;
let lagWatch: ReturnType<typeof startEventLoopLagWatch> | undefined;
let drainingWatch: ReturnType<typeof startEventLoopLagWatch> | undefined;
let getPhase = () => "not started";
let exitControl: string | undefined;
let exitError: unknown;

/** Retains the failure that caused an explicit shutdown exit as well as fatal exits. */
export function recordServerExitError(error: unknown): void {
  exitError = error;
}

/** Preserves the cause's identity and stack at the Promise shutdown boundary. */
export function describeShutdownCause(cause: unknown) {
  return cause instanceof Error
    ? { name: cause.name, message: cause.message, stack: cause.stack }
    : { name: "Error", message: String(cause) };
}

function exitErrors(): EventPayload<"app.exit">["errors"] {
  if (exitError === undefined) return undefined;
  const errors: unknown[] = exitError instanceof AggregateError ? exitError.errors.slice(0, 3) : [exitError];
  return errors.map((error) => ({
    name: error instanceof Error ? error.name : "Error",
    message: (error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0].slice(0, 200),
    ...(error instanceof Error && "phase" in error && typeof error.phase === "string" ? {
      phase: error.phase,
      cause: describeShutdownCause(error.cause),
    } : {}),
  }));
}

/** Names the app.control record whose command is about to end the process, so app.exit can cite it. */
export function attributeExitToControl(controlId: string): void {
  exitControl = controlId;
}

/** Connects exit capture once bootstrap has created the shutdown coordinator. */
export function setServerDiagnosticsPhaseReader(reader: () => string): void {
  getPhase = reader;
}

/** Resets the lag reference at a server lifecycle boundary without changing shutdown deadlines. */
export function setServerDiagnosticsLifecycle(phase: EventPayload<"app.stall">["phase"]): void {
  lagWatch?.setPhase(phase);
}

/** Stops observation and drains queued warnings within the caller's shutdown deadline. */
export function disposeServerDiagnostics(): Promise<void> {
  const watch = lagWatch;
  lagWatch = undefined;
  watch?.dispose();
  if (watch) drainingWatch = watch;
  return (watch ?? drainingWatch)?.drainWarnings() ?? Promise.resolve();
}

/**
 * Install fatal-error capture, an exit record, and the event-loop lag watch.
 * Uncaught errors still exit 1, with listeners stopped before the stack lands on disk.
 */
export function installServerDiagnostics() {
  if (installed) return installed;
  drainingWatch = undefined;
  let fatal: "uncaughtException" | "unhandledRejection" | undefined;
  let exited = false;

  const onException = (error: Error) => {
    fatal = "uncaughtException";
    recordServerExitError(error);
    recordFatalError("uncaughtException", error);
    process.exit(1);
  };
  const onRejection = (reason: unknown) => {
    fatal = "unhandledRejection";
    recordServerExitError(reason);
    recordFatalError("unhandledRejection", reason);
    process.exit(1);
  };
  const onExit = (code: number) => {
    if (exited) return;
    exited = true;
    const stopped = stopServingForDiagnosticsExit();
    void disposeServerDiagnostics();
    const stallWarningLossCount = drainingWatch?.undeliveredWarningCount() ?? 0;
    diag.emit("app.exit", {}, () => ({
      code,
      stallWarningLossCount,
      phase: getPhase(),
      uptimeMs: process.uptime() * 1000,
      ...(fatal ? { fatal } : {}),
      ...(exitControl ? { control: exitControl } : {}),
      ...(exitError !== undefined ? { errors: exitErrors() } : {}),
    }));
    if (stopped) diag.flushSync();
    appendDailyLogSync({
      level: "info",
      message: "Server process exiting",
      exitCode: code,
      stallWarningLossCount,
      uptimeSeconds: Math.round(process.uptime() * 100) / 100,
    });
  };

  process.on("uncaughtException", onException);
  process.on("unhandledRejection", onRejection);
  process.on("exit", onExit);
  lagWatch = startEventLoopLagWatch();
  const diagnostics = {
    recordExit: onExit,
    async dispose() {
      if (installed !== diagnostics) return;
      await disposeServerDiagnostics();
      process.off("uncaughtException", onException);
      process.off("unhandledRejection", onRejection);
      process.off("exit", onExit);
      diag.configure({ enabled: false });
      await diag.drainPendingSinks();
      installed = undefined;
    },
  };
  installed = diagnostics;
  return diagnostics;
}

/** Diagnostics shared by the runtime and the late HTTP/process shutdown phase. */
export class ServerDiagnosticsEffects extends Context.Service<ServerDiagnosticsEffects, {
  readonly telemetry: typeof launchTelemetry;
  readonly recordExit: (code: number) => void;
  readonly closeTelemetry: () => Promise<void>;
}>()("@mcode/server/ServerDiagnostics") {}

/** Adopts early fatal listeners and owns telemetry, lag sampling and pending diagnostic flushes. */
export function serverDiagnosticsLayer(telemetry = launchTelemetry, scope?: Scope.Closeable) {
  const acquisition = Effect.gen(function* () {
    const diagnostics = yield* Effect.acquireRelease(
      Effect.sync(installServerDiagnostics),
      (owned) => Effect.promise(() => owned.dispose()),
    );
    const telemetryScope = yield* Scope.fork(yield* Effect.scope);
    yield* Effect.acquireRelease(
      Effect.succeed(telemetry),
      (owned) => Effect.sync(() => owned.dispose()),
    ).pipe(Effect.provideService(Scope.Scope, telemetryScope));
    return {
      telemetry,
      recordExit: diagnostics.recordExit,
      closeTelemetry: () => runBoundary(Scope.close(telemetryScope, Exit.void)),
    };
  });
  // The server runtime closes before HTTP drains; its diagnostics must survive that phase.
  return Layer.effect(ServerDiagnosticsEffects)(scope
    ? acquisition.pipe(Effect.provideService(Scope.Scope, scope))
    : acquisition);
}
