import { Cause, Context, Effect, Layer } from "effect";
import { logger } from "@mcode/shared";
import { isNativeCompletionCapable } from "@mcode/providers";
import { runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import type { CompletionOptions, ProviderId } from "@mcode/contracts/providers/interfaces";
import type { ReasoningLevel } from "@mcode/contracts/models/settings";
import { SettingsService } from "../../features/settings/settings-service.js";
import { ProviderAvailabilityService } from "../../features/providers/availability/provider-availability-service.js";
import { NativeProviderRegistry } from "../../features/providers/composition/provider-resources.js";

import type { RecordedCompletionContext } from "@mcode/contracts/models/provider-recording";
import { providerRecordedCompletion } from "../../features/replay/provider-replay-runtime.js";

/** Utility identity retained by the server recording boundary. */
export type UtilityCompletionOptions = CompletionOptions & Partial<RecordedCompletionContext>;

interface UtilityModelDefault {
  readonly id: string;
  /** Used when the caller sets no level, so a short task never waits on the model's own default effort. */
  readonly reasoningLevel?: ReasoningLevel;
}

const CLAUDE_UTILITY_DEFAULT: UtilityModelDefault = { id: "claude-haiku-5-5", reasoningLevel: "low" };

/** Per-provider default models for utility tasks, used when the settings name no utility model. */
const UTILITY_MODEL_DEFAULTS: Record<string, UtilityModelDefault> = {
  claude: CLAUDE_UTILITY_DEFAULT,
  copilot: { id: "gpt-4.1-mini" },
};

/** Neither the configured utility provider nor the Claude fallback can run completions. */
export class NoCompletionProviderError extends Error {
  constructor() {
    super("No completion-capable provider available for utility tasks");
    this.name = "NoCompletionProviderError";
  }
}

/** One finished utility completion and the provider and model that produced it. */
export interface UtilityCompletion {
  text: string;
  provider: ProviderId;
  model: string;
}

/**
 * Middleware that resolves the configured utility provider+model
 * and exposes a single `complete()` method for all lightweight AI tasks.
 */
export class UtilityCompletionService {
  private readonly pending = new Set<Promise<UtilityCompletion>>();
  private disposed = false;

  constructor(
    private readonly settingsService: Pick<SettingsService, "get">,
    private readonly providerRegistry: Pick<typeof NativeProviderRegistry.Service, "resolve">,
    private readonly availability: Pick<ProviderAvailabilityService, "assertUsable">,
    private readonly runner: Pick<BoundaryRunner<never>, "run"> = { run: runBoundary },
  ) {}

  /** Owns admitted completions until their providers finish, without cancelling their cleanup. */
  static layer(
    settings: Pick<SettingsService, "get">,
    providers: Pick<typeof NativeProviderRegistry.Service, "resolve">,
    availability: Pick<ProviderAvailabilityService, "assertUsable">,
    runner: Pick<BoundaryRunner<never>, "run"> = { run: runBoundary },
  ) {
    return Layer.effect(UtilityCompletionEffects)(Effect.acquireRelease(
      Effect.sync(() => new UtilityCompletionService(settings, providers, availability, runner)),
      (service) => Effect.promise(() => service.dispose()),
    ));
  }

  /** Stops admission and drains every accepted request, including failed completions. */
  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.allSettled(this.pending);
  }

  /**
   * Run a one-shot completion using the configured utility model.
   * Returns the generated text and the provider and model ID that produced it.
   */
  async complete(prompt: string, cwd: string, options: UtilityCompletionOptions = {}): Promise<UtilityCompletion> {
    if (this.disposed) throw new Error("Utility completion service is stopped");
    const { purpose = "completion", threadId, ...providerOptions } = options;
    const completion = providerRecordedCompletion({ purpose, threadId }, () => this.runCompletion(prompt, cwd, providerOptions));
    this.pending.add(completion);
    try {
      return await completion;
    } finally {
      this.pending.delete(completion);
    }
  }
  private async runCompletion(prompt: string, cwd: string, options: CompletionOptions): Promise<UtilityCompletion> {
    const settings = this.settingsService.get();
    const { provider: resolvedProvider, model: resolvedModel } =
      this.resolveProviderAndModel(settings);

    let provider = resolvedProvider;
    let model = resolvedModel;
    await this.availability.assertUsable(provider);

    let agent = this.providerRegistry.resolve(provider);

    if (!isNativeCompletionCapable<{ readonly _tag: string; readonly cause: unknown }>(agent)) {
      logger.warn(
        `Utility provider "${provider}" does not support completion, falling back to claude`,
      );
      provider = "claude" as ProviderId;
      model = "";
      await this.availability.assertUsable(provider);
      agent = this.providerRegistry.resolve(provider);

      if (!isNativeCompletionCapable<{ readonly _tag: string; readonly cause: unknown }>(agent)) {
        throw new NoCompletionProviderError();
      }
    }

    const complete = (completionProvider: typeof agent, providerId: ProviderId, configuredModel: string) => {
      const defaults = UTILITY_MODEL_DEFAULTS[providerId] ?? CLAUDE_UTILITY_DEFAULT;
      const completionModel = configuredModel || defaults.id;
      const reasoningLevel = options.reasoningLevel ?? (configuredModel ? undefined : defaults.reasoningLevel);
      return completionProvider.complete(prompt, completionModel, cwd, reasoningLevel === undefined ? options : { ...options, reasoningLevel }).pipe(
        Effect.map(text => ({ text, provider: providerId, model: completionModel })),
      );
    };
    return this.runner.run(complete(agent, provider, model).pipe(
      Effect.catchCause(cause => {
        if (provider === "claude" || Cause.hasInterrupts(cause) || Cause.hasDies(cause) || !Cause.hasFails(cause)) {
          return Effect.failCause(cause);
        }
        return Effect.gen({ self: this }, function* () {
          yield* Effect.promise(async () => { await this.availability.assertUsable("claude"); });
          const fallback = this.providerRegistry.resolve("claude");
          if (!isNativeCompletionCapable<{ readonly _tag: string; readonly cause: unknown }>(fallback)) {
            return yield* Effect.die(new NoCompletionProviderError());
          }
          return yield* complete(fallback, "claude", "");
        });
      }),
      Effect.catch(failure => Effect.die(failure.cause)),
    ));
  }

  private resolveProviderAndModel(settings: {
    model: {
      defaults: { provider: string };
      utility: { provider: string; id: string };
    };
  }): { provider: ProviderId; model: string } {
    const utilityProvider = settings.model.utility.provider;
    const defaultsProvider = settings.model.defaults.provider;

    const provider = (utilityProvider || defaultsProvider || "claude") as ProviderId;
    const model = settings.model.utility.id;

    return { provider, model };
  }
}

/** The shared utility completion facade owned by the server runtime. */
export class UtilityCompletionEffects extends Context.Service<UtilityCompletionEffects, UtilityCompletionService>()("@mcode/server/UtilityCompletion") {}
