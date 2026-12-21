import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import { z } from "zod";
import { Context, Data, Effect, Fiber, Layer, Result, Semaphore, type Scope } from "effect";
import { runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import { killProcessTree } from "../../../runtime/process/containment/process-kill.js";
import type { GithubPullRequestCommandResult, GithubPullRequestCommandRunner } from "./github-pull-request-client.js";

type RunOptions = Parameters<GithubPullRequestCommandRunner["run"]>[1];
type ApiRequest = {
  host: string;
  url: string;
  method: string;
  headers: Headers;
  body?: string;
  include: boolean;
  cacheable: boolean;
};
type TokenState = {
  token?: string;
  expiresAt: number;
  retryAt: number;
  pending?: Promise<string | undefined>;
};
type CachedResponse = {
  status: number;
  headers: Headers;
  body: string;
  savedAt: number;
};
type Fetch = (url: string, init: RequestInit) => Promise<Response>;

function fieldValue(value: string, typed: boolean): unknown {
  if (!typed) {
    return value;
  }
  if (value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }
  if (value === "null") {
    return null;
  }
  if (/^-?\d+$/.test(value)) {
    return Number(value);
  }
  return value;
}

function addField(fields: Record<string, unknown>, expression: string, typed: boolean): boolean {
  const separator = expression.indexOf("=");
  if (separator < 1) {
    return false;
  }
  const name = expression.slice(0, separator);
  const raw = expression.slice(separator + 1);
  if (typed && raw.startsWith("@")) {
    return false;
  }
  const value = fieldValue(raw, typed);
  if (name.endsWith("[]")) {
    const key = name.slice(0, -2);
    if (key.includes("[") || key === "__proto__") {
      return false;
    }
    const previous = fields[key];
    fields[key] = Array.isArray(previous) ? [...previous, value] : [value];
  } else {
    if (name.includes("[") || name === "__proto__") {
      return false;
    }
    fields[name] = value;
  }
  return true;
}

type ApiArguments = {
  host: string;
  endpoint?: string;
  method?: string;
  include: boolean;
  input: boolean;
  fields: Record<string, unknown>;
  headers: Headers;
};

function applyFlag(parsed: ApiArguments, flag: string | undefined, value: string): boolean {
  switch (flag) {
    case "--hostname":
      parsed.host = value;
      return true;
    case "--method":
    case "-X":
      parsed.method = value.toUpperCase();
      return true;
    case "--input":
      parsed.input = value === "-";
      return parsed.input;
    case "-f":
    case "-F":
      return addField(parsed.fields, value, flag === "-F");
    case "-H": {
      const colon = value.indexOf(":");
      if (colon < 1) {
        return false;
      }
      parsed.headers.set(value.slice(0, colon).trim(), value.slice(colon + 1).trim());
      return true;
    }
    default:
      return false;
  }
}

function parseArguments(args: readonly string[]): ApiArguments | undefined {
  const parsed: ApiArguments = {
    host: "github.com",
    include: false,
    input: false,
    fields: {},
    headers: new Headers({ Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" }),
  };
  for (let index = 1; index < args.length; index++) {
    const arg = args[index];
    if (arg === "-i") {
      parsed.include = true;
      continue;
    }
    if (arg && !arg.startsWith("-")) {
      if (parsed.endpoint) {
        return undefined;
      }
      parsed.endpoint = arg;
      continue;
    }
    const value = args[++index];
    if (value === undefined || !applyFlag(parsed, arg, value)) {
      return undefined;
    }
  }
  return parsed;
}

function requestBody(parsed: ApiArguments, url: URL, method: string, stdin?: string): string | undefined {
  const { fields, input } = parsed;
  if (method === "GET" || input) {
    for (const [name, value] of Object.entries(fields)) {
      url.searchParams.append(name, String(value));
    }
    return input ? stdin : undefined;
  }
  if (parsed.endpoint === "graphql") {
    const { query, operationName, ...variables } = fields;
    return JSON.stringify({ query, ...(operationName === undefined ? {} : { operationName }), variables });
  }
  return Object.keys(fields).length ? JSON.stringify(fields) : undefined;
}

function apiUrl(host: string, endpoint?: string): URL | undefined {
  if (!endpoint || !/^[a-zA-Z0-9.-]+$/.test(host)) {
    return undefined;
  }
  // Absolute URLs and placeholder expansion retain gh's own semantics.
  if (/[:{}]/.test(endpoint) || endpoint.startsWith("//")) {
    return undefined;
  }
  const prefix = host === "github.com" ? "https://api.github.com" : `https://${host}/api`;
  if (endpoint === "graphql") {
    return new URL(`${prefix}/graphql`);
  }
  const restPrefix = host === "github.com" ? prefix : `${prefix}/v3`;
  return new URL(`${restPrefix}/${endpoint.replace(/^\//, "")}`);
}

function defaultMethod(parsed: ApiArguments): string {
  return parsed.input || Object.keys(parsed.fields).length ? "POST" : "GET";
}

function parseApi(args: readonly string[], stdin?: string): ApiRequest | undefined {
  if (args[0] !== "api") {
    return undefined;
  }
  const parsed = parseArguments(args);
  if (!parsed) {
    return undefined;
  }
  if (parsed.input && stdin === undefined) {
    return undefined;
  }
  const { host, headers, include } = parsed;
  const url = apiUrl(host, parsed.endpoint);
  if (!url) {
    return undefined;
  }
  const method = parsed.method ?? defaultMethod(parsed);
  const body = requestBody(parsed, url, method, stdin);
  if (body !== undefined) {
    headers.set("Content-Type", "application/json; charset=utf-8");
  }
  return {
    host,
    url: url.href,
    method,
    headers,
    body,
    include,
    cacheable: parsed.endpoint !== "graphql" && method === "GET",
  };
}

function waitFor<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(Object.assign(new Error("GitHub request cancelled"), { name: "AbortError" }));
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function readBody(response: Response, maxBuffer: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    return "";
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) {
        break;
      }
      size += next.value.byteLength;
      if (size > maxBuffer) {
        throw Object.assign(new Error("stdout maxBuffer length exceeded"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
      }
      chunks.push(next.value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    await reader.cancel();
  }
}

function formatResponse(response: CachedResponse, include: boolean): string {
  if (!include) {
    return response.body;
  }
  const statuses: Record<number, string> = {
    200: "OK",
    201: "Created",
    202: "Accepted",
    204: "No Content",
    401: "Unauthorized",
    403: "Forbidden",
    404: "Not Found",
    422: "Unprocessable Entity",
    429: "Too Many Requests",
    500: "Internal Server Error",
  };
  const headers = [...response.headers].map(([key, value]) => `${key}: ${value}`).join("\r\n");
  return `HTTP/2.0 ${response.status} ${statuses[response.status] ?? ""}\r\n${headers ? `${headers}\r\n` : ""}\r\n${response.body}`;
}

/**
 * Serves supported gh API calls over reused HTTPS connections with memory-only
 * credentials and a bounded conditional-response cache. Other calls retain gh semantics.
 */
class GithubDirectOperations implements GithubPullRequestCommandRunner {
  private readonly tokens = new Map<string, TokenState>();
  private readonly cache = new Map<string, CachedResponse>();
  private cacheBytes = 0;
  private cacheRevision = 0;
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly fallback: GithubPullRequestCommandRunner, private readonly fetcher: Fetch = fetch) {}

  /** Clear cached REST bodies under the affected pull request and issue endpoints. */
  invalidatePullRequestCache(owner: string, repository: string, number: number): void {
    this.cacheRevision += 1;
    const root = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}`.toLowerCase();
    const paths = [`${root}/pulls/${number}`, `${root}/issues/${number}`];
    for (const key of this.cache.keys()) {
      const normalizedKey = key.toLowerCase();
      const pullRequestRead = paths.some((path) => normalizedKey.includes(`${path}/`) || normalizedKey.includes(`${path}?`) || normalizedKey.includes(`${path}"`));
      if (pullRequestRead || normalizedKey.includes(`${root}/compare/`) || normalizedKey.includes(`${root}/commits/`)) {
        this.deleteResponse(key);
      }
    }
  }

  async run(args: readonly string[], options: RunOptions): Promise<GithubPullRequestCommandResult> {
    const request = parseApi(args, options.stdin);
    if (!request) {
      return this.fallback.run(args, options);
    }
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]);
    return waitFor(this.runApi(request, args, { ...options, signal }), signal);
  }

  private async token(host: string): Promise<string | undefined> {
    let state = this.tokens.get(host);
    if (!state) {
      state = { expiresAt: 0, retryAt: 0 };
      this.tokens.set(host, state);
    }
    if (state.pending) {
      return state.pending;
    }
    if (state.token && state.expiresAt > Date.now()) {
      return state.token;
    }
    if (state.retryAt > Date.now()) {
      return undefined;
    }
    state.pending = this.lookupToken(host, state);
    return state.pending;
  }

  private async lookupToken(host: string, current: TokenState): Promise<string | undefined> {
    try {
      const result = await this.fallback.run(["auth", "token", "--hostname", host], {
        signal: AbortSignal.timeout(10_000),
        timeoutMs: 10_000,
        maxBuffer: 64 * 1024,
      });
      const token = result.stdout.trim();
      current.token = token || undefined;
      current.expiresAt = Date.now() + 5 * 60_000;
      current.retryAt = token ? 0 : Date.now() + 60_000;
      return current.token;
    } catch {
      current.token = undefined;
      current.retryAt = Date.now() + 60_000;
      return undefined;
    } finally {
      current.pending = undefined;
    }
  }

  private invalidate(host: string, token: string): void {
    const state = this.tokens.get(host);
    if (state?.token === token) {
      state.token = undefined;
      state.expiresAt = 0;
      state.retryAt = 0;
    }
  }

  private async acquire(signal: AbortSignal): Promise<() => void> {
    if (this.active < 8) {
      this.active++;
    } else {
      let wake: () => void = () => undefined;
      const ready = new Promise<void>((resolve) => {
        wake = resolve;
        this.queue.push(wake);
      });
      try {
        await waitFor(ready, signal);
      } catch (error) {
        const index = this.queue.indexOf(wake);
        if (index >= 0) {
          this.queue.splice(index, 1);
        } else {
          this.release();
        }
        throw error;
      }
    }
    return () => this.release();
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) {
      next();
    } else {
      this.active--;
    }
  }

  private async runApi(request: ApiRequest, args: readonly string[], options: RunOptions): Promise<GithubPullRequestCommandResult> {
    const token = await waitFor(this.token(request.host), options.signal);
    if (!token) {
      return this.fallback.run(args, options);
    }
    let response = await this.send(request, token, options);
    let refreshed: string | undefined;
    if (response.status === 401) {
      this.invalidate(request.host, token);
      refreshed = await waitFor(this.token(request.host), options.signal);
      if (refreshed && refreshed !== token) {
        response = await this.send(request, refreshed, options);
      }
      if (response.status === 401 && refreshed) {
        this.invalidate(request.host, refreshed);
      }
    }
    const redact = (value: string) => {
      const safe = value.replaceAll(token, "[redacted]");
      return refreshed ? safe.replaceAll(refreshed, "[redacted]") : safe;
    };
    const stdout = redact(formatResponse(response, request.include));
    if (Buffer.byteLength(stdout) > options.maxBuffer) {
      throw Object.assign(new Error("stdout maxBuffer length exceeded"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
    }
    if (response.status >= 400) {
      const stderr = redact(`gh: ${response.body} (HTTP ${response.status})`);
      throw Object.assign(new Error(`GitHub request failed (HTTP ${response.status})`), { code: 1, stdout, stderr });
    }
    return { stdout, stderr: "" };
  }

  private async send(request: ApiRequest, token: string, options: RunOptions): Promise<CachedResponse> {
    const release = await this.acquire(options.signal);
    try {
      return await this.fetchResponse(request, token, options);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        throw error;
      }
      if (options.signal.aborted) {
        throw Object.assign(new Error("GitHub request cancelled"), { name: "AbortError" });
      }
      // Never propagate fetch diagnostics: a transport may include request credentials.
      throw new Error("GitHub request failed");
    } finally {
      release();
    }
  }

  private async fetchResponse(request: ApiRequest, token: string, options: RunOptions): Promise<CachedResponse> {
    const revision = this.cacheRevision;
    const identity = NodeCrypto.createHash("sha256").update(token).digest("hex");
    const key = JSON.stringify([request.host, identity, request.url, request.headers.get("Accept")]);
    const cached = request.cacheable ? this.cachedResponse(key) : undefined;
    const headers = new Headers(request.headers);
    headers.set("Authorization", `Bearer ${token}`);
    headers.set("User-Agent", "mcode");
    if (cached?.headers.has("etag")) {
      headers.set("If-None-Match", cached.headers.get("etag") ?? "");
    }
    // Refuse redirects so credentials cannot be forwarded to a different endpoint.
    const response = await this.fetcher(request.url, {
      method: request.method,
      headers,
      body: request.body,
      signal: options.signal,
      redirect: "error",
    });
    let result: CachedResponse;
    if (response.status === 304 && cached) {
      // Callers expect a complete response; 304 only confirms our stored body is current.
      const merged = new Headers(cached.headers);
      response.headers.forEach((value, name) => merged.set(name, value));
      result = { ...cached, status: 200, headers: merged };
    } else {
      result = {
        status: response.status,
        headers: response.headers,
        body: await waitFor(readBody(response, options.maxBuffer), options.signal),
        savedAt: Date.now(),
      };
    }
    if (request.cacheable && result.status === 200 && revision === this.cacheRevision) {
      this.saveResponse(key, result);
    }
    return result;
  }

  private cachedResponse(key: string): CachedResponse | undefined {
    const cached = this.cache.get(key);
    if (cached && Date.now() - cached.savedAt >= 60 * 60_000) {
      this.deleteResponse(key);
      return undefined;
    }
    if (cached) {
      this.cache.delete(key);
      this.cache.set(key, cached);
    }
    return cached;
  }

  private saveResponse(key: string, response: CachedResponse): void {
    this.deleteResponse(key);
    const bytes = Buffer.byteLength(response.body);
    if (bytes > 8 * 1024 * 1024) {
      return;
    }
    this.cache.set(key, response);
    this.cacheBytes += bytes;
    while (this.cache.size > 512 || this.cacheBytes > 64 * 1024 * 1024) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.deleteResponse(oldest);
    }
  }

  private deleteResponse(key: string): void {
    const cached = this.cache.get(key);
    if (cached) {
      this.cacheBytes -= Buffer.byteLength(cached.body);
      this.cache.delete(key);
    }
  }
}

const remoteFailureSchema = z.object({
  message: z.string(),
  code: z.union([z.string(), z.number()]).optional(),
  retryAfterSeconds: z.number().optional(),
  resetAt: z.string().optional(),
  outcome: z.enum(["definite", "unknown"]).optional(),
  failureKind: z.string().optional(),
});

/** Transport failure retaining the original CLI-compatible error and its metadata. */
export class GithubRemoteError extends Data.TaggedError("GithubRemoteError")<z.infer<typeof remoteFailureSchema> & {
  readonly cause: unknown;
}> {
  constructor({ cause }: { cause: unknown }) {
    const parsed = remoteFailureSchema.safeParse(cause);
    super({ cause, message: "GitHub request failed", ...(parsed.success ? parsed.data : {}) });
  }
}

type CommandOptions = Omit<RunOptions, "signal"> & { signal?: AbortSignal };

/** The server-owned GitHub transport, including credentials and child lifetimes. */
export class GithubRemote extends Context.Service<GithubRemote, {
  readonly run: (args: readonly string[], options: RunOptions) => Effect.Effect<GithubPullRequestCommandResult, GithubRemoteError>;
  readonly command: (args: readonly string[], options: CommandOptions) => Effect.Effect<GithubPullRequestCommandResult, GithubRemoteError>;
  readonly cancel: (repoPath: string | undefined, platform: HostRuntime["platform"]) => Effect.Effect<void, GithubRemoteError>;
  readonly invalidatePullRequestCache: (owner: string, repository: string, number: number) => void;
}>()("@mcode/server/GithubRemote") {}

/** Restore the exact Promise rejection before entering the server boundary runner. */
export async function runGithubRemote<A>(operation: Effect.Effect<A, GithubRemoteError>, runner?: BoundaryRunner<never>): Promise<A> {
  const result = await (runner?.run ?? runBoundary)(Effect.result(operation));
  if (Result.isFailure(result)) throw result.failure.cause;
  return result.success;
}

/** Construct one remote owner; a supplied scope also owns every in-flight operation. */
export function makeGithubRemote(scope?: Scope.Scope, fallback?: GithubPullRequestCommandRunner, fetcher?: Fetch): typeof GithubRemote.Service {
  const ghGate = Semaphore.makeUnsafe(3);
  const processes = new Set<{ child: NodeChildProcess.ChildProcess; repoPath: string; cancel: () => void }>();
  const normalizePath = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  let cancellationRevision = 0;
  const repositoryCancellationRevisions = new Map<string, number>();
  const cancelled = () => new GithubRemoteError({
    cause: Object.assign(new Error("GitHub request cancelled"), { name: "AbortError" }),
  });
  const own = <A, E>(operation: Effect.Effect<A, E>): Effect.Effect<A, E> => scope
    ? Effect.scoped(Effect.gen(function* () {
      const fiber = yield* Effect.acquireRelease(
        Effect.forkIn(operation, scope, { startImmediately: true }),
        Fiber.interrupt,
      );
      return yield* Fiber.join(fiber);
    }))
    : operation;
  const command = (args: readonly string[], options: CommandOptions, serviceOwned = false) => Effect.scoped(Effect.gen(function* () {
    let complete = false;
    let settle!: (result: Effect.Effect<GithubPullRequestCommandResult, GithubRemoteError>) => void;
    let completed: Effect.Effect<GithubPullRequestCommandResult, GithubRemoteError> | undefined;
    let tracked: { child: NodeChildProcess.ChildProcess; repoPath: string; cancel: () => void } | undefined;
    const finish = (result: Effect.Effect<GithubPullRequestCommandResult, GithubRemoteError>) => {
      if (complete) return;
      complete = true;
      if (tracked) processes.delete(tracked);
      completed = result;
      settle?.(result);
    };
    const child = yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          const process = NodeChildProcess.execFile("gh", [...args], {
            encoding: "utf8", windowsHide: true, timeout: options.timeoutMs,
            maxBuffer: options.maxBuffer, signal: options.signal, cwd: options.cwd,
          }, (error, stdout, stderr) => {
            finish(error
              ? Effect.fail(new GithubRemoteError({ cause: Object.assign(error, { stdout, stderr }) }))
              : Effect.succeed({ stdout, stderr: stderr ?? "" }));
          });
          if (serviceOwned && process && !complete) {
            tracked = { child: process, repoPath: normalizePath(options.cwd ?? ""), cancel: () => finish(Effect.fail(cancelled())) };
            processes.add(tracked);
          }
          return process;
        },
        catch: (cause) => new GithubRemoteError({ cause }),
      }),
      (process) => Effect.sync(() => {
        if (tracked) processes.delete(tracked);
        if (!complete) process?.kill();
      }),
    );
    if (options.stdin !== undefined) {
      child?.stdin?.on("error", () => undefined);
      child?.stdin?.end(options.stdin);
    }
    return yield* Effect.callback<GithubPullRequestCommandResult, GithubRemoteError>((resume) => {
      settle = resume;
      if (completed) resume(completed);
    });
  }));
  const direct = new GithubDirectOperations(fallback ?? {
    run: (args, options) => runGithubRemote(own(command(args, options))),
  }, fetcher);
  return {
    run: (args, options) => own(Effect.tryPromise({
      try: (signal) => direct.run(args, { ...options, signal: AbortSignal.any([options.signal, signal]) }),
      catch: (cause) => new GithubRemoteError({ cause }),
    })),
    command: (args, options) => {
      const revision = cancellationRevision;
      const repoPath = normalizePath(options.cwd ?? "");
      const repositoryRevision = repositoryCancellationRevisions.get(repoPath);
      return own(ghGate.withPermits(1)(Effect.suspend(() =>
        revision !== cancellationRevision || repositoryRevision !== repositoryCancellationRevisions.get(repoPath)
          ? Effect.fail(cancelled())
          : command(args, options, true),
      )));
    },
    cancel: (repoPath, platform) => Effect.tryPromise({
      try: async () => {
        if (repoPath === undefined) cancellationRevision++;
        else {
          const key = normalizePath(repoPath);
          repositoryCancellationRevisions.set(key, (repositoryCancellationRevisions.get(key) ?? 0) + 1);
        }
        const matches = [...processes].filter((entry) => repoPath === undefined || entry.repoPath === normalizePath(repoPath));
        await Promise.all(matches.map(async (entry) => {
          const pid = entry.child.pid;
          if (typeof pid === "number" && pid > 0) await killProcessTree(pid, { platform });
          entry.cancel();
        }));
      },
      catch: (cause) => new GithubRemoteError({ cause }),
    }),
    invalidatePullRequestCache: (owner, repository, number) => direct.invalidatePullRequestCache(owner, repository, number),
  };
}

/** Acquire the GitHub owner in the server runtime's scope. */
export const GithubRemoteLive = Layer.effect(GithubRemote)(Effect.gen(function* () {
  return makeGithubRemote(yield* Effect.scope);
}));

/** Adapt the scoped remote owner to the existing injectable Promise command contract. */
export function githubRemoteRunner(remote: typeof GithubRemote.Service, runner?: BoundaryRunner<never>): GithubPullRequestCommandRunner {
  return {
    run: (args, options) => runGithubRemote(remote.run(args, options), runner),
    invalidatePullRequestCache: remote.invalidatePullRequestCache,
  };
}

/** Promise facade retaining the direct transport's existing constructor. */
export class GithubDirectRunner implements GithubPullRequestCommandRunner {
  private readonly runner: GithubPullRequestCommandRunner;
  constructor(fallback: GithubPullRequestCommandRunner, fetcher: Fetch = fetch) {
    this.runner = githubRemoteRunner(makeGithubRemote(undefined, fallback, fetcher));
  }
  /** Execute a supported HTTP request or preserve the gh fallback. */
  run(args: readonly string[], options: RunOptions): Promise<GithubPullRequestCommandResult> {
    return this.runner.run(args, options);
  }
  /** Invalidate conditional bodies after a pull request changes. */
  invalidatePullRequestCache(owner: string, repository: string, number: number): void {
    this.runner.invalidatePullRequestCache?.(owner, repository, number);
  }
}
