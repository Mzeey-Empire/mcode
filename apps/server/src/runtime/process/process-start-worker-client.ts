/**
 * Runs short-lived processes, buffered or streamed, on one dedicated worker thread.
 *
 * Process creation is synchronous inside `child_process.execFile`. On Windows,
 * git and startup probes can hold the server event loop for hundreds of
 * milliseconds. Starting them on a worker keeps that cost off the thread
 * that answers requests.
 */

import { serverModuleUrl } from "../environment/server-module-url.js";
import { logger } from "@mcode/shared";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { Context, Effect, Layer } from "effect";
import { startBoundary, startTimeout } from "@mcode/shared/effect";
import { killProcessTree } from "./containment/process-kill.js";
import {
  PROCESS_START_WORKER_SHUTDOWN_TIMEOUT_MS,
  restoreProcessStartFailure,
  type ProcessOutputObserver,
  type ProcessStartFailure,
  type ProcessStartRequest,
  type ProcessStartRunner,
  type ProcessStartOpener,
} from "./process-start.js";
import type { ProcessStartResult } from "./process-start.js";

/** Which output streams the caller observes; observer callbacks cannot cross the worker boundary. */
export interface ProcessStartObservedStreams {
  readonly stdout: boolean;
  readonly stderr: boolean;
  readonly stdinError?: boolean;
}

/** Main thread to process worker. */
export type ProcessStartWorkerInbound = {
  readonly kind: "run" | "open";
  readonly id: number;
  readonly request: Omit<ProcessStartRequest, "signal">;
  /** Present when the run streams output back as `output` messages before its result. */
  readonly observe?: ProcessStartObservedStreams;
} | { readonly kind: "write"; readonly id: number; readonly text: string }
  | { readonly kind: "stop"; readonly id: number; readonly graceful?: boolean }
  | { readonly kind: "cancel"; readonly id: number };

/** Process worker to main thread. */
export type ProcessStartWorkerOutbound =
  | { readonly id: number; readonly pid: number }
  | { readonly id: number; readonly startError: string }
  | { readonly id: number; readonly exit: { readonly code: number | null; readonly signal: string | null } }
  | { readonly id: number; readonly exited: true }
  | { readonly id: number; readonly stdinError: string }
  | { readonly id: number; readonly output: "stdout" | "stderr"; readonly chunk: string }
  | { readonly id: number; readonly ok: true; readonly result: ProcessStartResult }
  | { readonly id: number; readonly ok: false; readonly failure: ProcessStartFailure };

/** Reserved stop/exited exchange: release the worker runtime before terminating it. */
export const PROCESS_START_WORKER_SHUTDOWN_ID = 0;

interface PendingRun {
  readonly observer: ProcessOutputObserver | undefined;
  readonly resolve: (result: ProcessStartResult) => void;
  readonly reject: (error: Error) => void;
  readonly cleanup: () => void;
}

function deliverOutput(observer: ProcessOutputObserver | undefined, stream: "stdout" | "stderr", chunk: string): void {
  if (stream === "stdout") observer?.onStdout?.(chunk);
  else observer?.onStderr?.(chunk);
}

interface OpenSession {
  readonly observer: ProcessOutputObserver;
  readonly resolve: () => void;
  state: { readonly phase: "starting" | "ended" } | { readonly phase: "running"; readonly pid: number };
}

function deliverLifecycle(session: OpenSession, reply: ProcessStartWorkerOutbound): void {
  if ("pid" in reply) {
    session.state = { phase: "running", pid: reply.pid };
    session.observer.onSpawn?.(reply.pid);
  } else if ("startError" in reply) {
    session.state = { phase: "ended" };
    session.observer.onStartError?.(reply.startError);
  } else if ("exit" in reply) {
    session.state = { phase: "ended" };
    session.observer.onExit?.(reply.exit.code, reply.exit.signal);
  }
}

async function endLostWorkerProcess(pid: number): Promise<void> {
  try {
    await killProcessTree(pid, { platform: hostRuntime.platform });
  } catch (error) {
    logger.warn("Failed to end process after process worker loss", { pid, error: String(error) });
  }
}

/** Creates the worker thread that starts processes. */
export type ProcessStartWorkerFactory = () => Worker;

/** Owns one lazily started process worker and routes each run's reply to its caller. */
export class ProcessStartWorkerClient {
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRun>();
  private readonly sessions = new Map<number, OpenSession>();
  private closed = false;
  private closing: Promise<void> | undefined;
  private resolveClose: (() => void) | undefined;
  private cancelCloseTimer: (() => void) | undefined;

  constructor(private readonly createWorker: ProcessStartWorkerFactory = createProcessStartWorker) {}

  /** Owns the shared lazy client in the server runtime, or an isolated client in tests. */
  static layer(client = sharedProcessStartWorkerClient()): Layer.Layer<ProcessStartWorkerEffects> {
    return Layer.effect(ProcessStartWorkerEffects)(Effect.acquireRelease(
      Effect.sync(() => client),
      (resource) => Effect.promise(() => resource.close()),
    ));
  }

  /** Runs one process on the worker thread. */
  readonly run: ProcessStartRunner = (request, observer) => {
    assertReplayWorkerLaunch(request);
    const { signal, ...workerRequest } = request;
    const cancelled = () => restoreProcessStartFailure({
      message: "Process was cancelled", code: null, signal: "SIGTERM", killed: true, stdout: "", stderr: "",
    });
    if (signal?.aborted) return Promise.reject(cancelled());
    if (this.closed) return Promise.reject(new Error("Process worker exited"));
    const worker = this.worker ?? this.start();
    const id = this.nextId++;
    // The worker's process.env is a copy taken when it started; send the
    // server's current environment so later PATH or credential changes apply.
    const message: ProcessStartWorkerInbound = {
      kind: "run",
      id,
      request: { ...workerRequest, env: request.env ?? { ...process.env } },
      ...(observer ? { observe: { stdout: Boolean(observer.onStdout), stderr: Boolean(observer.onStderr) } } : {}),
    };
    return new Promise<ProcessStartResult>((resolve, reject) => {
      const abort = () => {
        const run = this.pending.get(id);
        if (!run) return;
        this.pending.delete(id);
        run.cleanup();
        worker.postMessage({ kind: "cancel", id } satisfies ProcessStartWorkerInbound);
        reject(cancelled());
      };
      const cleanup = () => signal?.removeEventListener("abort", abort);
      this.pending.set(id, { observer, resolve, reject, cleanup });
      signal?.addEventListener("abort", abort, { once: true });
      worker.postMessage(message);
    });
  };

  /** Opens an interactive process on the same worker used by buffered runs. */
  readonly open: ProcessStartOpener = (request, observer) => {
    assertReplayWorkerLaunch(request);
    if (this.closed) {
      observer.onStartError?.("Process worker exited");
      return { write: () => {}, stop: () => {}, exited: Promise.resolve() };
    }
    const worker = this.worker ?? this.start();
    const id = this.nextId++;
    const exited = new Promise<void>((resolve) => { this.sessions.set(id, { observer, resolve, state: { phase: "starting" } }); });
    worker.postMessage({
      kind: "open", id, request: { ...request, env: request.env ?? { ...process.env } },
      observe: { stdout: Boolean(observer.onStdout), stderr: Boolean(observer.onStderr), stdinError: Boolean(observer.onStdinError) },
    } satisfies ProcessStartWorkerInbound);
    let stopped = false;
    return {
      write: (text) => {
        if (!stopped && this.sessions.has(id)) worker.postMessage({ kind: "write", id, text } satisfies ProcessStartWorkerInbound);
      },
      stop: (graceful) => {
        if (!this.sessions.has(id)) return;
        stopped = true;
        worker.postMessage({ kind: "stop", id, graceful } satisfies ProcessStartWorkerInbound);
      },
      exited,
    };
  };

  /** Settles callers, stops every child and awaits worker-local resource disposal. */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    const worker = this.worker;
    if (!worker) return this.closing = Promise.resolve();
    this.closing = new Promise<void>((resolve, reject) => {
      this.resolveClose = resolve;
      this.cancelCloseTimer = startTimeout(PROCESS_START_WORKER_SHUTDOWN_TIMEOUT_MS, () => {
        const error = Object.assign(new Error("Process worker shutdown timed out before child retirement"), {
          code: "PROCESS_START_WORKER_SHUTDOWN_TIMEOUT",
        });
        reject(error);
        this.fail(worker, error);
      });
    });
    const error = new Error("Process worker exited");
    for (const [id, run] of this.pending) {
      run.cleanup();
      run.reject(error);
      worker.postMessage({ kind: "cancel", id } satisfies ProcessStartWorkerInbound);
    }
    this.pending.clear();
    for (const id of this.sessions.keys()) worker.postMessage({ kind: "stop", id } satisfies ProcessStartWorkerInbound);
    // This follows all starts and cancellations on the same ordered channel.
    // The worker also drains runs whose callers already cancelled and detached.
    worker.postMessage({ kind: "stop", id: PROCESS_START_WORKER_SHUTDOWN_ID } satisfies ProcessStartWorkerInbound);
    return this.closing;
  }

  private start(): Worker {
    const worker = this.createWorker();
    // An idle process worker must not keep a stopping server alive. Bun's Worker
    // has unref; the DOM Worker type the server compiles against omits it.
    if ("unref" in worker && typeof worker.unref === "function") worker.unref();
    worker.addEventListener("message", (event: MessageEvent<ProcessStartWorkerOutbound>) => {
      if (this.worker !== worker) return;
      if (event.data.id === PROCESS_START_WORKER_SHUTDOWN_ID && "exited" in event.data) {
        this.worker = null;
        this.cancelCloseTimer?.();
        this.resolveClose?.();
      } else this.settle(event.data);
    });
    worker.addEventListener("error", (event) => this.fail(worker, new Error(`Process worker failed: ${event.message}`)));
    worker.addEventListener("close", () => this.fail(worker, new Error("Process worker exited")));
    this.worker = worker;
    return worker;
  }

  private settleSession(reply: ProcessStartWorkerOutbound): boolean {
    const session = this.sessions.get(reply.id);
    if (session) {
      if ("exited" in reply) {
        this.sessions.delete(reply.id);
        session.resolve();
      } else if ("stdinError" in reply) session.observer.onStdinError?.(reply.stdinError);
      else if ("output" in reply) {
        deliverOutput(session.observer, reply.output, reply.chunk);
      } else deliverLifecycle(session, reply);
      return true;
    }
    return false;
  }

  private settle(reply: ProcessStartWorkerOutbound): void {
    if (this.settleSession(reply)) return;
    if ("exited" in reply || "stdinError" in reply || "pid" in reply || "startError" in reply || "exit" in reply) return;
    const run = this.pending.get(reply.id);
    if (!run) return;
    // Worker messages arrive in send order, so every chunk precedes its run's result.
    if ("output" in reply) {
      deliverOutput(run.observer, reply.output, reply.chunk);
      return;
    }
    this.pending.delete(reply.id);
    run.cleanup();
    if (reply.ok) run.resolve(reply.result);
    else run.reject(restoreProcessStartFailure(reply.failure));
  }

  private fail(worker: Worker, error: Error): void {
    if (this.worker !== worker) return;
    this.cancelCloseTimer?.();
    this.worker = null;
    worker.terminate();
    const runs = [...this.pending.values()];
    this.pending.clear();
    for (const run of runs) {
      run.cleanup();
      run.reject(error);
    }
    // A start error after a process is running would reach listeners that only
    // expect one before it starts; a running process instead reads as exited.
    for (const session of this.sessions.values()) {
      if (session.state.phase === "starting") session.observer.onStartError?.(error.message);
      else if (session.state.phase === "running") {
        void endLostWorkerProcess(session.state.pid).then(() => {
          session.observer.onExit?.(null, null);
          session.resolve();
        });
        continue;
      }
      session.resolve();
    }
    this.sessions.clear();
    this.resolveClose?.();
  }
}

/** The process facade owned by the single server runtime. */
export class ProcessStartWorkerEffects extends Context.Service<ProcessStartWorkerEffects, ProcessStartWorkerClient>()("@mcode/server/ProcessStartWorker") {}

function assertReplayWorkerLaunch(request: ProcessStartRequest): void {
  if (process.env.NODE_ENV !== "development" || process.env.MCODE_PROVIDER_REPLAY_MODE !== "replay") return;
  // Git shares this worker with provider probes and must remain available to the replay project.
  const launchesProvider = [request.command, ...request.args].some((part) =>
    /(?:^|[\\/])(?:codex|claude)(?:\.(?:exe|cmd|bat|js|cjs|mjs))?$/i.test(part)
    || /[\\/]@(?:openai[\\/]codex|anthropic-ai[\\/]claude-code)[\\/]/i.test(part));
  if (launchesProvider) throw new Error("ReplayLaunchForbidden: provider process must use the recorded process port");
}

let sharedClient: ProcessStartWorkerClient | undefined;

/** The one process worker every main-thread executor shares, so the server holds a single extra thread. */
export function sharedProcessStartWorkerClient(): ProcessStartWorkerClient {
  sharedClient ??= new ProcessStartWorkerClient();
  return sharedClient;
}

/** Starts the process worker from source or from the bundled server. */
export function createProcessStartWorker(): Worker {
  const moduleUrl = serverModuleUrl(import.meta.url);
  const filename = moduleUrl.endsWith(".cjs") ? "./process-start.worker.cjs" : "./process-start.worker.ts";
  const options = { type: "module", smol: true } satisfies WorkerOptions & { smol: boolean };
  let worker: Worker | undefined;
  let failure: { cause: unknown } | undefined;
  // This factory must return the handle synchronously; the callback owns it until close.
  const dispose = startBoundary(Effect.callback<void>((resume) => {
    try {
      worker = new Worker(new URL(filename, moduleUrl), options);
    } catch (cause) {
      failure = { cause };
      resume(Effect.void);
      return Effect.void;
    }
    const owned = worker;
    const terminate = owned.terminate.bind(owned);
    const closed = () => resume(Effect.void);
    owned.addEventListener("close", closed, { once: true });
    return Effect.sync(() => {
      owned.removeEventListener("close", closed);
      terminate();
    });
  }));
  if (failure) throw failure.cause;
  worker!.terminate = dispose;
  return worker!;
}
