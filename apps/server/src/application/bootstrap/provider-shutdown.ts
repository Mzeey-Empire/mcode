import type { CodexLifecyclePort } from "@mcode/providers";

/** Keeps Codex's scope backstop and accepted output ahead of the ingress fence. */
export async function shutdownProviderResources(options: {
  providers: { shutdown(): Promise<void> };
  codexLifecycle: Pick<CodexLifecyclePort, "close">;
  ingress: { stopAdmissionAndDrain(): Promise<void> };
  setPhase: (phase: string) => void;
  captureCleanupFailure: (cleanup: () => Promise<void>) => Promise<void>;
}): Promise<void> {
  options.setPhase("shutdown providers");
  await options.captureCleanupFailure(() => options.providers.shutdown());
  await options.captureCleanupFailure(() => options.codexLifecycle.close());
  options.setPhase("shutdown provider event workers");
  await options.captureCleanupFailure(() => options.ingress.stopAdmissionAndDrain());
}
