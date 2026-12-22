/**
 * Low-level JSON-RPC 2.0 client for the `codex app-server` NDJSON interface.
 *
 * Serializes outbound requests/notifications to stdin and parses inbound
 * NDJSON lines from stdout, resolving or rejecting pending request promises
 * and emitting events for server-initiated messages.
 */

import * as NodeEvents from "node:events";
import type * as NodeStream from "node:stream";
import { logger } from "@mcode/shared";
import { runBoundary } from "@mcode/shared/effect";
import { Data, Effect, Result } from "effect";

/**
 * The app-server answered a request with a JSON-RPC error. Unlike a timeout or a lost
 * connection, this proves the server received the request and refused it.
 */
export class CodexRpcResponseError extends Error {
  constructor(message: string, readonly code?: number | string) {
    super(message);
    this.name = "CodexRpcResponseError";
  }
}

/**
 * The connection to the app-server dropped, closed, or timed out before an answer arrived.
 * Unlike a {@link CodexRpcResponseError}, the server never refused the request, so trying again
 * may succeed.
 */
export class CodexTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodexTransportError";
  }
}

/** Default timeout in milliseconds for RPC requests. */
const DEFAULT_TIMEOUT_MS = 20_000;

class RpcTimedOut extends Data.TaggedError("RpcTimedOut")<{
  readonly method: string;
  readonly timeoutMs: number;
}> {}
class RpcDisposed extends Data.TaggedError("RpcDisposed") {}
class RpcStreamClosed extends Data.TaggedError("RpcStreamClosed")<{
  readonly message: string;
}> {}
class RpcRemoteError extends Data.TaggedError("RpcRemoteError")<{
  readonly message: string;
  readonly code?: number | string;
  readonly data?: unknown;
}> {}

function requestError(error: unknown): unknown {
  if (error instanceof RpcTimedOut) {
    return new CodexTransportError(`Timed out waiting for ${error.method} (${error.timeoutMs}ms)`);
  }
  if (error instanceof RpcDisposed) return new CodexTransportError("RPC client disposed");
  if (error instanceof RpcStreamClosed) return new CodexTransportError(error.message);
  if (error instanceof RpcRemoteError) return new CodexRpcResponseError(error.message, error.code);
  return error;
}

/** Internal record tracking an in-flight request. */
interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

/**
 * JSON-RPC 2.0 client that communicates with `codex app-server` over stdin/stdout.
 *
 * Emits:
 * - `notification` - a JSON-RPC notification pushed by the server (no `id`)
 * - `serverRequest` - a server-initiated JSON-RPC request (has both `id` and `method`)
 */
export class CodexRpcClient extends NodeEvents.EventEmitter {
  private readonly stdin: NodeStream.Writable;
  private readonly stdout: NodeStream.Readable;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly requestCompletions = new Set<Promise<unknown>>();
  private nextId = 1;
  private disposed = false;
  /**
   * Pieces of the line still waiting for its newline. They are joined once that newline arrives,
   * because rescanning a growing buffer on every chunk is quadratic and an app-server line can
   * reach tens of megabytes. A partial line left when stdout ends is never dispatched.
   */
  private partialLine: string[] = [];
  /** Complete lines already read from stdout but not yet dispatched, kept in arrival order. */
  private unprocessedLines: string[] = [];
  private readPaused = false;
  /**
   * Set once the app-server's output must be read to its end: its process is gone, its stdout
   * closed, or the client was disposed. Pausing no longer applies after that.
   */
  private backpressureReleased = false;
  /** Set by {@link dispose}, after which stdout has no `data` listener to read into. */
  private detached = false;
  private stopWaitingForOutputEnd: (() => void) | undefined;
  /** The one bounded wait for stdout and its projections to finish, shared by every {@link readRemainingOutput} caller. */
  private outputDrain: Promise<void> | undefined;
  /** Set at the drain deadline: no later line dispatches and no pending projection publishes. */
  private outputDrainExpired = false;
  private dispatchingLines = false;
  private pendingNotification: Promise<void> | undefined;
  private notificationHandler: ((notification: unknown) => void | Promise<void>) | undefined;
  private outputClosed = false;
  private projectionFailed = false;

  private readonly onData: (chunk: string) => void;
  private readonly onClose: () => void;
  private readonly onError: (err: Error) => void;
  private readonly onStdinError: (err: Error) => void;
  private readonly onStdinClose: () => void;

  /**
   * Creates a new CodexRpcClient and immediately starts listening on stdout.
   *
   * @param stdin - Writable stream connected to the codex app-server process stdin.
   * @param stdout - Readable stream connected to the codex app-server process stdout.
   */
  constructor(stdin: NodeStream.Writable, stdout: NodeStream.Readable) {
    super();
    this.stdin = stdin;
    this.stdout = stdout;

    this.onData = (chunk: string) => {
      if (this.projectionFailed || this.outputDrainExpired) return;
      this.frameLines(chunk);
      // In-memory projection settles between pipe reads; only a waiting backlog needs backpressure.
      if (this.pendingNotification) this.stdout.pause();
      this.dispatchUnprocessedLines();
    };

    this.onClose = () => {
      // Held lines may include responses, so they settle their requests before the rest are rejected.
      this.outputClosed = true;
      this.releaseBackpressure();
      this.finishClosedOutput();
    };

    this.onError = (err: Error) => {
      logger.error("CodexRpcClient: stdout stream error", { err });
      this.releaseBackpressure();
      this.disposed = true;
      this.rejectAll(new RpcStreamClosed({ message: `Stream error: ${err.message}` }));
    };

    this.onStdinError = (err: Error) => {
      logger.error("CodexRpcClient: stdin stream error", { err });
      this.disposed = true;
      this.rejectAll(new RpcStreamClosed({ message: `stdin error: ${err.message}` }));
    };

    this.onStdinClose = () => {
      logger.warn("CodexRpcClient: stdin stream closed");
      this.disposed = true;
      this.rejectAll(new RpcStreamClosed({ message: "stdin closed while requests pending" }));
    };

    this.stdout.setEncoding("utf8");
    this.stdout.on("data", this.onData);
    this.stdout.on("close", this.onClose);
    this.stdout.on("end", this.onClose);
    this.stdout.on("error", this.onError);
    this.stdin.on("error", this.onStdinError);
    this.stdin.on("close", this.onStdinClose);
  }

  /**
   * Sends a JSON-RPC request and resolves with the server's result.
   *
   * @param method - The RPC method name.
   * @param params - The parameters to send with the request.
   * @param timeoutMs - Milliseconds before the request is rejected. Defaults to 20 000.
   * @param mapResult - Optional result decoder, run in wire order before later notifications are dispatched.
   * @returns A promise that resolves with the response result or rejects on error or timeout.
   */
  sendRequest<TParams, TResult>(
    method: string,
    params: TParams,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    mapResult?: (value: unknown) => TResult,
  ): Promise<TResult> {
    if (this.disposed) {
      return Promise.reject(new CodexTransportError("RPC client is disposed"));
    }

    const id = this.nextId++;
    const message = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";

    const program = Effect.scoped(Effect.gen({ self: this }, function* () {
      const response = yield* Effect.acquireRelease(
        Effect.sync(() => new Promise<TResult>((resolve, reject) => {
          const settle = (complete: () => void) => {
            if (!this.pending.delete(id)) return;
            complete();
          };
          this.pending.set(id, {
            resolve: (value) => settle(() => {
              // Decode here, before the stream dispatches the next notification.
              try {
                resolve(mapResult ? mapResult(value) : value as TResult);
              } catch (error) {
                reject(error);
              }
            }),
            reject: (error) => settle(() => reject(error)),
          });
        })),
        () => Effect.sync(() => this.pending.get(id)?.reject(new RpcDisposed())),
      );
      return yield* Effect.tryPromise({
        try: () => {
          this.stdin.write(message, (err) => {
            if (err) this.pending.get(id)?.reject(new RpcStreamClosed({
              message: `stdin write failed for ${method}: ${err.message}`,
            }));
          });
          return response;
        },
        catch: (error) => error,
      });
    })).pipe(Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () => Effect.fail(new RpcTimedOut({ method, timeoutMs })),
    }));
    const request = runBoundary(Effect.result(program)).then((result) => {
      if (Result.isFailure(result)) throw requestError(result.failure);
      return result.success;
    });
    this.requestCompletions.add(request);
    const settled = () => { this.requestCompletions.delete(request); };
    void request.then(settled, settled);
    return request;
  }

  /** True once the output drain expired or the client was disposed: a projection still pending then publishes nothing. */
  get outputEnded(): boolean {
    return this.outputDrainExpired || this.detached;
  }

  /** Awaits notification projection before dispatching later wire messages. */
  setNotificationHandler(handler: (notification: unknown) => void | Promise<void>): void {
    this.notificationHandler = handler;
  }

  /**
   * Sends a JSON-RPC notification (fire-and-forget; no response expected).
   *
   * @param method - The RPC method name.
   * @param params - Optional parameters to include in the notification.
   */
  sendNotification(method: string, params?: unknown): void {
    if (this.disposed) {
      logger.warn("CodexRpcClient: sendNotification called on disposed client", { method });
      return;
    }

    const message = JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n";
    this.stdin.write(message, (err) => {
      if (err) logger.warn("CodexRpcClient: notification write failed", { method, error: err.message });
    });
  }

  /**
   * Sends a JSON-RPC response to a server-initiated request.
   *
   * @param id - The request ID from the server's original message.
   * @param result - The result payload to return.
   */
  async sendResponse(id: number, result: unknown): Promise<void> {
    if (this.disposed) {
      throw new CodexTransportError("Codex connection is closed");
    }
    const message = JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n";
    await new Promise<void>((resolve, reject) => {
      this.stdin.write(message, (error) => error ? reject(new CodexTransportError(error.message)) : resolve());
    });
  }

  /** Cancel a server request before interrupting its owning turn. */
  async sendRequestCancelled(id: number): Promise<void> {
    if (this.disposed) throw new CodexTransportError("Codex connection is closed");
    const message = JSON.stringify({ jsonrpc: "2.0", id,
      error: { code: -32800, message: "Questions cancelled" } }) + "\n";
    await new Promise<void>((resolve, reject) => {
      this.stdin.write(message, error => error ? reject(new CodexTransportError(error.message)) : resolve());
    });
  }

  /**
   * Stops dispatching stdout lines and stops reading the pipe, so the app-server blocks on its
   * own writes. Lines already read stay queued, in order, until {@link resumeReading}. Writes to
   * stdin continue, but responses to them arrive only after the lines read before them.
   */
  pauseReading(): void {
    if (this.readPaused || this.backpressureReleased) return;
    this.readPaused = true;
    this.stdout.pause();
  }

  /** Dispatches the lines held by {@link pauseReading}, then reads the pipe again unless paused anew. */
  resumeReading(): void {
    if (!this.readPaused) return;
    this.readPaused = false;
    this.dispatchUnprocessedLines();
    // A closed stdin or a request failure does not end stdout: what the pipe still holds is output.
    if (!this.readPaused && !this.pendingNotification) this.stdout.resume();
  }

  /** Dispatches held lines and reads the pipe freely from now on; later pauses do nothing. */
  releaseReading(): void {
    this.releaseBackpressure();
    if (!this.detached && !this.pendingNotification) this.stdout.resume();
  }

  /**
   * Reads everything the app-server wrote, for when its process is gone. Pausing stops applying,
   * held lines dispatch in order, and the pipe is read until it ends. Resolves after `timeoutMs`
   * anyway, because another process that inherited the pipe can hold it open indefinitely. Callers
   * share one wait, so the exit handler and a kill awaiting the same pipe end together.
   */
  readRemainingOutput(timeoutMs: number): Promise<void> {
    this.releaseBackpressure();
    this.outputDrain ??= new Promise<void>((resolve, reject) => {
      const drain = Effect.callback<void>((resume) => {
        let settled = false;
        const cleanup = () => {
          clearTimeout(timer);
          this.stdout.off("end", drainProjections);
          this.stdout.off("close", drainProjections);
          this.stopWaitingForOutputEnd = undefined;
        };
        const settle = () => {
          if (settled) return;
          settled = true;
          cleanup();
          // Settle in the stream event so process-exit classification keeps its ordering.
          resolve();
          resume(Effect.void);
        };
        const drainProjections = () => {
          this.stdout.off("end", drainProjections);
          this.stdout.off("close", drainProjections);
          this.stopWaitingForOutputEnd = undefined;
          // Effect request finalizers must finish before teardown classifies the process exit.
          void this.waitForNotifications()
            .then(() => Promise.allSettled([...this.requestCompletions]))
            .then(settle);
        };
        // One deadline covers the pipe and the projections it feeds, so a held pipe or a slow write cannot hold teardown.
        const timer = setTimeout(() => {
          logger.warn("CodexRpcClient: app-server output did not finish after exit", { timeoutMs });
          this.expireOutputDrain();
          settle();
        }, timeoutMs);
        if (this.detached || this.stdout.readableEnded || this.stdout.destroyed) {
          drainProjections();
        } else {
          this.stdout.once("end", drainProjections);
          this.stdout.once("close", drainProjections);
          this.stopWaitingForOutputEnd = drainProjections;
          if (!this.pendingNotification) this.stdout.resume();
        }
        return Effect.sync(cleanup);
      });
      void runBoundary(drain).then(resolve, reject);
    });
    return this.outputDrain;
  }

  private expireOutputDrain(): void {
    this.outputDrainExpired = true;
    this.unprocessedLines = [];
    this.stopWaitingForOutputEnd?.();
    // A process that inherited the pipe may still write; reading discards it instead of blocking that writer.
    if (!this.detached) this.stdout.resume();
  }

  /**
   * Disposes the client: dispatches the lines it already read, rejects the requests still pending,
   * and removes stream listeners. Output still in the pipe is not read, because the caller is
   * tearing the app-server down. After disposal, calling `sendRequest` throws immediately.
   */
  dispose(): void {
    this.releaseBackpressure();
    this.disposed = true;
    this.detached = true;
    this.stopWaitingForOutputEnd?.();

    this.rejectAll(new RpcDisposed());
    this.stdout.off("data", this.onData);
    this.stdout.off("close", this.onClose);
    this.stdout.off("end", this.onClose);
    this.stdout.off("error", this.onError);
    this.stdin.off("error", this.onStdinError);
    this.stdin.off("close", this.onStdinClose);
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /** Queues the lines that `chunk` completes, reading each character of the chunk once. */
  private frameLines(chunk: string): void {
    let lineStart = 0;
    let newline = chunk.indexOf("\n");
    while (newline !== -1) {
      this.partialLine.push(chunk.slice(lineStart, newline));
      this.unprocessedLines.push(this.partialLine.join(""));
      this.partialLine = [];
      lineStart = newline + 1;
      newline = chunk.indexOf("\n", lineStart);
    }
    if (lineStart < chunk.length) this.partialLine.push(chunk.slice(lineStart));
  }

  private releaseBackpressure(): void {
    this.backpressureReleased = true;
    this.readPaused = false;
    this.dispatchUnprocessedLines();
  }

  private dispatchUnprocessedLines(): void {
    // A listener may pause or resume while a line dispatches; only the outer loop drains.
    if (this.dispatchingLines || this.pendingNotification || this.outputDrainExpired) return;
    this.dispatchingLines = true;
    let next = 0;
    try {
      while (!this.readPaused && next < this.unprocessedLines.length) {
        const notification = this.processLine(this.unprocessedLines[next++]!);
        if (notification) {
          this.pendingNotification = notification.then(() => {
            this.pendingNotification = undefined;
            this.dispatchUnprocessedLines();
            if (!this.readPaused && !this.pendingNotification && !this.detached) this.stdout.resume();
            this.finishClosedOutput();
          }, (error: unknown) => {
            this.failProjection(error);
          });
          break;
        }
      }
    } finally {
      this.unprocessedLines = this.unprocessedLines.slice(next);
      this.dispatchingLines = false;
    }
  }

  private failProjection(error: unknown): void {
    this.pendingNotification = undefined;
    this.projectionFailed = true;
    this.unprocessedLines = [];
    this.disposed = true;
    this.rejectAll(error instanceof Error ? error : new CodexTransportError(String(error)));
    this.emit("error", error);
    this.stdout.resume();
  }

  /** Waits for already received notifications to finish their artifact writes. */
  async waitForNotifications(): Promise<void> {
    while (!this.outputDrainExpired && (this.pendingNotification || !this.readPaused && this.stdout.readableLength > 0
      && !this.projectionFailed && !this.stdout.destroyed && !this.detached)) {
      if (this.pendingNotification) await this.pendingNotification;
      else await new Promise<void>((resolve) => {
        const finish = () => {
          this.stdout.off("data", finish);
          this.stdout.off("close", finish);
          resolve();
        };
        this.stdout.once("data", finish);
        this.stdout.once("close", finish);
      });
    }
  }

  private finishClosedOutput(): void {
    if (!this.outputClosed || this.pendingNotification || this.unprocessedLines.length > 0) return;
    this.disposed = true;
    this.rejectAll(new RpcStreamClosed({ message: "Stream closed while waiting for response" }));
  }

  /** Parses and dispatches a single NDJSON line received from stdout. */
  private processLine(line: string): void | Promise<void> {
    const msg = this.parseMessage(line);
    if (!msg) return;

    const hasId = typeof msg["id"] === "number";
    const hasMethod = typeof msg["method"] === "string";

    if (hasId && !hasMethod) {
      this.resolvePendingResponse(msg, msg["id"] as number);
      return;
    }

    if (hasId && hasMethod) {
      // Server-initiated request (e.g. approval prompt)
      this.emit("serverRequest", msg);
      return;
    }

    if (hasMethod && !hasId) {
      // Server notification
      return this.dispatchNotification(msg);
    }

    logger.warn("CodexRpcClient: unrecognized message");
  }

  private dispatchNotification(message: Record<string, unknown>): void | Promise<void> {
    try {
      const projection = this.notificationHandler?.(message);
      if (projection instanceof Promise) {
        return projection.then(() => {
          if (!this.outputEnded) this.emit("notification", message);
        });
      }
    } catch (error: unknown) {
      this.failProjection(error);
      return;
    }
    this.emit("notification", message);
  }

  private parseMessage(line: string): Record<string, unknown> | undefined {
    const trimmed = line.trim();
    if (trimmed === "") return undefined;
    try {
      const value: unknown = JSON.parse(trimmed);
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        logger.warn("CodexRpcClient: malformed message envelope");
        return undefined;
      }
      return value as Record<string, unknown>;
    } catch {
      logger.warn("CodexRpcClient: malformed JSON line");
      return undefined;
    }
  }

  private resolvePendingResponse(msg: Record<string, unknown>, id: number): void {
    const entry = this.pending.get(id);
    if (!entry) {
      logger.warn("CodexRpcClient: received response for unknown id", { id });
      return;
    }
    const error = msg["error"] as { message?: string; code?: number | string; data?: unknown } | undefined;
    if (!error) {
      entry.resolve(msg["result"]);
      return;
    }
    entry.reject(new RpcRemoteError({ message: error.message ?? "RPC error", code: error.code, data: error.data }));
  }

  /** Rejects all pending requests with the given error and clears the map. */
  private rejectAll(err: unknown): void {
    for (const entry of this.pending.values()) {
      entry.reject(err);
    }
  }
}
