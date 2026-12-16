/**
 * Centralized model cache that sits between the WS router and providers.
 *
 * On construction, synchronously loads all cached model lists from SQLite into
 * memory so RPC responses are instant from the very first call. Stale entries
 * are served immediately while a background refresh fetches fresh data
 * (stale-while-revalidate). Cache writes are elided when the model list is
 * unchanged so we avoid pointless SQLite churn.
 */

import { Effect, Result } from "effect";
import { logger } from "@mcode/shared";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import type { ProviderAvailability } from "@mcode/contracts/providers/availability";
import type { ProviderId } from "@mcode/contracts/providers/interfaces";
import type { ProviderModelInfo } from "@mcode/contracts/providers/models";
import { broadcast } from "../../../application/transport/push.js";
import { ModelCacheRepo } from "./persistence/model-cache-repo.js";
import { ModelSightingsRepo } from "../status/model-sightings-repo.js";
import { PersistenceScope } from "../../../runtime/persistence/persistence-scope.js";
import { runProviderWrite } from "../composition/provider-write.js";
import { NativeProviderRegistry } from "../composition/provider-resources.js";

/** How long a cached entry is considered "fresh" (no background refresh). */
const CACHE_FRESH_MS = 60 * 60 * 1000; // 1 hour

/** Select providers whose model lists can be warmed without starting OpenCode. */
export function startupModelProviderIds(providers: readonly ProviderAvailability[]): ProviderId[] {
  return providers
    .filter((provider) => provider.id !== "opencode" && provider.enabled && provider.hasAdapter && !provider.comingSoon && provider.cli.status !== "not_found")
    .map((provider) => provider.id);
}

/**
 * Parse a SQLite `datetime('now')` string as UTC. SQLite returns
 * `YYYY-MM-DD HH:MM:SS` in UTC with no timezone marker; the JS `Date`
 * constructor interprets that format as local time, which would shift
 * cached timestamps by the host TZ offset. We normalize to ISO-UTC.
 */
function parseSqliteUtc(value: string): number {
  // ISO 8601 with explicit UTC marker
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(value)) {
    return new Date(value).getTime();
  }
  return new Date(value.replace(" ", "T") + "Z").getTime();
}

/**
 * Stale-while-revalidate model list cache backed by SQLite for persistence
 * and an in-memory map for instant reads.
 */
export class ModelCacheService {
  /** In-memory cache: provider ID -> model list. */
  private memoryCache = new Map<string, ProviderModelInfo[]>();

  /** Timestamps of last successful fetch per provider (epoch ms). */
  private fetchedAt = new Map<string, number>();

  /** In-flight refresh promises to coalesce concurrent fetches. */
  private inflight = new Map<string, Promise<ProviderModelInfo[]>>();
  private readonly activeRefreshes = new Set<Promise<Result.Result<ProviderModelInfo[], unknown>>>();
  private closing = false;
  private closeTask: Promise<void> | undefined;

  /**
   * Increments when `invalidate` runs so a refresh that started earlier cannot
   * repopulate SQLite or memory after the cache was cleared.
   */
  private generation = new Map<string, number>();
  private readonly listeners = new Set<(providerId: ProviderId) => void>();

  constructor(
    private repo: ModelCacheRepo,
    private registry: Pick<typeof NativeProviderRegistry.Service, "resolve">,
    private readonly sightings: ModelSightingsRepo,
    private readonly effectRunner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
    private readonly persistence?: PersistenceScope,
  ) {
    // Wrap in try/catch: a single corrupt JSON row in `provider_model_cache`
    // would otherwise crash the DI container at boot. We prefer an empty
    // in-memory cache (which forces a fresh fetch) over a hard failure.
    try {
      this.loadFromSqlite();
    } catch (err) {
      logger.warn("Failed to load model cache from SQLite", { err: String(err) });
    }
  }

  /**
   * Synchronously loads all cached entries from SQLite into memory.
   * Called once at construction time so cached data is available before
   * any RPC arrives.
   */
  private loadFromSqlite(): void {
    const entries = this.repo.getAll();
    for (const entry of entries) {
      this.memoryCache.set(entry.providerId, entry.models);
      this.fetchedAt.set(entry.providerId, parseSqliteUtc(entry.fetchedAt));
    }
    if (entries.length > 0) {
      logger.info("Model cache loaded from SQLite", {
        providers: entries.map((e) => e.providerId).join(", "),
        totalModels: entries.reduce((sum, e) => sum + e.modelCount, 0),
      });
    }
  }

  /**
   * Returns the model list for a provider. Serves cached data immediately
   * if available. If the cache is stale (older than CACHE_FRESH_MS), the
   * stale data is still returned but a background refresh is kicked off.
   * If no cache exists, fetches synchronously from the provider.
   */
  async listModels(providerId: string): Promise<ProviderModelInfo[]> {
    const cached = this.memoryCache.get(providerId);
    const lastFetch = this.fetchedAt.get(providerId) ?? 0;
    const age = Date.now() - lastFetch;

    if (cached) {
      if (!this.closing && age > CACHE_FRESH_MS) {
        // Fire-and-forget: caller gets stale data immediately, fresh data
        // lands on next call.
        void this.refreshProvider(providerId).catch((err) => {
          logger.warn("Background model refresh failed", { providerId, err: String(err) });
        });
      }
      return cached;
    }

    // No cache: fetch synchronously and block until we have data.
    return this.refreshProvider(providerId);
  }

  /** Read-only access to the in-memory cache. Returns undefined if not cached. */
  getCached(providerId: string): ProviderModelInfo[] | undefined {
    return this.memoryCache.get(providerId);
  }

  /** Subscribes to refreshed catalogs, including label changes and removed models. */
  onChange(listener: (providerId: ProviderId) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Stop new provider fetches and await every existing fetch and its committed save. */
  close(): Promise<void> {
    this.closing = true;
    this.closeTask ??= this.drainRefreshes();
    return this.closeTask;
  }

  private async drainRefreshes(): Promise<void> {
    const outcomes = await Promise.allSettled(this.activeRefreshes);
    const failures = outcomes.filter((outcome) => outcome.status === "rejected").map((outcome) => outcome.reason);
    if (failures.length > 0) throw new AggregateError(failures, "Model refreshes failed during shutdown");
  }

  /**
   * Drops persisted and in-memory entries for a provider so the next model list
   * fetch runs against the live CLI or SDK again.
   */
  async invalidate(providerId: string): Promise<void> {
    if (this.closing) throw new Error("Model cache closed");
    this.generation.set(providerId, (this.generation.get(providerId) ?? 0) + 1);
    this.inflight.delete(providerId);
    this.memoryCache.delete(providerId);
    this.fetchedAt.delete(providerId);
    await runProviderWrite(this.repo.deleteEffect(providerId), this.effectRunner, this.persistence);
  }

  /**
   * Fetches models from the provider, updates both in-memory and SQLite caches.
   * Coalesces concurrent calls for the same provider so we never issue
   * duplicate requests in flight.
   */
  async refreshProvider(providerId: string): Promise<ProviderModelInfo[]> {
    if (this.closing) throw new Error("Model cache closed");
    const existing = this.inflight.get(providerId);
    if (existing) return existing;

    const refresh = this.doRefresh(providerId);
    const promise = refresh.then((result) => Result.getOrThrowWith(result, (cause) => cause));
    this.inflight.set(providerId, promise);
    this.activeRefreshes.add(refresh);

    try {
      return await promise;
    } finally {
      if (this.inflight.get(providerId) === promise) this.inflight.delete(providerId);
      this.activeRefreshes.delete(refresh);
    }
  }

  /** Refresh model lists for the providers selected by the caller. */
  async refreshProviders(providerIds: readonly ProviderId[]): Promise<void> {
    const promises = providerIds.map((providerId) =>
      this.refreshProvider(providerId).catch((err) => {
        logger.warn("Model refresh failed", { providerId, err: String(err) });
      }),
    );
    await Promise.allSettled(promises);
  }

  private async doRefresh(providerId: string): Promise<Result.Result<ProviderModelInfo[], unknown>> {
    const genAtStart = this.generation.get(providerId) ?? 0;
    const provider = this.registry.resolve(providerId as never);
    const command: Effect.Effect<ProviderModelInfo[], Effect.Error<ReturnType<typeof provider.listModels>>> = provider.listModels();
    const result = await this.effectRunner.run(Effect.result(command));
    // Discovery failures belong to the lookup caller. Only failed cache saves fail shutdown.
    if (Result.isFailure(result)) return Result.fail(result.failure.cause);
    return Result.succeed(await this.saveModels(providerId, provider.id, result.success, genAtStart));
  }

  private async saveModels(providerId: string, registeredProviderId: ProviderId, models: ProviderModelInfo[], genAtStart: number): Promise<ProviderModelInfo[]> {
    if ((this.generation.get(providerId) ?? 0) !== genAtStart) {
      return models;
    }

    const now = Date.now();

    const oldModels = this.memoryCache.get(providerId);
    const changed = JSON.stringify(oldModels) !== JSON.stringify(models);

    this.memoryCache.set(providerId, models);
    this.fetchedAt.set(providerId, now);

    if (changed) {
      await runProviderWrite(this.repo.upsertEffect(providerId, models), this.effectRunner, this.persistence);
      if ((this.generation.get(providerId) ?? 0) !== genAtStart) return models;
      // Push the diff to clients so pickers converge without polling; the TTL
      // refetch stays as a fallback for missed pushes.
      broadcast("provider.modelsChanged", { providerId, models });
      logger.info("Model cache updated", {
        providerId,
        modelCount: models.length,
      });
    }

    await this.recordSightings(registeredProviderId, models, now);
    if ((this.generation.get(providerId) ?? 0) === genAtStart && changed) {
      this.listeners.forEach((listener) => listener(registeredProviderId));
    }
    return models;
  }

  private async recordSightings(providerId: ProviderId, models: ProviderModelInfo[], now: number): Promise<void> {
    if (providerId === "opencode") return;
    try {
      await runProviderWrite(this.sightings.recordEffect(providerId, models.map((model) => model.id), new Date(now).toISOString()), this.effectRunner, this.persistence);
    } catch (error) {
      logger.warn("Failed to record provider model sightings", {
        providerId,
        error: error instanceof Error ? error.name : typeof error,
      });
    }
  }
}
