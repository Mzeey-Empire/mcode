import { createClaudeProvider, type NativeClaudeProviderBoundary, type ProviderFactoryInput } from "@mcode/providers";
import type { ProviderResources } from "./provider-resources.js";

/** Construct the single native Claude adapter in the provider lifetime. */
export function registerClaudeProvider(
  input: () => ProviderFactoryInput,
  resources: Pick<typeof ProviderResources.Service, "register">,
): NativeClaudeProviderBoundary {
  return resources.register(() => createClaudeProvider(input()));
}
