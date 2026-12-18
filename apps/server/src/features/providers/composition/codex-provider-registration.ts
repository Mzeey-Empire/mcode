import { createCodexProvider, type ProviderFactoryInput } from "@mcode/providers";
import type { IAgentProvider } from "@mcode/contracts/providers/interfaces";
import { providerRecordedUsage, providerReplayMode } from "../../replay/provider-replay-runtime.js";

/** Registers the exact usable Codex factory instance as the server Provider. */
export function registerCodexProvider(
  registry: { registerInstance(token: "IAgentProvider", provider: IAgentProvider): unknown },
  input: ProviderFactoryInput,
): IAgentProvider {
  const provider = createCodexProvider(input);
  if (providerReplayMode && provider.getUsage) {
    const getUsage = provider.getUsage.bind(provider);
    provider.getUsage = () => providerRecordedUsage(getUsage, "codex");
  }
  registry.registerInstance("IAgentProvider", provider);
  return provider;
}
