import { Effect } from "effect";
import { ProviderOperationFailed } from "@mcode/providers";
import { providerRecordedUsage, providerReplayMode } from "../../replay/provider-replay-runtime.js";
import { createCodexProvider, type NativeCodexProviderBoundary, type ProviderFactoryInput } from "@mcode/providers";
import type { ProviderResources } from "./provider-resources.js";

/** Construct the single native Codex adapter in the provider lifetime. */
export function registerCodexProvider(
  input: () => ProviderFactoryInput,
  resources: Pick<typeof ProviderResources.Service, "register">,
): NativeCodexProviderBoundary {
  return resources.register(() => {
    const configuration = input();
    const provider = createCodexProvider(configuration);
    if (providerReplayMode) {
      const getUsage = provider.getUsage.bind(provider);
      const liveUsage = () => configuration.host.effect.runner.run(
        getUsage().pipe(Effect.catch((failure) => Effect.die(failure.cause))),
      );
      provider.getUsage = () => Effect.tryPromise({
        try: () => providerRecordedUsage(liveUsage, "codex"),
        catch: (cause) => new ProviderOperationFailed({ cause, provider: "codex", operation: "getUsage" }),
      });
    }
    return provider;
  });
}
