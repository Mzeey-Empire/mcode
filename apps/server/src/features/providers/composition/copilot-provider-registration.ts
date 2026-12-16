import { createCopilotProvider, type NativeCopilotProviderBoundary, type ProviderFactoryInput } from "@mcode/providers";
import type { ProviderResources } from "./provider-resources.js";

/** Register the single native Copilot adapter under its server tokens. */
export function registerCopilotProvider(
  registry: { registerInstance(token: "NativeAgentProvider", provider: NativeCopilotProviderBoundary): unknown },
  input: ProviderFactoryInput,
  resources?: Pick<typeof ProviderResources.Service, "registerNative">,
): NativeCopilotProviderBoundary {
  const provider = createCopilotProvider(input);
  resources?.registerNative(provider);
  registry.registerInstance("NativeAgentProvider", provider);
  return provider;
}
