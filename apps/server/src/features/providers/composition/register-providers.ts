import { providerRecordingProcesses } from "../../replay/provider-replay-runtime.js";
import type { BoundaryRunner } from "@mcode/shared/effect";
import { Effect } from "effect";
import type { ProviderFactoryInput, ProviderHostPorts } from "@mcode/providers";
import type { SettingsService } from "../../settings/settings-service.js";
import type { SkillService } from "../../agents/skills/catalog/skill-service.js";
import type { WindowsProcessScopeFactory } from "../../../runtime/process/containment/windows-process-scope.js";
import { registerClaudeProvider } from "./claude-provider-registration.js";
import { registerCodexProvider } from "./codex-provider-registration.js";
import { registerCopilotProvider } from "./copilot-provider-registration.js";
import { registerCursorProvider } from "./cursor-provider-registration.js";
import { registerDevinProvider } from "./devin-provider-registration.js";
import { registerOpenCodeProvider } from "./opencode-provider-registration.js";
import { createCopilotLaunchPort } from "./copilot-launch.js";
import { CursorAdminUsageSource } from "../adapters/cursor/usage/cursor-admin-usage-source.js";
import { CursorCliUsageEmailResolver } from "../adapters/cursor/usage/cursor-cli-usage-email.js";
import { SessionOccupancyEffects, SessionOccupancyLive, SessionOccupancyRegistry } from "../../session-occupancy/session-occupancy-registry.js";

import { ProviderResources } from "./provider-resources.js";
import {
  logProviderEventIngressDiagnostic,
  ProviderEventIngress,
} from "./provider-event-ingress.js";

/** Build provider ingress and lookup on the existing provider lifetime. */
export async function createProviderComposition(effectRunner: BoundaryRunner<never>, services: { sessionOccupancy?: SessionOccupancyRegistry; providerResources?: typeof ProviderResources.Service } = {}): Promise<{
  resources: typeof ProviderResources.Service;
  occupancy: SessionOccupancyRegistry;
  ingress: ProviderEventIngress;
}> {
  const resources = services.providerResources ?? ProviderResources.make();
  const occupancy = services.sessionOccupancy
    ?? await effectRunner.run(Effect.provide(SessionOccupancyEffects, SessionOccupancyLive));
  return { resources, occupancy, ingress: new ProviderEventIngress(logProviderEventIngressDiagnostic, resources, effectRunner) };
}
/** Build each native adapter once, in acquisition order, without starting a provider process. */
export function createProviderAdapters(deps: {
  host: ProviderHostPorts; settings: Pick<SettingsService, "get">;
  skills: Pick<SkillService, "list">;
  attachments: NonNullable<ProviderFactoryInput["codex"]>["attachments"];
  catalog: NonNullable<ProviderFactoryInput["codex"]>["catalog"];
  processScopes: Pick<WindowsProcessScopeFactory, "create">; resources: typeof ProviderResources.Service;
}) {
  const { settings, skills, resources } = deps;
  const host = { ...deps.host, processes: providerRecordingProcesses(deps.host.processes) };
  const claude = registerClaudeProvider(() => ({
    configuration: {
      get cliPath() { return settings.get().provider.cli.claude || "claude"; },
      idleSessionTtlMs: 10 * 60 * 1_000,
    },
    host, claude: { skills },
  }), resources);
  const codex = registerCodexProvider(() => ({
    configuration: { cliPath: "codex", idleSessionTtlMs: 10 * 60 * 1_000 }, host,
    codex: {
      settings: { get: () => ({ cliPath: settings.get().provider.cli.codex || "codex" }) },
      attachments: deps.attachments, catalog: deps.catalog,
    },
  }), resources);
  const copilot = registerCopilotProvider(() => ({
    configuration: { cliPath: "copilot", idleSessionTtlMs: 10 * 60 * 1_000 }, host,
    copilot: { launch: createCopilotLaunchPort(settings, host) },
  }), resources);
  const cursorSettings = settings.get();
  // The CLI-derived email resolver remains lazy, so construction performs no probe.
  const cursorUsageEmailResolver = new CursorCliUsageEmailResolver({
    cliPath: () => settings.get().provider.cli.cursor || "cursor-agent", platform: host.runtime.platform,
  });
  const cursorUsage = new CursorAdminUsageSource({
    apiKey: () => process.env.MCODE_CURSOR_ADMIN_API_KEY,
    usageEmail: () => cursorUsageEmailResolver.resolve(),
  });
  const cursor = registerCursorProvider(() => ({
    configuration: {
      cliPath: cursorSettings.provider.cli.cursor || "cursor-agent",
      idleSessionTtlMs: cursorSettings.provider.cursor.idleSessionTtlMinutes * 60 * 1_000,
    },
    host, cursor: { settings: { get: () => settings.get() }, skills },
  }), resources);
  const devin = registerDevinProvider(() => ({
    configuration: {
      cliPath: cursorSettings.provider.cli.devin || "devin",
      // Devin mode is session-scoped config, so a long idle window is safe.
      idleSessionTtlMs: 20 * 60 * 1_000,
    },
    host, devin: { settings: { get: () => settings.get() } },
  }), resources);
  const opencode = registerOpenCodeProvider(() => ({
    configuration: { cliPath: "opencode", idleSessionTtlMs: 10 * 60 * 1_000 }, host,
    opencode: {
      settings: { get: () => settings.get() },
      processScope: { create: () => host.runtime.platform === "win32" ? deps.processScopes.create() : null },
    },
  }), resources);
  return { claude, codex, copilot, cursor, devin, opencode, cursorUsage };
}
