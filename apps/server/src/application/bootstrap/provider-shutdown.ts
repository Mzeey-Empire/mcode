import type { AcpLifecyclePort, ClaudeLifecyclePort, CodexLifecyclePort, CopilotLifecyclePort, OpenCodeLifecyclePort } from "@mcode/providers";

/** Keeps provider scope backstops and accepted output ahead of the ingress fence. */
export async function shutdownProviderResources(options: {
  providers: { shutdown(): Promise<void> };
  codexLifecycle: Pick<CodexLifecyclePort, "close">;
  claudeLifecycle?: Pick<ClaudeLifecyclePort, "close">;
  acpLifecycle?: Pick<AcpLifecyclePort, "close">;
  copilotLifecycle?: Pick<CopilotLifecyclePort, "close">;
  opencodeLifecycle?: Pick<OpenCodeLifecyclePort, "close">;
  ingress: { stopAdmissionAndDrain(): Promise<void> };
  setPhase: (phase: string) => void;
  captureCleanupFailure: (cleanup: () => Promise<void>) => Promise<void>;
}): Promise<void> {
  options.setPhase("shutdown providers");
  await options.captureCleanupFailure(() => options.providers.shutdown());
  await options.captureCleanupFailure(() => options.codexLifecycle.close());
  const claudeLifecycle = options.claudeLifecycle;
  if (claudeLifecycle) await options.captureCleanupFailure(() => claudeLifecycle.close());
  const acpLifecycle = options.acpLifecycle;
  if (acpLifecycle) await options.captureCleanupFailure(() => acpLifecycle.close());
  const copilotLifecycle = options.copilotLifecycle;
  if (copilotLifecycle) await options.captureCleanupFailure(() => copilotLifecycle.close());
  const opencodeLifecycle = options.opencodeLifecycle;
  if (opencodeLifecycle) await options.captureCleanupFailure(() => opencodeLifecycle.close());
  options.setPhase("shutdown provider event workers");
  await options.captureCleanupFailure(() => options.ingress.stopAdmissionAndDrain());
}
