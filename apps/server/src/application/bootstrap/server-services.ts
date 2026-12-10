import { WinstonLoggerLive } from "@mcode/shared";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { makeAcpLifecycleLayer, makeClaudeLifecycleLayer, makeCodexLifecycleLayer, makeCopilotLifecycleLayer, makeOpenCodeLifecycleLayer } from "@mcode/providers";
import { Layer, type Scope } from "effect";
import { DatabaseWriterLive, EnvironmentLive, MemoryPressureLive, UtilityCompletionLive } from "../composition/container.js";
import { SettingsLive } from "../../features/settings/settings-service.js";
import { launchTelemetry } from "../../runtime/diagnostics/launch-telemetry.js";
import { serverDiagnosticsLayer } from "../../runtime/diagnostics/server-diagnostics.js";
import { ContainmentPolling } from "../../runtime/process/containment/containment-polling.js";
import { ProcessStartWorkerClient, sharedProcessStartWorkerClient } from "../../runtime/process/process-start-worker-client.js";
import { WindowsProcessScopeFactory } from "../../runtime/process/containment/windows-process-scope.js";
import { ActionPortMonitorsLive } from "../../features/projects/environment/action-port-monitor.js";
import { PtyHostSupervisorsLive } from "../../features/terminal/host/pty-host-supervisor.js";
import { SessionOccupancyLive } from "../../features/session-occupancy/session-occupancy-registry.js";
import { NativeProviderRegistry, ProviderResources } from "../../features/providers/composition/provider-resources.js";
import { AgentFeatureResources } from "../../features/agents/composition/agent-feature-effects.js";

/** Builds the bootstrap's shared resource owners, with a late diagnostics scope. */
export function makeServerServices(options: {
  diagnosticsScope: Scope.Closeable;
  telemetry?: typeof launchTelemetry;
  processStartClient?: ProcessStartWorkerClient;
  utilityCompletion?: typeof UtilityCompletionLive;
}) {
  const serverServices = Layer.mergeAll(
    AgentFeatureResources.layer(),
    NativeProviderRegistry.layer().pipe(Layer.provideMerge(ProviderResources.layer())),
    DatabaseWriterLive,
    SettingsLive,
    SessionOccupancyLive,
    WinstonLoggerLive,
    ProcessStartWorkerClient.layer(options.processStartClient ?? sharedProcessStartWorkerClient()),
    WindowsProcessScopeFactory.layer(hostRuntime),
    ContainmentPolling.layer(),
    ActionPortMonitorsLive,
    PtyHostSupervisorsLive,
    (options.utilityCompletion ?? UtilityCompletionLive).pipe(Layer.provide(SettingsLive)),
    serverDiagnosticsLayer(options.telemetry ?? launchTelemetry, options.diagnosticsScope),
  );
  return Layer.mergeAll(
    serverServices,
    MemoryPressureLive.pipe(Layer.provide(serverServices)),
    EnvironmentLive.pipe(Layer.provide(serverServices)),
    makeCodexLifecycleLayer(),
    makeClaudeLifecycleLayer(),
    makeAcpLifecycleLayer(),
    makeCopilotLifecycleLayer(),
    makeOpenCodeLifecycleLayer(),
  );
}
