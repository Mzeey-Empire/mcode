import type { ProviderId } from "@mcode/contracts/providers/interfaces";
import { NativeProviderRegistry } from "../../providers/composition/provider-resources.js";
import type { ReasoningLevel } from "@mcode/contracts/models/settings";
import type { ThreadControlError, ThreadCreateInput, ThreadTargetListResult, ThreadTargetModelOption } from "@mcode/contracts/thread-control";
import { getCatalogEntry } from "@mcode/contracts/providers/catalog";
import { inject, injectable } from "tsyringe";
import { Effect } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { AgentFeatureResources } from "../composition/agent-feature-effects.js";
import { ModelCacheService } from "../../providers/models/model-cache-service.js";
import { ProviderAvailabilityService } from "../../providers/availability/provider-availability-service.js";
import { SettingsService } from "../../settings/settings-service.js";
import { reasoningEffortOption } from "./reasoning-effort-option.js";

/** Server-side resolution result used by ThreadControlService. */
export type DelegationTargetResolution =
  | { status: "resolved"; providerId: ProviderId; modelId: string; reasoningEffortOption?: ThreadTargetModelOption }
  | { status: "invalid_provider" }
  | { status: "model_required" }
  | { status: "invalid_model" }
  | { status: "discovery_failed" };

/** Retains the provider failure until discovery maps it to the existing result. */
export class DelegationDiscoveryError extends Error {
  readonly _tag = "DelegationDiscoveryError";
  constructor(cause: unknown) {
    super("Provider target discovery failed", { cause });
  }
}

/** Maps an unresolved target to the rejection every delegating tool returns. */
export function targetRejection(
  resolution: Exclude<DelegationTargetResolution, { status: "resolved" }>,
): ThreadControlError {
  if (resolution.status === "discovery_failed") {
    return { code: "internal_error", message: "Provider target discovery failed", retryable: true };
  }
  return {
    code: resolution.status === "invalid_provider" ? "invalid_provider" : "invalid_model",
    message: "The requested provider and model are unavailable",
    retryable: false,
  };
}

/**
 * Resolves the provider/model pairs that can actually accept delegated turns.
 * This is the only server authority for target discovery and exact-pair checks.
 */
@injectable()
export class DelegationTargetResolver {
  constructor(
    @inject(NativeProviderRegistry.key) private readonly providers: Pick<typeof NativeProviderRegistry.Service, "resolve" | "resolveAll">,
    @inject(ModelCacheService) private readonly models: ModelCacheService,
    @inject(SettingsService) private readonly settings: SettingsService,
    @inject(ProviderAvailabilityService) private readonly availability?: ProviderAvailabilityService,
    private readonly resources: typeof AgentFeatureResources.Service = AgentFeatureResources.make(),
    private readonly runner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {}

  /** Return bounded, secret-free provider/model targets usable for delegation. */
  async listTargets(): Promise<ThreadTargetListResult> {
    return this.resources.run(this.runner, this.listTargetsEffect());
  }

  /** Discover bounded targets on the agent-feature lifetime. */
  listTargetsEffect(): Effect.Effect<ThreadTargetListResult> {
    return Effect.gen({ self: this }, function* () {
      const settings = this.settings.get();
      const globalProviderId = settings.model.defaults.provider;
      const globalModelId = settings.model.defaults.id.trim();
      const targets: ThreadTargetListResult["providers"] = [];
      for (const provider of this.providers.resolveAll()) {
        const catalog = getCatalogEntry(provider.id);
        if (catalog.comingSoon || !settings.provider.enabled[provider.id]) continue;
        const target = yield* this.listProviderTarget(
          provider.id,
          catalog.name,
          globalProviderId === provider.id ? globalModelId : undefined,
          settings.model.defaults.reasoning,
        );
        if (target) targets.push(target);
        if (targets.length >= 20) break;
      }
      return { providers: targets };
    });
  }

  /** Resolve one requested provider/model pair against the current usable snapshot. */
  async resolve(input: Pick<ThreadCreateInput, "providerId" | "modelId">): Promise<DelegationTargetResolution> {
    return this.resources.run(this.runner, this.resolveEffect(input));
  }

  /** Resolve a pair with typed discovery failures mapped before the Promise boundary. */
  resolveEffect(input: Pick<ThreadCreateInput, "providerId" | "modelId">): Effect.Effect<DelegationTargetResolution> {
    return Effect.gen({ self: this }, function* () {
      const settings = this.settings.get();
      const globalProviderId = settings.model.defaults.provider;
      const globalModelId = settings.model.defaults.id.trim();
      const providerId = (input.providerId ?? globalProviderId) as ProviderId;
      const provider = this.resolveProvider(providerId);
      if (!provider) return { status: "invalid_provider" };
      const model = this.requestedModel(input, providerId, globalProviderId, globalModelId);
      if (model.status) return model.status;
      return yield* this.resolveAvailableModel(
        provider,
        model.id,
        model.requiresExplicitModel,
        settings.model.defaults.reasoning,
      );
    });
  }

  private listProviderTarget(
    providerId: ProviderId,
    providerName: string,
    globalDefaultModel: string | undefined,
    userReasoning: ReasoningLevel,
  ): Effect.Effect<ThreadTargetListResult["providers"][number] | undefined> {
    return Effect.gen({ self: this }, function* () {
      const discovered = yield* Effect.result(this.discoverModelsEffect(providerId));
      // Discovery is best-effort. Unavailable providers are omitted without diagnostics.
      if (discovered._tag === "Failure") return undefined;
      const models = this.usableModels(discovered.success);
      if (models.length === 0) return undefined;
      const defaultModelId = globalDefaultModel && models.some((model) => model.id === globalDefaultModel)
        ? globalDefaultModel
        : undefined;
      return {
        providerId,
        name: providerName,
        models: models.slice(0, 100).map((model) => {
          const option = reasoningEffortOption(model, userReasoning);
          return {
            id: model.id,
            name: model.name.trim() || model.id,
            ...(option ? { options: [option] } : {}),
          };
        }),
        ...(defaultModelId ? { defaultModelId } : {}),
      };
    });
  }

  /** Preserve the original discovery cause from the native model cache. */
  discoverModelsEffect(providerId: ProviderId): Effect.Effect<Awaited<ReturnType<ModelCacheService["listModels"]>>, DelegationDiscoveryError> {
    return Effect.gen({ self: this }, function* () {
      yield* Effect.tryPromise({ try: async () => { await this.availability?.assertUsable(providerId); }, catch: (cause) => new DelegationDiscoveryError(cause) });
      return yield* Effect.tryPromise({ try: () => this.models.listModels(providerId), catch: (cause) => new DelegationDiscoveryError(cause) });
    });
  }

  private resolveProvider(providerId: ProviderId): ReturnType<typeof this.providers.resolve> | undefined {
    try {
      return this.providers.resolve(providerId);
    } catch {
      return undefined;
    }
  }

  private requestedModel(
    input: Pick<ThreadCreateInput, "providerId" | "modelId">,
    providerId: ProviderId,
    globalProviderId: ProviderId,
    globalModelId: string,
  ):
    | { id: string; requiresExplicitModel: boolean; status?: undefined }
    | { status: Extract<DelegationTargetResolution, { status: "model_required" }> } {
    const requiresExplicitModel = input.providerId !== undefined
      && input.modelId === undefined
      && providerId !== globalProviderId;
    if (requiresExplicitModel) return { status: { status: "model_required" } };
    return { id: input.modelId ?? globalModelId, requiresExplicitModel };
  }

  private resolveAvailableModel(
    provider: ReturnType<typeof this.providers.resolve>,
    modelId: string,
    requiresExplicitModel: boolean,
    userReasoning: ReasoningLevel,
  ): Effect.Effect<DelegationTargetResolution> {
    return Effect.gen({ self: this }, function* () {
      const discovered = yield* Effect.result(this.discoverModelsEffect(provider.id));
      if (discovered._tag === "Failure") {
        const error = discovered.failure.cause;
        return error instanceof Error && error.message.startsWith("No provider registered")
          ? { status: "invalid_provider" }
          : { status: "discovery_failed" };
      }
      const models = this.usableModels(discovered.success);
      const model = models.find((candidate) => candidate.id === modelId);
      if (!model) {
        return requiresExplicitModel ? { status: "model_required" } : { status: "invalid_model" };
      }
      const option = reasoningEffortOption(model, userReasoning);
      return {
        status: "resolved",
        providerId: provider.id,
        modelId,
        ...(option ? { reasoningEffortOption: option } : {}),
      };
    });
  }

  private usableModels(models: Awaited<ReturnType<ModelCacheService["listModels"]>>) {
    return models.filter((model) => model.id.trim().length > 0 && model.policy?.state !== "disabled");
  }
}
