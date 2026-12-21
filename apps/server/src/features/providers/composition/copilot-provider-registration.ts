import { createCopilotProvider, type NativeCopilotProviderBoundary, type ProviderFactoryInput } from "@mcode/providers";
import type { ProviderResources } from "./provider-resources.js";

/** Construct the single native Copilot adapter in the provider lifetime. */
export function registerCopilotProvider(
  input: () => ProviderFactoryInput,
  resources: Pick<typeof ProviderResources.Service, "register">,
): NativeCopilotProviderBoundary {
  return resources.register(() => createCopilotProvider(input()));
}
