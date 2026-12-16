import { inject, injectable } from "tsyringe";
import { Effect } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { NativeProviderRegistry, ProviderResources } from "../composition/provider-resources.js";
import { logger } from "@mcode/shared";
import { SettingsService } from "../../settings/settings-service.js";

type UsageProvider = ReturnType<typeof NativeProviderRegistry.Service.resolveAll>[number];
type UsageFailure = Effect.Error<ReturnType<NonNullable<UsageProvider["getUsage"]>>>;
type WarmableUsageProvider = Pick<UsageProvider, "id" | "getUsage"> & {
  warmUsageCache?: (force?: boolean) => Effect.Effect<unknown, UsageFailure>;
};

/**
 * Primes provider-owned usage caches for enabled providers before users open
 * usage UI on threads that have not sent a message yet.
 */
@injectable()
export class ProviderUsageWarmupService {
  constructor(
    @inject(SettingsService) private readonly settings: Pick<SettingsService, "get">,
    @inject(NativeProviderRegistry.key) private readonly registry: { resolveAll(): readonly WarmableUsageProvider[] },
    @inject(ProviderResources.key, { isOptional: true }) private readonly resources: typeof ProviderResources.Service = ProviderResources.make(),
    @inject("EffectRunner", { isOptional: true }) private readonly effectRunner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {}

  /** Refreshes usage for each enabled provider that exposes it, concurrently. Resolves once every refresh settles. */
  warmEnabledProviders(force = false): Promise<void> {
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
