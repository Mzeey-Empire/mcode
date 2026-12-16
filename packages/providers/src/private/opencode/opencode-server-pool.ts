import * as NodeChildProcess from "node:child_process";
import * as NodeNet from "node:net";
import { logger } from "@mcode/shared";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Cause, Data, Effect, Exit, Fiber, Scope } from "effect";
import type { OpenCodeLifecyclePort } from "../../opencode-lifecycle.js";

/** Isolation boundary: never share a server across working directories. */
export type OpenCodePoolKey = Readonly<{ binaryPath: string; cwd: string; hostname: string }>;

/** Stable text form of a pool key for map lookups. */
export function openCodePoolKeyText(key: OpenCodePoolKey): string {
  return `${key.binaryPath}\u0000${key.cwd}\u0000${key.hostname}`;
}

/** One pooled `serve` child with its reference count and liveness. */
export interface OpenCodePoolEntry {
  key: OpenCodePoolKey;
  port: number;
  baseUrl: string;
  pid: number | null;
  refs: number;
  lastUsedAt: number;
  ready: boolean;
}

/** Minimal child-process surface the pool needs for exit watching and kills. */
export interface OpenCodePoolProcess {
  pid?: number;
  on(event: "exit", listener: (code: number | null, signal: string | null) => void): void;
  on(event: "error", listener: (error: Error) => void): void;
  off(event: "exit", listener: (code: number | null, signal: string | null) => void): void;
  off(event: "error", listener: (error: Error) => void): void;
  kill(signal?: number | NodeJS.Signals): boolean;
}

interface OpenCodeProcessScopeResult {
  readonly ok: boolean;
  readonly error?: string;
}

/** Host-owned containment for a pooled OpenCode server and its descendants. */
export interface OpenCodeProcessScope {
  readonly ready: boolean;
  assign(pid: number): OpenCodeProcessScopeResult;
  reconcile(pid: number): Promise<OpenCodeProcessScopeResult>;
  terminate(exitCode?: number): OpenCodeProcessScopeResult;
  waitForEmpty(timeoutMs: number): Promise<OpenCodeProcessScopeResult>;
  close(): void;
}

export interface OpenCodePoolDeps {
  spawn(binaryPath: string, args: string[], cwd: string, env: Record<string, string>): OpenCodePoolProcess;
  waitForHealth(baseUrl: string, timeoutMs: number, signal: AbortSignal): Promise<void>;
  terminateTree(pid: number): Promise<void>;
  findFreePort(hostname: string, signal?: AbortSignal): Promise<number>;
  now(): number;
  env(): Record<string, string>;
  createScope?(): OpenCodeProcessScope | null;
  waitForPortClosed?(hostname: string, port: number): Promise<void>;
  lifecycle?: OpenCodeLifecyclePort;
}

interface OwnedServer {
  readonly entry: OpenCodePoolEntry;
  readonly child: OpenCodePoolProcess;
  readonly scope: OpenCodeProcessScope | null;
  readonly effectScope: Scope.Closeable;
}

class OpenCodeServeFailed extends Data.TaggedError("OpenCodeServeFailed")<{ readonly cause: unknown }> {}

function serveOperation<A>(operation: (signal: AbortSignal) => Promise<A>): Effect.Effect<A, OpenCodeServeFailed> {
  return Effect.tryPromise({ try: operation, catch: (cause) => new OpenCodeServeFailed({ cause }) });
}

async function runServeOperation<A>(operation: Effect.Effect<A, OpenCodeServeFailed>): Promise<A> {
  const result = await runBoundary(operation.pipe(Effect.match({
    onSuccess: (value) => ({ ok: true, value } as const),
    onFailure: ({ cause }) => ({ ok: false, cause } as const),
  })));
  if (!result.ok) throw result.cause;
  return result.value;
}

function nodeDelay(delay: number): Effect.Effect<void> {
  // Keep Node timers: provider tests advance them with Vitest's fake clock.
  return Effect.scoped(Effect.gen(function* () {
    const wait = yield* Effect.acquireRelease(Effect.sync(() => {
      let timer: ReturnType<typeof setTimeout>;
      const done = new Promise<void>((resolve) => { timer = setTimeout(resolve, delay); });
      return { done, cancel: () => clearTimeout(timer) };
    }), (wait) => Effect.sync(wait.cancel));
    yield* Effect.promise(() => wait.done);
  }));
}

function untilAborted(signal: AbortSignal): Effect.Effect<never, OpenCodeServeFailed> {
  return Effect.callback((resume) => {
    const abort = () => resume(Effect.fail(new OpenCodeServeFailed({ cause: new Error("OpenCode serve startup aborted") })));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    return Effect.sync(() => signal.removeEventListener("abort", abort));
  });
}

/** Idle time after the last release before an unreferenced server is closed. */
export const OPENCODE_POOL_IDLE_TTL_MS = 5 * 60 * 1_000;
/** Longest wait for a fresh serve to answer health before startup fails. */
export const OPENCODE_POOL_READY_TIMEOUT_MS = 20_000;
const OPENCODE_POOL_CLOSE_TIMEOUT_MS = 5_000;

async function defaultWaitForPortClosed(hostname: string, port: number): Promise<void> {
  const host = hostname === "0.0.0.0" ? "127.0.0.1" : hostname;
  const deadline = Date.now() + OPENCODE_POOL_CLOSE_TIMEOUT_MS;
  do {
    const closed = await runServeOperation(Effect.scoped(Effect.gen(function* () {
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => NodeNet.createConnection({ host, port })),
        (socket) => Effect.sync(() => { socket.removeAllListeners(); socket.destroy(); }),
      );
      return yield* Effect.callback<boolean, OpenCodeServeFailed>((resume) => {
        socket.setTimeout(250);
        socket.once("connect", () => resume(Effect.succeed(false)));
        socket.once("error", (cause: NodeJS.ErrnoException) => resume(cause.code === "ECONNREFUSED"
          ? Effect.succeed(true) : Effect.fail(new OpenCodeServeFailed({ cause }))));
        socket.once("timeout", () => resume(Effect.fail(new OpenCodeServeFailed({
          cause: new Error(`Timed out checking OpenCode serve port ${port}`),
        }))));
      });
    })));
    if (closed) return;
    await runBoundary(nodeDelay(50));
  } while (Date.now() < deadline);
  throw new Error(`OpenCode serve port ${port} remained open after termination`);
}

async function defaultWaitForHealth(baseUrl: string, timeoutMs: number, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let delay = 100;
  for (;;) {
    if (signal.aborted) throw new Error("OpenCode serve startup aborted");
    try {
      const res = await fetch(`${baseUrl}/global/health`, { signal });
      if (res.ok) return;
    } catch {
      if (signal.aborted) throw new Error("OpenCode serve startup aborted");
      // Not ready yet; keep polling below the deadline.
    }
    if (Date.now() >= deadline) throw new Error(`OpenCode serve did not become ready at ${baseUrl}`);
    await runServeOperation(Effect.raceFirst(nodeDelay(delay), untilAborted(signal)));
    delay = Math.min(delay * 2, 1_000);
  }
}

async function defaultFindFreePort(hostname: string, signal?: AbortSignal): Promise<number> {
  const host = hostname === "0.0.0.0" ? "127.0.0.1" : hostname;
  const allocation = Effect.scoped(Effect.gen(function* () {
    const { server, controller } = yield* Effect.acquireRelease(Effect.sync(() => ({
      server: NodeNet.createServer(), controller: new AbortController(),
    })), ({ server, controller }) => Effect.promise(async () => {
      try {
        if (server.listening) await new Promise<void>((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
        });
      } finally {
        controller.abort();
        server.removeAllListeners();
      }
    }));
    return yield* Effect.callback<number, OpenCodeServeFailed>((resume) => {
      server.once("error", (cause) => resume(Effect.fail(new OpenCodeServeFailed({ cause }))));
      server.listen({ port: 0, host, signal: controller.signal }, () => {
        const address = server.address();
        resume(Effect.succeed(typeof address === "object" && address ? address.port : 0));
      });
    });
  }));
  return runServeOperation(signal ? Effect.raceFirst(allocation, untilAborted(signal)) : allocation);
}

/**
 * Pools one `opencode serve` child per binary, working directory, and
 * hostname. Tracks reference counts, closes idle entries after the TTL,
 * watches for unexpected exits, and proves process-tree termination on close.
 */
export class OpenCodeServerPool {
  private readonly servers = new Map<string, OwnedServer>();
  private readonly pending = new Map<string, Promise<OpenCodePoolEntry>>();
  private readonly starting = new Map<string, Scope.Closeable>();
  private readonly closing = new Map<string, Promise<void>>();
  private evictionScope: Scope.Closeable | null = null;
  private readonly effectScope: Scope.Closeable;
  private readonly effectRunner: BoundaryRunner<never>;
  private stopping = false;
  private shutdownPromise: Promise<void> | null = null;

  constructor(private readonly deps: OpenCodePoolDeps) {
    this.effectScope = deps.lifecycle ? Scope.forkUnsafe(deps.lifecycle.scope) : Scope.makeUnsafe();
    this.effectRunner = deps.lifecycle?.runner ?? { run: runBoundary, start: startBoundary };
    deps.lifecycle?.own(() => this.shutdown());
  }

  static withDefaults(deps: Pick<OpenCodePoolDeps, "terminateTree"> & { platform: string } & Partial<Omit<OpenCodePoolDeps, "terminateTree">>): OpenCodeServerPool {
    const { platform, ...rest } = deps;
    return new OpenCodeServerPool({
      spawn: (binaryPath, args, cwd, env) => NodeChildProcess.spawn(binaryPath, args, {
        cwd,
        env: { ...env },
        stdio: "ignore",
        windowsHide: true,
        // On Windows the executable is a `.cmd` shim; only a shell resolves it.
        ...(platform === "win32" ? { shell: true } : {}),
      }),
      waitForHealth: defaultWaitForHealth,
      findFreePort: defaultFindFreePort,
      waitForPortClosed: defaultWaitForPortClosed,
      now: () => Date.now(),
      env: () => ({ ...process.env }) as Record<string, string>,
      ...rest,
    });
  }

  get size(): number {
    return this.servers.size;
  }

  entryFor(key: OpenCodePoolKey): OpenCodePoolEntry | undefined {
    return this.servers.get(openCodePoolKeyText(key))?.entry;
  }

  /** Acquire (or spawn) the server for one working directory. Shares across threads. */
  async acquire(key: OpenCodePoolKey): Promise<OpenCodePoolEntry> {
    if (this.stopping) throw new Error("OpenCode serve pool is shutting down");
    await this.ensureEvictionTimer();
    const text = openCodePoolKeyText(key);
    for (;;) {
      if (this.stopping) throw new Error("OpenCode serve pool is shutting down");
      const closing = this.closing.get(text);
      if (closing) {
        await closing;
        continue;
      }
      const inFlight = this.pending.get(text);
      if (inFlight) {
        await this.waitForStart(text, inFlight);
        continue;
      }
      const existing = this.servers.get(text)?.entry;
      if (existing) {
        existing.refs += 1;
        existing.lastUsedAt = this.deps.now();
        return existing;
      }
      const started = this.start(key);
      this.pending.set(text, started);
      await this.waitForStart(text, started);
    }
  }

  private async waitForStart(text: string, started: Promise<OpenCodePoolEntry>): Promise<void> {
    try {
      await started;
    } finally {
      if (this.pending.get(text) === started) this.pending.delete(text);
    }
  }

  /** Release one reference; the entry stays warm until the TTL or shutdown. */
  release(key: OpenCodePoolKey): void {
    const text = openCodePoolKeyText(key);
    const entry = this.servers.get(text)?.entry;
    if (!entry) return;
    entry.refs = Math.max(0, entry.refs - 1);
    entry.lastUsedAt = this.deps.now();
  }

  /** Close one entry with proven tree termination, regardless of ref count. */
  async close(key: OpenCodePoolKey): Promise<void> {
    const text = openCodePoolKeyText(key);
    const existing = this.closing.get(text);
    if (existing) return existing;
    const closing = this.closeServer(text);
    this.closing.set(text, closing);
    try {
      await closing;
    } finally {
      this.closing.delete(text);
    }
  }

  private async closeServer(text: string): Promise<void> {
    const pending = this.pending.get(text);
    if (pending) await Promise.allSettled([pending]);
    const server = this.servers.get(text);
    if (!server) return;
    // Prove cleanup before closing its scope so a failure retains a retryable owner.
    await this.releaseServer(text, server);
    await this.effectRunner.run(Scope.close(server.effectScope, Exit.void));
  }

  /** Close idle (refs at zero past TTL) entries with proven termination. */
  async closeIdle(now = this.deps.now(), ttlMs = OPENCODE_POOL_IDLE_TTL_MS): Promise<string[]> {
    const closed: string[] = [];
    for (const [text, { entry }] of this.servers) {
      if (entry.refs > 0) continue;
      if (now - entry.lastUsedAt <= ttlMs) continue;
      await this.close(entry.key);
      closed.push(text);
    }
    return closed;
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.stopping = true;
    const scopes = [...this.starting.values()];
    if (this.evictionScope) scopes.push(this.evictionScope);
    this.evictionScope = null;
    this.shutdownPromise = (async () => {
      await Promise.all(scopes.map((scope) => this.effectRunner.run(Scope.close(scope, Exit.void))));
      await this.finishShutdown();
      await this.effectRunner.run(Scope.close(this.effectScope, Exit.void));
    })().catch((error: unknown) => {
      this.shutdownPromise = null;
      throw error;
    });
    return this.shutdownPromise;
  }

  private async finishShutdown(): Promise<void> {
    await Promise.allSettled(this.pending.values());
    const closures = await Promise.allSettled([...this.servers.values()].map(({ entry }) => this.close(entry.key)));
    const failures = closures.filter((result): result is PromiseRejectedResult => result.status === "rejected")
      .map((result) => result.reason);
    if (failures.length > 0) throw new AggregateError(failures, "OpenCode serve pool shutdown failed");
  }

  private async start(key: OpenCodePoolKey): Promise<OpenCodePoolEntry> {
    const text = openCodePoolKeyText(key);
    const effectScope = Scope.forkUnsafe(this.effectScope);
    const startupScope = Scope.forkUnsafe(effectScope);
    this.starting.set(text, startupScope);
    try {
      return await this.startServer(key, effectScope, startupScope);
    } catch (error) {
      const server = this.servers.get(text);
      // Shutdown joins startup before releasing entries, including cancelled acquisitions.
      if (server && !this.stopping) await this.cleanupFailedStart(text, server, error);
      else if (!server) await this.effectRunner.run(Scope.close(effectScope, Exit.void));
      throw error;
    } finally {
      this.starting.delete(text);
      await this.effectRunner.run(Scope.close(startupScope, Exit.void));
    }
  }

  private async startServer(key: OpenCodePoolKey, effectScope: Scope.Closeable, startupScope: Scope.Closeable): Promise<OpenCodePoolEntry> {
    const port = await this.runOwned(serveOperation((signal) => this.deps.findFreePort(key.hostname, signal)), startupScope);
    if (this.stopping) throw new Error("OpenCode serve pool is shutting down");
    const baseUrl = `http://${key.hostname}:${port}`;
    const text = openCodePoolKeyText(key);
    const spawnFailure: { error: Error | null } = { error: null };
    const onSpawnError = (error: Error) => { spawnFailure.error = error; };
    const server = await this.runOwned(Effect.gen({ self: this }, function* () {
      const server = yield* Effect.acquireRelease(Effect.try({ try: () => {
        if (this.stopping) throw new Error("OpenCode serve pool is shutting down");
        const scope = this.createScope();
        const child = this.spawnChild(key, port, scope);
        const entry: OpenCodePoolEntry = {
          key, port, baseUrl, pid: child.pid ?? null, refs: 0, lastUsedAt: this.deps.now(), ready: false,
        };
        const server: OwnedServer = { entry, child, scope, effectScope };
        this.servers.set(text, server);
        logger.info("OpenCode serve spawn", { binaryPath: key.binaryPath, cwd: key.cwd, port });
        return server;
      }, catch: (cause) => new OpenCodeServeFailed({ cause }) }), (server) => Effect.promise(() => this.releaseServer(text, server)));
      // Install before yielding back to Node, which may emit a spawn error immediately.
      yield* Effect.acquireRelease(Effect.sync(() => server.child.on("error", onSpawnError)),
        () => Effect.sync(() => server.child.off("error", onSpawnError))).pipe(Effect.provideService(Scope.Scope, startupScope));
      return server;
    }), effectScope);
    const { entry, child } = server;
    const onExit = () => {
      // The shell can exit before its server. Keep ownership until cleanup is proven.
      if (entry.ready && entry.refs === 0) {
        void this.close(key).catch((error: unknown) => logger.error("OpenCode serve exit cleanup failed", {
          port, error: error instanceof Error ? error.message : String(error),
        }));
      }
    };
    await this.runOwned(Effect.acquireRelease(Effect.sync(() => child.on("exit", onExit)),
      () => Effect.sync(() => child.off("exit", onExit))), effectScope);
    if (spawnFailure.error) throw new Error(`OpenCode serve failed to start: ${spawnFailure.error.message}`);
    await this.runOwned(this.awaitServeReady(server), startupScope);
    if (this.stopping) {
      throw new Error("OpenCode serve pool is shutting down");
    }
    entry.ready = true;
    entry.lastUsedAt = this.deps.now();
    return entry;
  }

  private createScope(): OpenCodeProcessScope | null {
    const scope = this.deps.createScope?.() ?? null;
    if (scope && !scope.ready) {
      scope.close();
      throw new Error("OpenCode serve process scope unavailable");
    }
    return scope;
  }

  private spawnChild(key: OpenCodePoolKey, port: number, scope: OpenCodeProcessScope | null): OpenCodePoolProcess {
    try {
      return this.deps.spawn(key.binaryPath, ["serve", "--port", String(port), "--hostname", key.hostname], key.cwd, this.deps.env());
    } catch (error) {
      scope?.close();
      throw error;
    }
  }

  private async establishScope({ entry, scope }: OwnedServer): Promise<void> {
    if (!scope) return;
    if (entry.pid == null) throw new Error("OpenCode serve process PID unavailable");
    const assigned = scope.assign(entry.pid);
    if (!assigned.ok) throw new Error(`OpenCode serve process scope assignment failed: ${assigned.error}`);
    const reconciled = await scope.reconcile(entry.pid);
    if (!reconciled.ok) throw new Error(`OpenCode serve process scope reconciliation failed: ${reconciled.error}`);
  }

  private async cleanupFailedStart(text: string, server: OwnedServer, startupError: unknown): Promise<void> {
    try {
      await this.releaseServer(text, server);
      await this.effectRunner.run(Scope.close(server.effectScope, Exit.void));
    } catch (cleanupError) {
      throw new AggregateError([startupError, cleanupError], "OpenCode serve startup and cleanup failed");
    }
  }

  /**
   * Wait for the serve health endpoint while also watching the child for an
   * early `error` (e.g. missing binary). Without the `error` listener a spawn
   * failure throws an unhandled event that crashes the server process.
   */
  private awaitServeReady(server: OwnedServer): Effect.Effect<void, OpenCodeServeFailed> {
    const { child, entry } = server;
    return Effect.scoped(Effect.gen({ self: this }, function* () {
      const startup = yield* Effect.acquireRelease(Effect.sync(() => {
        const controller = new AbortController();
        // Keep the startup guard on Node's clock alongside the health polling delays.
        const guard = setTimeout(() => controller.abort(), OPENCODE_POOL_READY_TIMEOUT_MS + 5_000);
        let failure: Error | undefined;
        let reject: ((error: Error) => void) | undefined;
        const onError = (error: Error) => {
          failure = new Error(`OpenCode serve failed to start: ${error.message}`);
          reject?.(failure);
        };
        child.on("error", onError);
        return { controller, guard, onError, failure: () => failure, reject: (listener: (error: Error) => void) => { reject = listener; } };
      }), ({ controller, guard, onError }) => Effect.sync(() => {
        clearTimeout(guard);
        controller.abort();
        child.off("error", onError);
      }));
      yield* serveOperation(async () => {
        await this.establishScope(server);
        const failure = startup.failure();
        if (failure) throw failure;
        await new Promise<void>((resolve, reject) => {
          startup.reject(reject);
          this.deps.waitForHealth(entry.baseUrl, OPENCODE_POOL_READY_TIMEOUT_MS, startup.controller.signal).then(
            resolve, (error: unknown) => reject(error instanceof Error ? error : new Error(String(error))),
          );
        });
      });
    }));
  }

  private async releaseServer(text: string, server: OwnedServer): Promise<void> {
    if (this.servers.get(text) !== server) return;
    await this.terminateEntry(server);
    this.servers.delete(text);
  }

  private async terminateEntry({ entry, child, scope }: OwnedServer): Promise<void> {
    if (scope) {
      await this.terminateScope(scope, entry, child);
    } else if (entry.pid != null) {
      await this.deps.terminateTree(entry.pid);
    } else if (!child.kill("SIGTERM")) {
      throw new Error("OpenCode serve child could not be terminated");
    }
    await this.deps.waitForPortClosed?.(entry.key.hostname, entry.port);
    scope?.close();
  }

  private async terminateScope(scope: OpenCodeProcessScope, entry: OpenCodePoolEntry, child: OpenCodePoolProcess): Promise<void> {
    const terminated = scope.terminate(0);
    if (!terminated.ok) {
      if (entry.pid != null) await this.deps.terminateTree(entry.pid);
      else if (!child.kill("SIGTERM")) throw new Error(terminated.error ?? "OpenCode serve scope termination failed");
      return;
    }
    const emptied = await scope.waitForEmpty(OPENCODE_POOL_CLOSE_TIMEOUT_MS);
    if (!emptied.ok) throw new Error(emptied.error ?? "OpenCode serve process scope remained non-empty");
  }

  private async ensureEvictionTimer(): Promise<void> {
    if (this.evictionScope) return;
    const scope = Scope.forkUnsafe(this.effectScope);
    this.evictionScope = scope;
    // Keep eviction on Node's clock so existing fake-timer tests control its delay.
    await this.runOwned(Effect.acquireRelease(Effect.sync(() => {
      const timer = setInterval(() => {
        void this.closeIdle().catch((error: unknown) => logger.error("OpenCode serve idle cleanup failed", {
          error: error instanceof Error ? error.message : String(error),
        }));
      }, 60_000);
      timer.unref?.();
      return timer;
    }), (timer) => Effect.sync(() => clearInterval(timer))), scope);
  }

  private runOwned<A>(operation: Effect.Effect<A, OpenCodeServeFailed, Scope.Scope>, scope: Scope.Scope): Promise<A> {
    return new Promise((resolve, reject) => {
      this.effectRunner.start(Effect.withFiber((fiber) => {
        Fiber.runIn(fiber, scope);
        return operation.pipe(Effect.provideService(Scope.Scope, scope));
      }).pipe(
        Effect.match({ onSuccess: resolve, onFailure: ({ cause }) => reject(cause) }),
        Effect.onExit((exit) => Effect.sync(() => {
          if (Exit.isFailure(exit)) reject(Cause.hasInterruptsOnly(exit.cause)
            ? new Error("OpenCode serve pool is shutting down") : Cause.squash(exit.cause));
        })),
      ));
    });
  }
}
