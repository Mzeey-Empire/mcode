import { Effect } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { NativeProviderRegistry, ProviderResources } from "../composition/provider-resources.js";
import { logger } from "@mcode/shared";
import { SettingsService } from "../../settings/settings-service.js";
import { providerReplayMode } from "../../replay/provider-replay-runtime.js";

type UsageProvider = ReturnType<typeof NativeProviderRegistry.Service.resolveAll>[number];
type UsageFailure = Effect.Error<ReturnType<NonNullable<UsageProvider["getUsage"]>>>;
type WarmableUsageProvider = Pick<UsageProvider, "id" | "getUsage"> & {
  warmUsageCache?: (force?: boolean) => Effect.Effect<unknown, UsageFailure>;
};

/**
 * Primes provider-owned usage caches for enabled providers before users open
 * usage UI on threads that have not sent a message yet.
 */
export class ProviderUsageWarmupService {
  constructor(
    private readonly settings: Pick<SettingsService, "get">,
    private readonly registry: { resolveAll(): readonly WarmableUsageProvider[] },
    private readonly resources: typeof ProviderResources.Service = ProviderResources.make(),
    private readonly effectRunner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {}

  /** Refreshes usage for each enabled provider that exposes it, concurrently. Resolves once every refresh settles. */
  warmEnabledProviders(force = false): Promise<void> {
    if (providerReplayMode === "replay") return Promise.resolve();
    return this.resources.run(this.effectRunner, Effect.suspend(() => {
      const enabled = this.settings.get().provider.enabled;
      return Effect.forEach(this.registry.resolveAll().filter((provider) => enabled[provider.id] && provider.getUsage),
        (provider) => this.warmProvider(provider, force), { concurrency: "unbounded", discard: true });
    }));
  }

  private warmProvider(provider: WarmableUsageProvider, force: boolean): Effect.Effect<void> {
    const command: Effect.Effect<unknown, UsageFailure> = provider.warmUsageCache
      ? provider.warmUsageCache(force) : provider.getUsage?.() ?? Effect.void;
    return command.pipe(Effect.match({
      onSuccess: () => {},
      onFailure: (failure) => {
        const error = failure.cause;
        if (this.resources.closed) return;
        logger.debug("Provider usage warm-up failed", {
          providerId: provider.id,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    }));
  }
}
