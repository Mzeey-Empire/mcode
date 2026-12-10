import { TerminalCommandService } from "../../features/terminal/commands/terminal-command-service.js";
import { createTerminalPreferences } from "../../features/terminal/composition/create-terminal-preferences.js";
import { createLegacyTerminalServices } from "../../features/terminal/composition/legacy-terminal-services.js";
import { createTerminalDiagnostics, createTerminalHost } from "../../features/terminal/composition/terminal-host.js";
import { TerminalIoWorker } from "../../features/terminal/io/worker-pty-host-child.js";
import type { TerminalDataChannelConfig } from "../../features/terminal/io/terminal-io-protocol.js";

/** Builds the terminal root without starting the host process or opening sessions. */
export function createServerTerminals(inputs: Parameters<typeof createTerminalPreferences>[0] &
  Omit<Parameters<typeof createLegacyTerminalServices>[0], "profiles" | "host"> & {
    pidRegistry: ConstructorParameters<typeof TerminalCommandService>[0]["pidRegistry"];
    dataChannel?: TerminalDataChannelConfig;
    cleanupLedger: Parameters<typeof createTerminalHost>[0]["cleanupLedger"];
    scope?: Parameters<typeof createTerminalHost>[0]["scope"];
    host?: ReturnType<typeof createTerminalHost>;
  }) {
  const preferences = createTerminalPreferences(inputs);
  let host = inputs.host;
  if (!host) {
    if (!inputs.dataChannel) throw new Error("Terminal host construction requires its data channel configuration");
    host = createTerminalHost({
      runtime: inputs.hostRuntime, cleanupLedger: inputs.cleanupLedger, scope: inputs.scope,
      io: new TerminalIoWorker(inputs.dataChannel, undefined, inputs.scope),
    });
  }
  const services = createLegacyTerminalServices({ ...inputs, profiles: preferences.profiles, host });
  const commands = new TerminalCommandService({
    platform: inputs.hostRuntime.platform, profiles: preferences.profiles,
    env: inputs.environment, settings: inputs.settings, workspaces: inputs.workspaces,
    threads: inputs.threads, pidRegistry: inputs.pidRegistry,
    resolveWorkingDir: (workspacePath, mode, worktreePath) =>
      inputs.gitWorktrees.resolveWorkingDir(workspacePath, mode, worktreePath),
  });
  const diagnostics = createTerminalDiagnostics({ terminal: services.backend, host });
  return { ...preferences, ...services, host, commands, diagnostics };
}
