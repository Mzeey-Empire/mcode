import { createDevinProvider, type DevinProviderBoundary, type ProviderFactoryInput } from "@mcode/providers";
import type { ProviderResources } from "./provider-resources.js";

/** Register the single native Devin adapter under its server tokens. */
export function registerDevinProvider(
  registry: { registerInstance(token: "NativeAgentProvider", provider: DevinProviderBoundary): unknown },
  input: ProviderFactoryInput,
  resources?: Pick<typeof ProviderResources.Service, "registerNative">,
): DevinProviderBoundary {
  const provider = createDevinProvider(input);
  resources?.registerNative(provider);
  registry.registerInstance("NativeAgentProvider", provider);
  return provider;
}
