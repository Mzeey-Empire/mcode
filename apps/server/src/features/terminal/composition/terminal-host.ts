import { TERMINAL_MAX_SESSIONS } from "@mcode/contracts/models/terminal";
import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import type { Scope } from "effect";
import type { TerminalBackend } from "../backends/terminal-backend.js";
import type { PtyHostCleanupLedger } from "../cleanup/terminal-cleanup-ledger.js";
import { TerminalDiagnosticsService } from "../diagnostics/terminal-diagnostics-service.js";
import { resolvePtyHostEntryPath, resolvePtyHostExecutable } from "../host/pty-host-child.js";
import type { TerminalIoWorker } from "../io/worker-pty-host-child.js";
import { PtyHostSupervisor } from "../host/pty-host-supervisor.js";
import { terminalPlatform } from "../terminal-platform.js";

/** Builds the terminal host without starting its child process. */
export function createTerminalHost(inputs: {
  runtime: HostRuntime;
  cleanupLedger: PtyHostCleanupLedger;
  io: TerminalIoWorker;
  scope?: Scope.Scope;
}): PtyHostSupervisor {
  return new PtyHostSupervisor({
    scope: inputs.scope,
    platform: terminalPlatform(inputs.runtime.platform),
    cleanupLedger: inputs.cleanupLedger,
    commands: inputs.io,
    spawnHost: (hostGeneration) => inputs.io.spawnHost({
      platform: inputs.runtime.platform,
      architecture: inputs.runtime.architecture,
      entryPath: resolvePtyHostEntryPath(process.argv[1] ?? process.cwd(), process.env),
      executablePath: resolvePtyHostExecutable(process.env),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    }, hostGeneration),
  });
}

/** Builds diagnostics against the selected terminal backend and its host. */
export function createTerminalDiagnostics(inputs: {
  terminal: TerminalBackend;
  host: PtyHostSupervisor;
}): TerminalDiagnosticsService {
  return new TerminalDiagnosticsService({
    backend: () => "legacy",
    health: () => ({
      contractVersion: 1,
      state: inputs.host.health().state,
      hostGeneration: inputs.host.health().hostGeneration,
      activeSessions: Math.min(inputs.terminal.listActiveSessions().length, TERMINAL_MAX_SESSIONS),
      ...inputs.host.diagnostics(),
    }),
  });
}
