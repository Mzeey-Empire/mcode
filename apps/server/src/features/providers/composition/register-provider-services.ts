import { Lifecycle, instanceCachingFactory, type DependencyContainer } from "tsyringe";

import { ConfigService } from "../configuration/config-service.js";
import {
  CodexCatalogClientFactory,
  CodexCatalogService,
} from "../catalog/codex-catalog-service.js";
import { CodexCustomPromptService } from "../catalog/codex-custom-prompt-service.js";
import {
  DevinCatalogService,
  DevinSkillsProbe,
} from "../catalog/devin-catalog-service.js";
import { ProviderCatalogService } from "../catalog/provider-catalog-service.js";
import {
  ProviderAvailabilityService,
  defaultResolver,
} from "../availability/provider-availability-service.js";
import { ProviderUsageWarmupService } from "../availability/provider-usage-warmup-service.js";
import { ModelCacheService } from "../models/model-cache-service.js";
import { ProviderRateLimitStore } from "../status/provider-rate-limit-store.js";
import { ProviderStatusService } from "../status/provider-status-service.js";
import { NpmReleaseFeed } from "../status/npm-release-feed.js";
import { CliUpdateRunner } from "../status/cli-update-runner.js";
import { ProviderResources } from "./provider-resources.js";

/** Register provider configuration before catalog and terminal services. */
export function registerProviderConfiguration(container: DependencyContainer, resources: typeof ProviderResources.Service = ProviderResources.make()): void {
  container.registerInstance(ConfigService, resources.configuration);
}

/** Register provider catalog services in application order. */
export function registerProviderCatalogServices(container: DependencyContainer, resources: typeof ProviderResources.Service = ProviderResources.make()): void {
  container.registerInstance(ProviderResources.key, resources);
  container.register(
    CodexCatalogClientFactory,
    { useClass: CodexCatalogClientFactory },
    { lifecycle: Lifecycle.Singleton },
  );
  container.register(
    CodexCustomPromptService,
    { useClass: CodexCustomPromptService },
    { lifecycle: Lifecycle.Singleton },
  );
  container.register(
    CodexCatalogService,
    { useClass: CodexCatalogService },
    { lifecycle: Lifecycle.Singleton },
  );
  container.register(
    DevinSkillsProbe,
    { useClass: DevinSkillsProbe },
    { lifecycle: Lifecycle.Singleton },
  );
  container.register(
    DevinCatalogService,
    { useClass: DevinCatalogService },
    { lifecycle: Lifecycle.Singleton },
  );
  container.register(
    ProviderCatalogService,
    { useClass: ProviderCatalogService },
    { lifecycle: Lifecycle.Singleton },
  );
}

/** Register provider availability and model cache services after provider adapters. */
export function registerProviderRuntimeServices(container: DependencyContainer, resources: typeof ProviderResources.Service = ProviderResources.make()): void {
  container.registerInstance(ProviderResources.key, resources);
  container.register("CliResolver", { useValue: defaultResolver });
  container.register(
    ProviderAvailabilityService,
    { useClass: ProviderAvailabilityService },
    { lifecycle: Lifecycle.Singleton },
  );
  container.register(
    ProviderUsageWarmupService,
    { useClass: ProviderUsageWarmupService },
    { lifecycle: Lifecycle.Singleton },
  );
  container.register(ProviderRateLimitStore, {
    useFactory: instanceCachingFactory((c) => new ProviderRateLimitStore(
      Date.now, resources, c.isRegistered("EffectRunner") ? c.resolve("EffectRunner") : undefined,
    )),
  });
  container.register(NpmReleaseFeed, {
    // Standalone feature containers retain the feed's direct-constructor runner seam.
    useFactory: instanceCachingFactory((c) => new NpmReleaseFeed(
      fetch, Date.now, resources, c.isRegistered("EffectRunner") ? c.resolve("EffectRunner") : undefined,
    )),
  });
  container.register(CliUpdateRunner, {
    useFactory: instanceCachingFactory((c) => new CliUpdateRunner(
      undefined, resources, c.isRegistered("EffectRunner") ? c.resolve("EffectRunner") : undefined,
    )),
  });
  container.register(
    ProviderStatusService,
    { useClass: ProviderStatusService },
    { lifecycle: Lifecycle.Singleton },
  );
  // ModelCacheService depends on the registry alias and must remain after it.
  container.register(
    ModelCacheService,
    { useClass: ModelCacheService },
    { lifecycle: Lifecycle.Singleton },
  );
}
