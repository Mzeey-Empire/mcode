import { createCodexProvider, type NativeCodexProviderBoundary, type ProviderFactoryInput } from "@mcode/providers";
import type { ProviderResources } from "./provider-resources.js";

/** Construct the single native Codex adapter in the provider lifetime. */
export function registerCodexProvider(
  input: () => ProviderFactoryInput,
  resources: Pick<typeof ProviderResources.Service, "register">,
): NativeCodexProviderBoundary {
  return resources.register(() => createCodexProvider(input()));
}
