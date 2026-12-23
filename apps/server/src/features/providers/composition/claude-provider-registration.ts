import { Effect } from "effect";
import { ProviderOperationFailed } from "@mcode/providers";
import { providerRecordedUsage, providerReplayMode, replayClaudeExecutable } from "../../replay/provider-replay-runtime.js";
import { createClaudeProvider, type NativeClaudeProviderBoundary, type ProviderFactoryInput } from "@mcode/providers";
import type { ProviderResources } from "./provider-resources.js";

/** Construct the single native Claude adapter in the provider lifetime. */
export function registerClaudeProvider(
  input: () => ProviderFactoryInput,
  resources: Pick<typeof ProviderResources.Service, "register">,
): NativeClaudeProviderBoundary {
  return resources.register(() => {
    const configuration = input();
    const provider = createClaudeProvider(providerReplayMode === "replay"
      ? { ...configuration, configuration: { ...configuration.configuration, cliPath: replayClaudeExecutable() } }
      : configuration);
    if (providerReplayMode) {
      const getUsage = provider.getUsage.bind(provider);
      const liveUsage = () => configuration.host.effect.runner.run(
        getUsage().pipe(Effect.catch((failure) => Effect.die(failure.cause))),
      );
      provider.getUsage = () => Effect.tryPromise({
        try: () => providerRecordedUsage(liveUsage, "claude"),
        catch: (cause) => new ProviderOperationFailed({ cause, provider: "claude", operation: "getUsage" }),
      });
    }
    return provider;
  });
}
