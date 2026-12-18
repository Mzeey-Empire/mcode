import { createClaudeProvider, type ClaudeProviderBoundary, type ProviderFactoryInput } from "@mcode/providers";
import { providerRecordedUsage, providerReplayMode, replayClaudeExecutable } from "../../replay/provider-replay-runtime.js";

/** Registers the single usable Claude factory instance under both server tokens. */
export function registerClaudeProvider(
  registry: { registerInstance(token: "IAgentProvider" | "ClaudeProvider", provider: ClaudeProviderBoundary): unknown },
  input: ProviderFactoryInput,
): ClaudeProviderBoundary {
  const provider = createClaudeProvider(providerReplayMode === "replay"
    ? { ...input, configuration: { ...input.configuration, cliPath: replayClaudeExecutable() } }
    : input);
  if (providerReplayMode && provider.getUsage) {
    const getUsage = provider.getUsage.bind(provider);
    provider.getUsage = () => providerRecordedUsage(getUsage);
  }
  registry.registerInstance("IAgentProvider", provider);
  registry.registerInstance("ClaudeProvider", provider);
  return provider;
}
