import { createOpenCodeProvider, type OpenCodeProviderBoundary, type ProviderFactoryInput } from "@mcode/providers";
import type { ProviderResources } from "./provider-resources.js";

/** Register the single native OpenCode adapter under its server tokens. */
export function registerOpenCodeProvider(
  registry: { registerInstance(token: "NativeAgentProvider", provider: OpenCodeProviderBoundary): unknown },
  input: ProviderFactoryInput,
  resources?: Pick<typeof ProviderResources.Service, "registerNative">,
): OpenCodeProviderBoundary {
  const provider = createOpenCodeProvider(input);
  resources?.registerNative(provider);
  registry.registerInstance("NativeAgentProvider", provider);
  return provider;
}
