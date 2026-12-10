import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import { Effect } from "effect";
import { runBoundary, startBoundary, startTimeout } from "@mcode/shared/effect";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { killProcessTree } from "./containment/process-kill.js";
/** Buffered UTF-8 output from a short-lived process. */
export interface ProcessStartResult {
  readonly stdout: string;
  readonly stderr: string;
}

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

/** Bounds process-tree stop commands. */
export const PROCESS_START_STOP_TIMEOUT_MS = 5_000;

/** Bounds the worker's acknowledgement after child retirement. */
// Allow message delivery and the worker's taskkill failure fallback to finish first.
export const PROCESS_START_WORKER_SHUTDOWN_TIMEOUT_MS = PROCESS_START_STOP_TIMEOUT_MS + 1_000;

/** Everything needed to start one process. */
export interface ProcessStartRequest {
  readonly command: string;
  readonly shell?: boolean;
  readonly maxBuffer?: number;
  /** Arguments after the command. */
  readonly args: readonly string[];
  /** Working directory for the process. */
  readonly cwd?: string;
  /** Complete process environment; inherits the running thread's when absent. */
  readonly env?: NodeJS.ProcessEnv;
  /** Kill the process after this many milliseconds. */
  readonly timeout: number;
  /** Cancels a run, including descendants of shell shims. */
  readonly signal?: AbortSignal;
  /** When observed, false drops stdout from the result after handing each chunk to the observer. */
  readonly retainStdout?: boolean;
  /** Written to stdin, which is then closed. */
  readonly input?: string;
}

/** Receives process output while the process runs. */
export interface ProcessOutputObserver {
  readonly onSpawn?: (pid: number) => void;
  readonly onStartError?: (message: string) => void;
  readonly onExit?: (code: number | null, signal: string | null) => void;
  readonly onStdout?: (chunk: string) => void;
  readonly onStderr?: (chunk: string) => void;
  readonly onStdinError?: (message: string) => void;
}

/** An interactive process owned by the thread that starts it. */
export interface ProcessStartSession {
  write(text: string): void;
  stop(graceful?: boolean): void;
  readonly exited: Promise<void>;
}

/** Starts an interactive process without closing stdin after the first write. */
export type ProcessStartOpener = (
  request: ProcessStartRequest, observer: ProcessOutputObserver,
) => ProcessStartSession;

/** Hosts a session on the calling thread, including process-tree termination. */
export const openProcessStart: ProcessStartOpener = (request, observer) => {
  let session!: ProcessStartSession;
  const dispose = startBoundary(Effect.callback<void>((resume) => {
    let resolveExit!: () => void;
    const exited = new Promise<void>((resolve) => { resolveExit = resolve; });
    let ended = false;
    let stopping = false;
    let cancelTimer: (() => void) | undefined;
    let cancelKillTimer: (() => void) | undefined;
    let termination: Promise<void> | undefined;
    const finish = () => {
      if (ended) return;
      ended = true;
      cancelTimer?.();
      cancelKillTimer?.();
      void (termination ?? Promise.resolve()).then(() => {
        resolveExit();
        resume(Effect.void);
      });
    };
    let child: NodeChildProcess.ChildProcessWithoutNullStreams;
    const stop = (graceful = false) => {
      if (ended || stopping) return;
      stopping = true;
      // EOF can let a Windows shell exit before taskkill enumerates its descendants,
      // leaving inherited output pipes open. Keep stdin open until the tree is killed.
      if (hostRuntime.platform === "win32" && child.pid !== undefined) {
        termination = terminateProcessStartTree(child.pid, () => {
          if (!ended) {
            stopping = false;
            child.kill("SIGKILL");
          }
        });
      } else if (graceful) {
        child.stdin.end();
        child.kill("SIGTERM");
        cancelKillTimer = startTimeout(3_000, () => { if (!ended) child.kill("SIGKILL"); });
      } else {
        child.stdin.end();
        child.kill("SIGKILL");
      }
    };
    session = {
      write: (text) => { if (!ended && !stopping) child.stdin.write(text); },
      stop: (graceful = false) => graceful ? stop(true) : dispose(),
      exited,
    };
    try {
      child = NodeChildProcess.spawn(request.command, [...request.args], {
        windowsHide: true, shell: request.shell, env: request.env, cwd: request.cwd,
      });
    } catch (error) {
      observer.onStartError?.(error instanceof Error ? error.message : String(error));
      finish();
      return Effect.void;
    }
    child.stdin.on("error", (error: Error) => observer.onStdinError?.(error.message));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => observer.onStdout?.(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => observer.onStderr?.(chunk));
    child.once("spawn", () => { if (child.pid !== undefined) observer.onSpawn?.(child.pid); });
    child.once("error", (error) => { observer.onStartError?.(error.message); finish(); });
    child.once("close", (code, signal) => { observer.onExit?.(code, signal); finish(); });
    if (request.timeout > 0) cancelTimer = startTimeout(request.timeout, stop);
    return Effect.sync(() => {
      cancelTimer?.();
      cancelKillTimer?.();
      if (!ended) {
        stopping = false;
        stop();
      }
    });
  }));
  return session;
};

/**
 * Starts one process and resolves its output, or rejects with execFile's failure fields.
 * With an observer, output streams to it as it arrives instead of only buffering.
 */
export type ProcessStartRunner = (request: ProcessStartRequest, observer?: ProcessOutputObserver) => Promise<ProcessStartResult>;

/** The execFile failure fields git callers read, as structured-clone-safe data. */
export interface ProcessStartFailure {
  readonly message: string;
  readonly code?: number | string | null;
  readonly signal?: string | null;
  readonly killed?: boolean;
  readonly cmd?: string;
  readonly stdout?: string;
  readonly stderr?: string;
}

/** Runs a process on the calling thread. Process creation blocks this thread until the OS returns. */
export const runProcessStart: ProcessStartRunner = (request, observer) =>
  observer || request.input !== undefined
    ? runObservedProcessStart(request, observer ?? {})
    : runBufferedProcessStart(request);

async function runBufferedProcessStart(request: ProcessStartRequest): Promise<ProcessStartResult> {
  request.signal?.throwIfAborted();
  const pending = execFile(request.command, [...request.args], bufferedExecOptions(request));
  let termination: Promise<void> | undefined;
  const abort = () => { termination = cancelProcessStart(pending.child, request.shell); };
  request.signal?.addEventListener("abort", abort, { once: true });
  try {
    const result = await pending;
    return {
      stdout: typeof result.stdout === "string" ? result.stdout : String(result.stdout),
      stderr: typeof result.stderr === "string" ? result.stderr : String(result.stderr),
    };
  } catch (error) {
    if (request.signal?.aborted && error instanceof Error) Object.assign(error, { killed: true });
    throw error;
  } finally {
    request.signal?.removeEventListener("abort", abort);
    await termination;
  }
}

// Omit unset options instead of passing undefined, which would replace execFile's defaults (such as its maxBuffer cap).
function bufferedExecOptions(request: ProcessStartRequest): NodeChildProcess.ExecFileOptionsWithStringEncoding {
  return {
    timeout: request.timeout,
    windowsHide: true,
    ...(request.shell !== undefined ? { shell: request.shell } : {}),
    encoding: "utf8",
    ...(request.maxBuffer !== undefined ? { maxBuffer: request.maxBuffer } : {}),
    ...(request.env ? { env: request.env } : {}),
    ...(request.cwd ? { cwd: request.cwd } : {}),
  };
}

function cancelProcessStart(child: NodeChildProcess.ChildProcess, shell: boolean | undefined): Promise<void> {
  if ((hostRuntime.platform === "win32" || shell) && child.pid !== undefined) {
    return terminateProcessStartTree(child.pid, () => child.kill("SIGKILL"));
  } else {
    child.kill("SIGKILL");
    return Promise.resolve();
  }
}

function terminateProcessStartTree(pid: number, onFailure: () => void): Promise<void> {
  if (hostRuntime.platform === "win32") {
    let complete!: () => void;
    const completed = new Promise<void>((resolve) => { complete = resolve; });
    return runBoundary(Effect.acquireUseRelease(
      Effect.sync(() => NodeChildProcess.execFile("taskkill", ["/T", "/F", "/PID", String(pid)], { windowsHide: true, timeout: PROCESS_START_STOP_TIMEOUT_MS }, (error) => {
        if (error) onFailure();
        complete();
      })),
      () => Effect.promise(() => completed),
      (child) => Effect.sync(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }),
    ));
  } else {
    return killProcessTree(pid, { platform: hostRuntime.platform }).catch(onFailure);
  }
}

function runObservedProcessStart(request: ProcessStartRequest, observer: ProcessOutputObserver): Promise<ProcessStartResult> {
  request.signal?.throwIfAborted();
  const { timeout } = request;
  return runBoundary(Effect.callback<ProcessStartResult>((resume) => {
    const resolve = (value: ProcessStartResult) => resume(Effect.succeed(value));
    const reject = (error: unknown) => resume(Effect.die(error));
    const child = NodeChildProcess.spawn(request.command, [...request.args], {
      windowsHide: true,
      ...(request.shell !== undefined ? { shell: request.shell } : {}),
      ...(request.env ? { env: request.env } : {}),
      ...(request.cwd ? { cwd: request.cwd } : {}),
    });
    const closed = new Promise<void>((resolve) => { child.once("close", () => resolve()); });
    let stdout = "";
    let stderr = "";
    const stdoutDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
    let settled = false;
    let timedOut = false;
    let termination: Promise<void> | undefined;
    const abort = () => {
      termination = Promise.all([cancelProcessStart(child, request.shell), closed]).then(() => {});
    };
    request.signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeout);
    const finish = (result: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", abort);
      void (termination ?? Promise.resolve()).then(result);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      const text = stdoutDecoder.decode(chunk, { stream: true });
      if (request.retainStdout !== false) stdout += text;
      observer.onStdout?.(text);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stderr += text;
      observer.onStderr?.(text);
    });
    if (request.input !== undefined) {
      // The process may exit before reading all of its input. Its exit code reports that; the broken pipe is not a second failure.
      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") {
          abort();
          finish(() => reject(error));
        }
      });
      child.stdin.end(request.input);
    }
    child.once("error", (error) => finish(() => reject(error)));
    child.once("close", (code, signal) => finish(() => {
      const tail = stdoutDecoder.decode();
      if (request.retainStdout !== false) stdout += tail;
      if (tail) observer.onStdout?.(tail);
      if (timedOut || request.signal?.aborted) {
        reject(Object.assign(new Error(`Process timed out after ${timeout} ms`), {
          code: null,
          signal,
          stdout,
          stderr,
          killed: true,
        }));
        return;
      }
      if (code !== 0) {
        reject(Object.assign(new Error(`Process exited with code ${code ?? "unknown"}`), {
          code,
          signal,
          stdout,
          stderr,
        }));
        return;
      }
      resolve({ stdout, stderr });
    }));
    return Effect.promise(async () => {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", abort);
      if (child.exitCode === null && child.signalCode === null) await cancelProcessStart(child, request.shell);
    });
  }));
}

/** Copies the fields of an execFile rejection that survive a worker boundary. */
export function describeProcessStartFailure(error: unknown): ProcessStartFailure {
  if (!(error instanceof Error)) return { message: String(error) };
  const fields = error as Error & Partial<Omit<ProcessStartFailure, "message">>;
  return {
    message: error.message,
    code: fields.code,
    signal: fields.signal,
    killed: fields.killed,
    cmd: fields.cmd,
    stdout: fields.stdout,
    stderr: fields.stderr,
  };
}

/** Rebuilds the Error shape execFile rejects with, so callers see the same failure on either thread. */
export function restoreProcessStartFailure(failure: ProcessStartFailure): Error {
  const { message, ...fields } = failure;
  return Object.assign(new Error(message), fields);
}
