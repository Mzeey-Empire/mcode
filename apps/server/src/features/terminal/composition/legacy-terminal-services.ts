import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import { EnvService } from "../../../runtime/environment/env-service.js";
import { GitWorktreeService } from "../../projects/git/git-worktree-service.js";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { SettingsService } from "../../settings/settings-service.js";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { LegacyTerminalBackend } from "../backends/legacy/legacy-terminal-backend.js";
import { TerminalService } from "../backends/legacy/terminal-service.js";
import type { PtyHostAdapter } from "../host/pty-host-adapter.js";
import { TerminalProfileService } from "../profiles/terminal-profile-service.js";

/** Build the legacy terminal owner without starting its PTY host or any sessions. */
export function createLegacyTerminalServices(inputs: {
  threads: ThreadRepo;
  workspaces: WorkspaceRepo;
  gitWorktrees: GitWorktreeService;
  settings: SettingsService;
  environment: EnvService;
  host: PtyHostAdapter;
  profiles: Pick<TerminalProfileService, "resolveLaunchProfile">;
  hostRuntime: HostRuntime;
}) {
  const terminal = new TerminalService(
    inputs.threads, inputs.workspaces, inputs.gitWorktrees,
    inputs.settings, inputs.environment, inputs.host,
  );
  const backend = new LegacyTerminalBackend(terminal, inputs.threads, inputs.profiles, inputs.hostRuntime);
  return { terminal, backend };
}
