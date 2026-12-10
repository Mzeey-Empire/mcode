import { inject, injectable } from "tsyringe";
import { Effect } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { ProviderResources } from "../composition/provider-resources.js";
import type { IAgentProvider } from "@mcode/contracts/providers/interfaces";
import { logger } from "@mcode/shared";
import { SettingsService } from "../../settings/settings-service.js";

interface WarmableUsageProvider extends Pick<IAgentProvider, "id" | "getUsage"> {
  warmUsageCache?: (force?: boolean) => Promise<unknown>;
}

/**
 * Primes provider-owned usage caches for enabled providers before users open
 * usage UI on threads that have not sent a message yet.
 */
@injectable()
export class ProviderUsageWarmupService {
  constructor(
    @inject(SettingsService) private readonly settings: Pick<SettingsService, "get">,
    @inject("IProviderRegistry") private readonly registry: { resolveAll(): readonly WarmableUsageProvider[] },
    @inject(ProviderResources.key, { isOptional: true }) private readonly resources: typeof ProviderResources.Service = ProviderResources.make(),
    @inject("EffectRunner", { isOptional: true }) private readonly effectRunner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {}

  /** Refreshes usage for each enabled provider that exposes it, concurrently. Resolves once every refresh settles. */
  warmEnabledProviders(force = false): Promise<void> {
    return this.resources.run(this.effectRunner, Effect.promise(() => this.warmEnabled(force)));
  }

  private async warmEnabled(force: boolean): Promise<void> {
    const enabled = this.settings.get().provider.enabled;
    const warmups = this.registry.resolveAll()
      .filter((provider) => enabled[provider.id] && provider.getUsage)
      .map((provider) => this.warmProvider(provider, force));
    await Promise.all(warmups);
  }

  private async warmProvider(provider: WarmableUsageProvider, force: boolean): Promise<void> {
    try {
      if (provider.warmUsageCache) {
        await provider.warmUsageCache(force);
        return;
      }
      await provider.getUsage?.();
    } catch (error) {
      if (this.resources.closed) return;
      logger.debug("Provider usage warm-up failed", {
        providerId: provider.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
