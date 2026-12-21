import { createCursorProvider, type CursorProviderBoundary, type ProviderFactoryInput } from "@mcode/providers";
import type { ProviderResources } from "./provider-resources.js";

/** Construct the single native Cursor adapter in the provider lifetime. */
export function registerCursorProvider(
  input: () => ProviderFactoryInput,
  resources: Pick<typeof ProviderResources.Service, "register">,
): CursorProviderBoundary {
  return resources.register(() => createCursorProvider(input()));
}
