import { Lifecycle, type DependencyContainer } from "tsyringe";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import type { BoundaryRunner } from "@mcode/shared/effect";
import type { AcpLifecyclePort, ClaudeLifecyclePort, CodexLifecyclePort, CopilotLifecyclePort, OpenCodeLifecyclePort } from "@mcode/providers";
import { Effect } from "effect";
import { SessionOccupancyEffects, SessionOccupancyLive, SessionOccupancyRegistry } from "../../session-occupancy/session-occupancy-registry.js";

import { ProviderRegistry } from "./provider-registry.js";
import { ProviderResources } from "./provider-resources.js";
import { createProviderHostPorts, PROVIDER_TURN_PORT, type HostTurnSink } from "./provider-host-ports.js";
import { BrowserAutomationSessionLease } from "../../browser-automation/index.js";
import { McodeMcpServer, McodeProviderPort, McodeSessionAuthority } from "../../mcode-mcp/index.js";
import { WorkerOwnedTurnRuntime } from "../../agents/execution/worker-owned-turn-runtime.js";
import { ScopedPreGrantService } from "../../agents/permissions/scoped-pre-grant.js";
import { EnvService } from "../../../runtime/environment/env-service.js";
import type { JobObject } from "../../../runtime/process/containment/job-object.js";
import {
  logProviderEventIngressDiagnostic,
  PROVIDER_EVENT_INGRESS_DIAGNOSTIC_SINK,
  ProviderEventIngress,
  type ProviderEventIngressDiagnosticSink,
} from "./provider-event-ingress.js";

/** Register provider adapters, the provider registry, and provider host ports. */
export async function registerProviderAdapters(container: DependencyContainer, effectRunner: BoundaryRunner<never>, services: { sessionOccupancy?: SessionOccupancyRegistry; providerResources?: typeof ProviderResources.Service } = {}, codexLifecycle?: CodexLifecyclePort, claudeLifecycle?: ClaudeLifecyclePort, acpLifecycle?: AcpLifecyclePort, copilotLifecycle?: CopilotLifecyclePort, opencodeLifecycle?: OpenCodeLifecyclePort): Promise<void> {
  const resources = services.providerResources ?? ProviderResources.make();
  container.registerInstance(ProviderResources.key, resources);
  const occupancy = services.sessionOccupancy
    ?? await effectRunner.run(Effect.provide(SessionOccupancyEffects, SessionOccupancyLive));
  container.registerInstance(SessionOccupancyRegistry, occupancy);
  container.register(
    ProviderEventIngress,
    { useClass: ProviderEventIngress },
    { lifecycle: Lifecycle.Singleton },
  );
  container.register<ProviderEventIngressDiagnosticSink>(
    PROVIDER_EVENT_INGRESS_DIAGNOSTIC_SINK,
    { useValue: logProviderEventIngressDiagnostic },
  );
  container.register(ProviderRegistry, {
    useFactory: (c) => resources.registry(c.resolveAll("IAgentProvider")),
  });
  container.register("IProviderRegistry", {
    useFactory: (c) => c.resolve(ProviderRegistry),
  });
  container.register("ProviderHostPorts", {
    useFactory: (c) => createProviderHostPorts({
      effect: { runner: effectRunner, codexLifecycle, claudeLifecycle, acpLifecycle, copilotLifecycle, opencodeLifecycle },
      occupancy: c.resolve(SessionOccupancyRegistry),
      runtime: hostRuntime,
      envService: c.resolve(EnvService),
      jobObject: c.resolve<JobObject>("JobObject"),
      browser: c.resolve(BrowserAutomationSessionLease),
      mcode: new McodeProviderPort({
        authority: c.resolve(McodeSessionAuthority),
        // The server is built after the host ports, so it is resolved when a Provider attaches.
        server: () => c.resolve(McodeMcpServer),
        isBrowserConfigured: () => c.resolve(BrowserAutomationSessionLease).isConfigured(),
      }),
      grants: c.resolve(ScopedPreGrantService),
      ingress: c.resolve(ProviderEventIngress),
      eventOwnership: c.resolve(WorkerOwnedTurnRuntime).providerEvents,
      turns: () => c.resolve<HostTurnSink>(PROVIDER_TURN_PORT),
    }),
  });
}
