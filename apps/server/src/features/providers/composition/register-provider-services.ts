import type { BoundaryRunner } from "@mcode/shared/effect";
import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import type { EnvService } from "../../../runtime/environment/env-service.js";
import type { JobObject } from "../../../runtime/process/containment/job-object.js";
import type { PersistenceScope } from "../../../runtime/persistence/persistence-scope.js";
import type { createProviderRepositories } from "./register-provider-repositories.js";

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
import type { ProviderResources, NativeProviderRegistry } from "./provider-resources.js";
import type { SettingsService } from "../../settings/settings-service.js";

/** Construct catalogs on the existing provider owner without container lookup. */
export function createProviderCatalogServices(deps: {
  settings: SettingsService; envService: EnvService; jobObject: JobObject; runtime: HostRuntime;
  resources: typeof ProviderResources.Service; runner: BoundaryRunner<never>;
  repositories: ReturnType<typeof createProviderRepositories>;
}) {
  const clientFactory = new CodexCatalogClientFactory();
  const customPrompts = new CodexCustomPromptService(deps.envService, deps.resources, deps.runner);
  const codex = new CodexCatalogService(deps.settings, deps.jobObject, deps.envService, clientFactory, customPrompts, deps.runtime, deps.resources, deps.runner);
  const devinProbe = new DevinSkillsProbe(deps.resources, deps.runner);
  const devin = new DevinCatalogService(deps.settings, defaultResolver, deps.envService, devinProbe);
  const catalog = new ProviderCatalogService(deps.repositories.snapshots, deps.resources, deps.runner);
  return { codex, devin, catalog };
}

/** Construct runtime services with the same native registry and provider lifetime. */
export function createProviderRuntimeServices(deps: {
  settings: SettingsService; registry: typeof NativeProviderRegistry.Service;
  resources: typeof ProviderResources.Service; runner: BoundaryRunner<never>;
  repositories: ReturnType<typeof createProviderRepositories>; persistence?: PersistenceScope;
}) {
  const availability = new ProviderAvailabilityService(deps.settings, deps.registry, defaultResolver, deps.resources, deps.runner);
  const warmup = new ProviderUsageWarmupService(deps.settings, deps.registry, deps.resources, deps.runner);
  const rateLimits = new ProviderRateLimitStore(Date.now, deps.resources, deps.runner);
  const releases = new NpmReleaseFeed(fetch, Date.now, deps.resources, deps.runner);
  const updates = new CliUpdateRunner(undefined, deps.resources, deps.runner);
  const models = new ModelCacheService(deps.repositories.models, deps.registry, deps.repositories.sightings, deps.runner, deps.persistence);
  const status = new ProviderStatusService(deps.settings, deps.registry, rateLimits, deps.repositories.sightings, models, releases, updates, deps.resources, deps.runner, deps.persistence);
  return { availability, warmup, rateLimits, models, status };
}
