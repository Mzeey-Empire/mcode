import { createCodexProvider, type NativeCodexProviderBoundary, type ProviderFactoryInput } from "@mcode/providers";
import type { ProviderResources } from "./provider-resources.js";

/** Register the single native Codex adapter under its server tokens. */
export function registerCodexProvider(
  registry: { registerInstance(token: "NativeAgentProvider", provider: NativeCodexProviderBoundary): unknown },
  input: ProviderFactoryInput,
  resources?: Pick<typeof ProviderResources.Service, "registerNative">,
): NativeCodexProviderBoundary {
  const provider = createCodexProvider(input);
  resources?.registerNative(provider);
  registry.registerInstance("NativeAgentProvider", provider);
  return provider;
}
