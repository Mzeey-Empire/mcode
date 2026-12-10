import { createDevinProvider, type DevinProviderBoundary, type ProviderFactoryInput } from "@mcode/providers";
import type { ProviderResources } from "./provider-resources.js";

/** Construct the single native Devin adapter in the provider lifetime. */
export function registerDevinProvider(
  input: () => ProviderFactoryInput,
  resources: Pick<typeof ProviderResources.Service, "register">,
): DevinProviderBoundary {
  return resources.register(() => createDevinProvider(input()));
}
