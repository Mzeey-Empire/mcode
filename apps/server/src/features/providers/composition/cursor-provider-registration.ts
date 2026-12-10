import { createCursorProvider, type CursorProviderBoundary, type ProviderFactoryInput } from "@mcode/providers";
import type { ProviderResources } from "./provider-resources.js";

/** Register the single native Cursor adapter under its server tokens. */
export function registerCursorProvider(
  registry: { registerInstance(token: "NativeAgentProvider", provider: CursorProviderBoundary): unknown },
  input: ProviderFactoryInput,
  resources?: Pick<typeof ProviderResources.Service, "registerNative">,
): CursorProviderBoundary {
  const provider = createCursorProvider(input);
  resources?.registerNative(provider);
  registry.registerInstance("NativeAgentProvider", provider);
  return provider;
}
