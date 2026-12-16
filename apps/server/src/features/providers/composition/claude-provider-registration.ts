import { createClaudeProvider, type NativeClaudeProviderBoundary, type ProviderFactoryInput } from "@mcode/providers";
import type { ProviderResources } from "./provider-resources.js";

/** Register the single native Claude adapter under its server tokens. */
export function registerClaudeProvider(
  registry: { registerInstance(token: "NativeAgentProvider" | "ClaudeProvider", provider: NativeClaudeProviderBoundary): unknown },
  input: ProviderFactoryInput,
  resources?: Pick<typeof ProviderResources.Service, "registerNative">,
): NativeClaudeProviderBoundary {
  const provider = createClaudeProvider(input);
  resources?.registerNative(provider);
  registry.registerInstance("NativeAgentProvider", provider);
  registry.registerInstance("ClaudeProvider", provider);
  return provider;
}
