import type { AcpLifecyclePort, ClaudeLifecyclePort, CodexLifecyclePort, CopilotLifecyclePort, OpenCodeLifecyclePort } from "@mcode/providers";
import type { BoundaryRunner } from "@mcode/shared/effect";
import { Cause, Effect, Exit } from "effect";
import type { NativeProviderRegistry } from "../../features/providers/composition/provider-resources.js";

/** Keeps provider scope backstops and accepted output ahead of the ingress fence. */
export async function shutdownProviderResources(options: {
  providers: Pick<typeof NativeProviderRegistry.Service, "shutdown">;
  runner: Pick<BoundaryRunner<never>, "run">;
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
  await options.captureCleanupFailure(async () => {
    const stopped = await options.runner.run(Effect.exit(options.providers.shutdown()));
    if (Exit.isFailure(stopped)) {
      // Retain the shutdown boundary's aggregate of underlying adapter failures.
      throw new AggregateError(stopped.cause.reasons.map((reason) => Cause.isFailReason(reason)
        ? reason.error.cause : Cause.squash(Cause.fromReasons([reason]))), "Provider shutdown failed");
    }
  });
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
