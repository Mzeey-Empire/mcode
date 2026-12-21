import type { QuotaCategory } from "@mcode/contracts/providers/usage";
import type { IUsageSource } from "@mcode/shared/usage";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Data, Effect } from "effect";

const CACHE_TTL_MS = 90_000;

class ClaudeUsageSourceFailed extends Data.TaggedError("ClaudeUsageSourceFailed")<{ readonly cause: unknown }> {}

interface CacheEntry {
  result: QuotaCategory[];
  expiresAt: number;
}

/**
 * Walks an ordered list of usage sources and returns the first non-null
 * result. Successful results are cached for 90 seconds; null results
 * are not cached so transient failures recover quickly on the next call.
 */
export class CompositeUsageSource implements IUsageSource {
  readonly id = "claude.composite";
  private cache: CacheEntry | null = null;
  private inflight: Promise<QuotaCategory[] | null> | null = null;
  // Incremented by invalidate() so any in-flight promise that resolves after
  // an invalidation can detect the staleness and skip writing to the cache.
  private generation = 0;

  /** @param sources Ordered list of sources; earlier sources take priority. */
  constructor(
    private readonly sources: IUsageSource[],
    private readonly runner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {}

  /** True when at least one source in the chain reports available. */
  async isAvailable(): Promise<boolean> {
    const sources = this.sources;
    return await this.runner.run(Effect.gen(function* () {
      for (const source of sources) {
        const available = yield* Effect.tryPromise({
          try: () => source.isAvailable(),
          catch: (cause) => new ClaudeUsageSourceFailed({ cause }),
        }).pipe(Effect.catch(() => Effect.succeed(false)));
        if (available) return true;
      }
      return false;
    }));
  }

  /**
   * Clears the result cache and bumps the generation counter so any
   * outstanding in-flight promise cannot repopulate the cache with
   * pre-invalidation data. Call before emitting QuotaUpdate.
   */
  invalidate(): void {
    this.cache = null;
    this.generation++;
  }

  /** Returns the first non-null result from the chain, cached for 90s. Concurrent calls share one in-flight request. */
  async fetch(): Promise<QuotaCategory[] | null> {
    if (this.cache && this.cache.expiresAt > Date.now()) {
      return this.cache.result;
    }
    if (this.inflight) return this.inflight;

    const gen = this.generation;
    const self = this;
    this.inflight = this.runner.run(Effect.gen(function* () {
      for (const source of self.sources) {
        const result = yield* Effect.tryPromise({
          try: () => source.fetch(),
          catch: (cause) => new ClaudeUsageSourceFailed({ cause }),
        }).pipe(Effect.catch(() => Effect.succeed(null)));
        if (result !== null) {
          // An invalidated in-flight result still reaches its caller, but cannot repopulate the cache.
          if (self.generation === gen) {
            self.cache = { result, expiresAt: Date.now() + CACHE_TTL_MS };
          }
          return result;
        }
      }
      return null;
    }));

    try {
      return await this.inflight;
    } finally {
      this.inflight = null;
    }
  }
}
