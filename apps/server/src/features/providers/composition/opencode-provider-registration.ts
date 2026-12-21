import { createOpenCodeProvider, type OpenCodeProviderBoundary, type ProviderFactoryInput } from "@mcode/providers";
import type { ProviderResources } from "./provider-resources.js";

/** Construct the single native OpenCode adapter in the provider lifetime. */
export function registerOpenCodeProvider(
  input: () => ProviderFactoryInput,
  resources: Pick<typeof ProviderResources.Service, "register">,
): OpenCodeProviderBoundary {
  return resources.register(() => createOpenCodeProvider(input()));
}
