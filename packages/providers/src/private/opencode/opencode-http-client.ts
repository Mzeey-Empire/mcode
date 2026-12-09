import type { ProviderModelInfo } from "@mcode/contracts/providers/models";
import { runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Data, Effect, type Scope } from "effect";

class OpenCodeHttpFailed extends Data.TaggedError("OpenCodeHttpFailed")<{
  readonly status: number | undefined;
  readonly cause: unknown;
}> {}

function httpOperation<A>(operation: () => Promise<A>, status?: number): Effect.Effect<A, OpenCodeHttpFailed> {
  return Effect.tryPromise({ try: operation, catch: (cause) => new OpenCodeHttpFailed({ status, cause }) });
}

function requestDeadline(signal?: AbortSignal, timeout?: { ms: number; message: string }): Effect.Effect<never, OpenCodeHttpFailed> {
  return Effect.callback((resume) => {
    const fail = (cause: unknown) => resume(Effect.fail(new OpenCodeHttpFailed({ status: undefined, cause })));
    const abort = () => fail(signal?.reason ?? new DOMException("aborted", "AbortError"));
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    const timer = timeout ? setTimeout(() => fail(new Error(timeout.message)), timeout.ms) : undefined;
    timer?.unref?.();
    return Effect.sync(() => {
      signal?.removeEventListener("abort", abort);
      if (timer !== undefined) clearTimeout(timer);
    });
  });
}

function responseReader(res: Response) {
  return Effect.acquireRelease(Effect.sync(() => res.body?.getReader()), (reader) => Effect.promise(async () => {
    if (!reader) return;
    try {
      await reader.cancel();
    } catch {
      // An aborted fetch can already have errored the stream; still release its lock.
    } finally {
      reader.releaseLock();
    }
  }));
}

function responseJson(res: Response): Effect.Effect<unknown, OpenCodeHttpFailed> {
  return Effect.scoped(Effect.gen(function* () {
    const reader = yield* responseReader(res);
    if (!reader) return yield* httpOperation(() => res.json(), res.status);
    const decoder = new TextDecoder();
    let text = "";
    for (;;) {
      const { done, value } = yield* httpOperation(() => reader.read(), res.status);
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return yield* Effect.try({ try: (): unknown => JSON.parse(text), catch: (cause) => new OpenCodeHttpFailed({ status: res.status, cause }) });
  }));
}

/** Upstream API generation that owns an ask and its reply endpoint. */
export type OpenCodeRequestVersion = "legacy" | "v2";

/** Cancellation options for one OpenCode request owned by a running turn. */
export interface OpenCodeRequestOptions {
  signal?: AbortSignal;
}

/** Cancellation and timeout options for one OpenCode status read. */
export interface OpenCodeStatusRequestOptions extends OpenCodeRequestOptions {
  timeoutMs?: number;
}

/** Upstream reported that the session owning a reply no longer exists. */
export class OpenCodeReplySessionNotFoundError extends Error {
  constructor() {
    super("OpenCode reply failed because its session no longer exists");
    this.name = "OpenCodeReplySessionNotFoundError";
  }
}

/**
 * One `serve` instance plus the project directory a request acts in. A single
 * serve process hosts many directories and routes each request by its
 * `directory` query; without it, sessions land in the server's own cwd.
 */
export type OpenCodeEndpoint = Readonly<{ baseUrl: string; directory: string }>;

/** Narrow HTTP surface the OpenCode provider needs from one `serve` directory. */
export interface OpenCodeHttpClient {
  createSession(endpoint: OpenCodeEndpoint, title?: string): Promise<{ id: string }>;
  promptAsync(endpoint: OpenCodeEndpoint, sessionId: string, body: Record<string, unknown>): Promise<void>;
  abortSession(endpoint: OpenCodeEndpoint, sessionId: string): Promise<void>;
  /**
   * Relay one user decision to a pending permission request.
   * `once` approves a single run, `always` approves for the session,
   * `reject` denies it. Only a typed PermissionNotFound 404 means upstream
   * already consumed the request; a missing session remains visible.
   */
  replyPermission(
    endpoint: OpenCodeEndpoint,
    sessionId: string,
    permissionId: string,
    response: "once" | "always" | "reject",
    version: OpenCodeRequestVersion,
    options?: OpenCodeRequestOptions,
  ): Promise<void>;
  /**
   * Answer a pending question request with one label selection per question.
   * Only a typed QuestionNotFound 404 means upstream already consumed it.
   */
  replyQuestion(
    endpoint: OpenCodeEndpoint,
    sessionId: string,
    requestId: string,
    answers: string[][],
    version: OpenCodeRequestVersion,
    options?: OpenCodeRequestOptions,
  ): Promise<void>;
  /** Dismiss a pending question request. Only QuestionNotFound is idempotent. */
  rejectQuestion(
    endpoint: OpenCodeEndpoint,
    sessionId: string,
    requestId: string,
    version: OpenCodeRequestVersion,
    options?: OpenCodeRequestOptions,
  ): Promise<void>;
  /**
   * Read live session status for every session on one `serve` instance.
   * Used to confirm an idle event before settling the turn: upstream emits
   * `session.idle` between steps of a multi-step turn, so the first idle is
   * never terminal proof on its own.
   */
  getSessionStatus(endpoint: OpenCodeEndpoint, options?: OpenCodeStatusRequestOptions): Promise<Record<string, { type: string }>>;
  listModels(endpoint: OpenCodeEndpoint): Promise<ProviderModelInfo[]>;
  subscribeEvents(endpoint: OpenCodeEndpoint, signal: AbortSignal, onEnvelope: (envelope: unknown) => void,
    waitForCapacity: () => Promise<void>): Promise<void>;
  /**
   * Read one bounded page of upstream session history. The limit is always
   * sent and clamped; there is no unbounded full-history fetch.
   */
  listSessionMessages(
    endpoint: OpenCodeEndpoint,
    sessionId: string,
    options?: { limit?: number; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<unknown[]>;
}

/** Default page size for upstream history reads. */
export const OPENCODE_HISTORY_DEFAULT_LIMIT = 50;
/** Largest single upstream history page; keeps heavy sessions fast. */
export const OPENCODE_HISTORY_MAX_LIMIT = 200;
/** Longest wait for one upstream history page before the turn errors visibly. */
export const OPENCODE_HISTORY_TIMEOUT_MS = 10_000;
/** Longest one OpenCode status request can hold idle confirmation. */
export const OPENCODE_STATUS_TIMEOUT_MS = 10_000;

const MAX_SSE_BUFFER_BYTES = 262_144;
const MAX_STATUS_SESSIONS = 256;
const MAX_STATUS_SESSION_ID_CHARS = 512;
const MAX_STATUS_TYPE_CHARS = 64;
const OVERSIZED_SSE_ENVELOPE = { type: "mcode.adapter.oversized-sse-frame", properties: {} };
const MALFORMED_SSE_ENVELOPE = { type: "mcode.adapter.malformed-sse-frame", properties: {} };

/**
 * Build one request URL. Every request carries the endpoint directory as a
 * query parameter: the `x-opencode-directory` header cannot carry non-Latin-1
 * paths, and percent-encoding keeps spaces and non-ASCII unambiguous.
 */
function endpointUrl(endpoint: OpenCodeEndpoint, path: string, query: Readonly<Record<string, string>> = {}): string {
  const params = [...Object.entries(query), ["directory", endpoint.directory]]
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
  return `${endpoint.baseUrl}${path}?${params}`;
}

function checkStatus(res: Response, what: string): void {
  if (res.ok) return;
  throw new Error(`OpenCode ${what} failed with HTTP ${res.status}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Clamp a requested history page to one bounded page; never unbounded. */
function clampHistoryLimit(limit: number | undefined): number {
  if (!Number.isFinite(limit)) return OPENCODE_HISTORY_DEFAULT_LIMIT;
  return Math.max(1, Math.min(OPENCODE_HISTORY_MAX_LIMIT, Math.floor(limit as number)));
}

function boundedStatusTimeout(timeoutMs: number | undefined): number {
  if (!Number.isFinite(timeoutMs)) return OPENCODE_STATUS_TIMEOUT_MS;
  return Math.max(1, Math.min(OPENCODE_STATUS_TIMEOUT_MS, Math.floor(timeoutMs as number)));
}

function consumeReplyNotFound(res: Response, expectedTag: string, what: string): Effect.Effect<void, OpenCodeHttpFailed> {
  return Effect.gen(function* () {
    if (res.status !== 404) return yield* httpOperation(async () => checkStatus(res, what), res.status);
    const body = yield* responseJson(res).pipe(Effect.catchTag("OpenCodeHttpFailed", () => Effect.succeed(undefined)));
    return yield* httpOperation(async () => {
      if (isRecord(body) && body._tag === expectedTag) return;
      if (isRecord(body) && body._tag === "SessionNotFoundError") throw new OpenCodeReplySessionNotFoundError();
      checkStatus(res, what);
    }, res.status);
  });
}

function boundedStatusType(sessionId: string, status: unknown): { type: string } | undefined {
  if (sessionId.length === 0 || sessionId.length > MAX_STATUS_SESSION_ID_CHARS || !isRecord(status)) return undefined;
  const type = status.type;
  if (typeof type !== "string" || type.length === 0 || type.length > MAX_STATUS_TYPE_CHARS) return undefined;
  return { type };
}

function boundedSessionStatuses(data: unknown): Record<string, { type: string }> {
  if (!isRecord(data)) throw new Error("OpenCode session status returned a malformed payload");
  const out: Record<string, { type: string }> = Object.create(null);
  let examined = 0;
  for (const sessionId in data) {
    if (!Object.prototype.hasOwnProperty.call(data, sessionId)) continue;
    if (examined >= MAX_STATUS_SESSIONS) break;
    examined += 1;
    const status = boundedStatusType(sessionId, data[sessionId]);
    if (status) out[sessionId] = status;
  }
  return out;
}

function emitSseBlock(block: string, onEnvelope: (envelope: unknown) => void): void {
  for (const line of block.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    emitSseDataLine(trimmed, onEnvelope);
  }
}

function emitSseDataLine(trimmed: string, onEnvelope: (envelope: unknown) => void): void {
  const payload = trimmed.slice(5).trim();
  if (!payload) return;
  try {
    onEnvelope(JSON.parse(payload));
  } catch {
    onEnvelope(MALFORMED_SSE_ENVELOPE);
  }
}

function sseFrameBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  if (left.byteLength === 0) return right;
  const frame = new Uint8Array(left.byteLength + right.byteLength);
  frame.set(left);
  frame.set(right, left.byteLength);
  return frame;
}

function nextSseDelimiter(bytes: Uint8Array, offset: number): number {
  for (let index = offset; index + 1 < bytes.byteLength; index += 1) {
    if (bytes[index] === 10 && bytes[index + 1] === 10) return index;
  }
  return -1;
}

function hasSseDelimiterAcrossBoundary(incomplete: Uint8Array, value: Uint8Array): boolean {
  return incomplete.byteLength > 0 && incomplete[incomplete.byteLength - 1] === 10 && value[0] === 10;
}

function emitSseFrame(
  bytes: Uint8Array,
  decoder: InstanceType<typeof TextDecoder>,
  onEnvelope: (envelope: unknown) => void,
): boolean {
  if (bytes.byteLength > MAX_SSE_BUFFER_BYTES) {
    onEnvelope(OVERSIZED_SSE_ENVELOPE);
    return false;
  }
  emitSseBlock(decoder.decode(bytes), onEnvelope);
  return true;
}

function drainSseStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onEnvelope: (envelope: unknown) => void,
  waitForCapacity: () => Promise<void>,
): Effect.Effect<void, OpenCodeHttpFailed> {
  return Effect.gen(function* () {
    const decoder = new TextDecoder();
    let incomplete: Uint8Array<ArrayBufferLike> = new Uint8Array();
    for (;;) {
      yield* httpOperation(waitForCapacity);
      const { done, value } = yield* httpOperation(() => reader.read());
      if (done) return;
      let offset = 0;
      if (hasSseDelimiterAcrossBoundary(incomplete, value)) {
        if (!emitSseFrame(incomplete.subarray(0, incomplete.byteLength - 1), decoder, onEnvelope)) {
          return;
        }
        incomplete = new Uint8Array();
        offset = 1;
      }
      for (;;) {
        const delimiter = nextSseDelimiter(value, offset);
        if (delimiter === -1) break;
        if (incomplete.byteLength + delimiter - offset > MAX_SSE_BUFFER_BYTES) {
          onEnvelope(OVERSIZED_SSE_ENVELOPE);
          return;
        }
        const frame = sseFrameBytes(incomplete, value.subarray(offset, delimiter));
        incomplete = new Uint8Array();
        if (!emitSseFrame(frame, decoder, onEnvelope)) {
          return;
        }
        offset = delimiter + 2;
      }
      const remainder = value.subarray(offset);
      if (incomplete.byteLength + remainder.byteLength > MAX_SSE_BUFFER_BYTES) {
        onEnvelope(OVERSIZED_SSE_ENVELOPE);
        return;
      }
      incomplete = sseFrameBytes(incomplete, remainder);
    }
  });
}

/** Binds finite requests and SSE reader lifetimes to the provider's owning runner. */
export function makeOpenCodeHttpClient(runner: Pick<BoundaryRunner<never>, "run"> = { run: runBoundary }): OpenCodeHttpClient {
  async function request<A>(
    url: string,
    init: RequestInit,
    consume: (response: Response) => Effect.Effect<A, OpenCodeHttpFailed, Scope.Scope>,
    signal?: AbortSignal,
    timeout?: { ms: number; message: string },
  ): Promise<A> {
    const operation = Effect.scoped(Effect.gen(function* () {
      const controller = yield* Effect.acquireRelease(Effect.sync(() => new AbortController()),
        (controller) => Effect.sync(() => controller.abort()));
      if (signal?.aborted) return yield* Effect.fail(new OpenCodeHttpFailed({ status: undefined, cause: signal.reason }));
      const response = Effect.scoped(Effect.gen(function* () {
        const res = yield* Effect.acquireRelease(httpOperation(() => fetch(url, { ...init, signal: controller.signal })),
          (res) => Effect.promise(async () => {
            if (res.body && !res.bodyUsed && !res.body.locked) await res.body.cancel();
          }), { interruptible: true });
        return yield* consume(res);
      }));
      return yield* Effect.raceFirst(response, requestDeadline(signal, timeout));
    }));
    const result = await runner.run(operation.pipe(Effect.match({
      onSuccess: (value) => ({ ok: true, value } as const),
      onFailure: ({ cause }) => ({ ok: false, cause } as const),
    })));
    if (!result.ok) throw result.cause;
    return result.value;
  }

  return {
    async createSession(endpoint, title) {
      return request(endpointUrl(endpoint, "/session"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(title ? { title } : {}),
      }, (res) => Effect.gen(function* () {
        yield* httpOperation(async () => checkStatus(res, "create session"), res.status);
        const data = yield* responseJson(res);
        return yield* httpOperation(async () => {
          if (!isRecord(data) || typeof data.id !== "string") throw new Error("OpenCode create session returned no id");
          return { id: data.id };
        }, res.status);
      }));
    },

    async promptAsync(endpoint, sessionId, body) {
      return request(endpointUrl(endpoint, `/session/${encodeURIComponent(sessionId)}/prompt_async`), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }, (res) => httpOperation(async () => {
        if (res.status !== 204 && !res.ok) throw new Error(`OpenCode prompt_async failed with HTTP ${res.status}`);
      }, res.status));
    },

    async abortSession(endpoint, sessionId) {
      return request(endpointUrl(endpoint, `/session/${encodeURIComponent(sessionId)}/abort`), { method: "POST" },
        (res) => httpOperation(async () => {
          if (!res.ok && res.status !== 404) throw new Error(`OpenCode abort failed with HTTP ${res.status}`);
        }, res.status));
    },

    async replyPermission(endpoint, sessionId, permissionId, response, version, options) {
      const path = version === "v2"
        ? `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(permissionId)}/reply`
        : `/session/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(permissionId)}`;
      return request(
        endpointUrl(endpoint, path),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(version === "v2" ? { reply: response } : { response }),
        },
        (res) => consumeReplyNotFound(res, "PermissionNotFoundError", "reply permission"), options?.signal,
      );
    },

    async replyQuestion(endpoint, sessionId, requestId, answers, version, options) {
      const path = version === "v2"
        ? `/api/session/${encodeURIComponent(sessionId)}/question/${encodeURIComponent(requestId)}/reply`
        : `/question/${encodeURIComponent(requestId)}/reply`;
      return request(endpointUrl(endpoint, path), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ answers }),
      }, (res) => consumeReplyNotFound(res, "QuestionNotFoundError", "reply question"), options?.signal);
    },

    async rejectQuestion(endpoint, sessionId, requestId, version, options) {
      const path = version === "v2"
        ? `/api/session/${encodeURIComponent(sessionId)}/question/${encodeURIComponent(requestId)}/reject`
        : `/question/${encodeURIComponent(requestId)}/reject`;
      return request(endpointUrl(endpoint, path), { method: "POST" },
        (res) => consumeReplyNotFound(res, "QuestionNotFoundError", "reject question"), options?.signal);
    },

    async getSessionStatus(endpoint, options) {
      return request(endpointUrl(endpoint, "/session/status"), {}, (res) => Effect.gen(function* () {
        yield* httpOperation(async () => checkStatus(res, "read session status"), res.status);
        return boundedSessionStatuses(yield* responseJson(res));
      }), options?.signal, { ms: boundedStatusTimeout(options?.timeoutMs), message: "OpenCode session status timed out" });
    },

    async listModels(endpoint) {
      return request(endpointUrl(endpoint, "/config/providers"), {}, (res) => Effect.gen(function* () {
        yield* httpOperation(async () => checkStatus(res, "list providers"), res.status);
        const data = (yield* responseJson(res)) as {
          providers?: Array<{ id: string; name: string; models?: Record<string, { id?: string; name?: string; limit?: { context?: number } }> }>;
        };
        const out: ProviderModelInfo[] = [];
        for (const provider of data.providers ?? []) {
          for (const [modelKey, model] of Object.entries(provider.models ?? {})) {
            const id = `${provider.id}/${model.id ?? modelKey}`;
            out.push({
              id,
              name: model.name ?? modelKey,
              group: provider.name,
              contextWindow: model.limit?.context,
            });
          }
        }
        return out;
      }));
    },

    async subscribeEvents(endpoint, signal, onEnvelope, waitForCapacity) {
      return request(endpointUrl(endpoint, "/event"), {
        headers: { accept: "text/event-stream" },
      }, (res) => Effect.gen(function* () {
        yield* httpOperation(async () => checkStatus(res, "subscribe events"), res.status);
        const reader = yield* responseReader(res);
        if (reader) yield* drainSseStream(reader, onEnvelope, waitForCapacity);
      }), signal);
    },

    async listSessionMessages(endpoint, sessionId, options) {
      const limit = clampHistoryLimit(options?.limit);
      const timeoutMs = options?.timeoutMs ?? OPENCODE_HISTORY_TIMEOUT_MS;
      const url = endpointUrl(endpoint, `/session/${encodeURIComponent(sessionId)}/message`, { limit: String(limit) });
      return request(url, {}, (res) => Effect.gen(function* () {
        yield* httpOperation(async () => {
          if (res.status === 404) throw new Error(`OpenCode session history failed with HTTP 404 for ${sessionId}`);
          if (!res.ok) throw new Error(`OpenCode session history failed with HTTP ${res.status}`);
        }, res.status);
        const data = yield* responseJson(res);
        return yield* httpOperation(async () => {
          if (!Array.isArray(data)) throw new Error("OpenCode session history returned a malformed payload");
          return data;
        }, res.status);
      }), options?.signal, { ms: timeoutMs, message: "OpenCode session history timed out" });
    },
  };
}

/** Default fetch-based client over the `opencode serve` REST + SSE surface. */
export const defaultOpenCodeHttpClient: OpenCodeHttpClient = makeOpenCodeHttpClient();
