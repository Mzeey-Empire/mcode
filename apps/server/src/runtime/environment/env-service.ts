/**
 * Builds complete environment objects for child spawns: current process env,
 * merged with a periodic fresh resolution from the user's shell or OS config,
 * with server-owned keys forced to the values captured at startup.
 */

import { injectable, inject } from "tsyringe";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { Context, Data, Effect, Exit, Layer, Scope } from "effect";
import { ProtectedEnvStore } from "./protected-env-store.js";
import { flattenProcessEnv } from "./shell-env-utils.js";
import { ShellEnvResolver } from "./shell-env-resolver.js";

const DEFAULT_TTL_MS = 60_000;
/** Coalesces overlapping `getEnv` calls while an async shell/registry refresh is in flight. */
const UNTIL_ASYNC_MS = 2_000;

class EnvRefreshFailed extends Data.TaggedError("EnvRefreshFailed")<{ readonly cause: unknown }> {}

/**
 * Public facade used by terminals and providers when spawning subprocesses.
 */
@injectable()
export class EnvService {
  private cached: Record<string, string> | null = null;
  private cacheExpiresAt = 0;
  private refreshInFlight = false;
  private pendingRefresh: Promise<void> | undefined;
  private disposed = false;
  private effects: { context: Context.Context<never>; scope: Scope.Closeable } | undefined;

  constructor(
    @inject(ShellEnvResolver) private readonly shellEnvResolver: ShellEnvResolver,
    @inject(ProtectedEnvStore) private readonly protectedEnvStore: ProtectedEnvStore,
  ) {}

  /** Owns background refreshes in the server runtime without changing synchronous snapshots. */
  static layer(shellEnvResolver: ShellEnvResolver, protectedEnvStore: ProtectedEnvStore) {
    return Layer.effect(EnvironmentEffects)(Effect.gen(function* () {
      const scope = yield* Scope.fork(yield* Effect.scope);
      const context = yield* Effect.context();
      const service = new EnvService(shellEnvResolver, protectedEnvStore);
      service.effects = { context, scope };
      return yield* Effect.acquireRelease(
        Effect.succeed(service),
        (owned) => Effect.promise(() => owned.stop()),
      ).pipe(Effect.provideService(Scope.Scope, scope));
    }));
  }

  /** Cancels refresh work and waits for its process runner to settle. */
  dispose(): Promise<void> {
    if (this.effects) return runBoundary(Scope.close(this.effects.scope, Exit.void));
    return this.stop();
  }

  private async stop(): Promise<void> {
    this.disposed = true;
    await this.pendingRefresh?.catch(() => { /* Resolution failures retain the synchronous fallback. */ });
  }

  /**
   * Returns env for `spawn` / PTY: live `process.env`, overlaid with the last
   * async shell/registry resolution (TTL {@link DEFAULT_TTL_MS}), then
   * server-protected keys. Never blocks the event loop on a shell spawn; a
   * background refresh runs when the cache expires.
   */
  getEnv(): Record<string, string> {
    const now = Date.now();
    if (this.cached !== null && now < this.cacheExpiresAt) {
      return { ...this.cached };
    }

    const base = flattenProcessEnv(process.env);
    const overlay = this.shellEnvResolver.peekResolvedOverlay();
    const merged = this.protectedEnvStore.applyTo({ ...base, ...overlay });
    this.cached = merged;
    this.cacheExpiresAt = now + UNTIL_ASYNC_MS;
    this.scheduleRefresh();
    return { ...merged };
  }

  private scheduleRefresh(): void {
    if (this.disposed || this.refreshInFlight) {
      return;
    }
    this.refreshInFlight = true;
    const refresh = Effect.tryPromise({
      try: (signal) => {
        this.pendingRefresh = this.shellEnvResolver.resolveFreshAsync(signal).then((resolved) => {
          if (this.disposed || signal.aborted) return;
          const base = flattenProcessEnv(process.env);
          this.cached = this.protectedEnvStore.applyTo({ ...base, ...resolved });
          this.cacheExpiresAt = Date.now() + DEFAULT_TTL_MS;
        });
        return this.pendingRefresh;
      },
      catch: (cause) => new EnvRefreshFailed({ cause }),
    }).pipe(
      Effect.catchTag("EnvRefreshFailed", () => Effect.void), // The resolver already logged and retained its fallback.
      Effect.ensuring(Effect.sync(() => {
        this.refreshInFlight = false;
      })),
    );
    startBoundary(this.effects
      ? refresh.pipe(Effect.provide(this.effects.context), Effect.forkIn(this.effects.scope, { startImmediately: true }))
      : refresh);
  }
}

/** The environment facade shared by Effect and synchronous tsyringe consumers. */
export class EnvironmentEffects extends Context.Service<EnvironmentEffects, EnvService>()("@mcode/server/Environment") {}
