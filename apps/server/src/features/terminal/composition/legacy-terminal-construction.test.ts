import * as NodeOS from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { EnvService } from "../../../runtime/environment/env-service.js";
import { ProtectedEnvStore } from "../../../runtime/environment/protected-env-store.js";
import { ShellEnvResolver } from "../../../runtime/environment/shell-env-resolver.js";
import { FakeGitExecutor } from "../../projects/git/execution/fake-git-executor.js";
import { GitWorktreeService } from "../../projects/git/git-worktree-service.js";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { SettingsService } from "../../settings/settings-service.js";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { createThreadPersistenceTestRuntime } from "../../thread-control/testing/thread-persistence-test-runtime.js";
import { InMemoryPtyHostAdapter } from "../testing/in-memory-pty-host-adapter.js";
import { createTerminalPreferences } from "./create-terminal-preferences.js";
import { createLegacyTerminalServices } from "./legacy-terminal-services.js";

afterEach(() => vi.restoreAllMocks());

async function dependencies() {
  const persistence = createThreadPersistenceTestRuntime();
  await persistence.writer.whenReady();
  const workspaces = new WorkspaceRepo(persistence.reader, persistence.writer);
  const git = new FakeGitExecutor();
  const settings = new SettingsService();
  await settings.load();
  const { profiles } = createTerminalPreferences({
    database: persistence.reader, writer: persistence.writer, settings, hostRuntime,
  });
  const environment = new EnvService(new ShellEnvResolver(hostRuntime, async () => {
    throw new Error("Construction must not launch a shell");
  }), new ProtectedEnvStore());
  return {
    threads: new ThreadRepo(persistence.reader, persistence.writer), workspaces,
    gitWorktrees: new GitWorktreeService(workspaces, git, hostRuntime),
    settings, environment, profiles, hostRuntime,
    host: new InMemoryPtyHostAdapter("1", "windows"),
  };
}

describe("legacy terminal construction", () => {
  it("retains the exact owner and backend instances across repeated access", async () => {
    const inputs = await dependencies();
    const profiles = { resolveLaunchProfile: vi.fn(async () => ({
      requestedProfileId: "automatic" as const,
      resolvedProfile: { id: "certified:windows-powershell-7", name: "PowerShell 7", executable: "pwsh.exe",
        arguments: [], source: "certified" as const, platform: "windows" as const },
    })) };
    const services = createLegacyTerminalServices({ ...inputs, profiles });
    const terminal = services.terminal;
    const backend = services.backend;
    try {
      const workspace = await inputs.workspaces.create("Shared terminal", NodeOS.homedir());
      const thread = await inputs.threads.create(workspace.id, "Shared terminal", "direct", "main");
      const session = await backend.create(thread.id);
      expect(profiles.resolveLaunchProfile).toHaveBeenCalledExactlyOnceWith({ workspaceId: workspace.id });
      expect(terminal.listActiveSessions()).toMatchObject([{ ptyId: session.ptyId, threadId: thread.id }]);
      await terminal.kill(session.ptyId);
      expect(backend.listActiveSessions()).toEqual([]);
      await expect(backend.create("missing-thread")).rejects.toThrow();
      expect(backend.listActiveSessions()).toEqual([]);
    } finally {
      await services.terminal.shutdown();
      await inputs.settings.dispose();
    }
  });

  it("constructs without metadata and starts the injected host only for a valid terminal request", async () => {
    const inputs = await dependencies();
    const start = vi.spyOn(inputs.host, "start");
    const create = vi.spyOn(inputs.host, "create");
    const services = createLegacyTerminalServices(inputs);
    const launch: Parameters<typeof services.terminal.create>[1] = {
      executable: "pwsh.exe", arguments: [], requestedProfileId: "automatic",
      resolvedProfile: {
        id: "certified:windows-powershell-7", name: "PowerShell 7", executable: "pwsh.exe",
        arguments: [], source: "certified", platform: "windows",
      },
    };
    try {
      expect(start).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      await expect(services.terminal.create("missing-thread", launch)).rejects.toThrow();
      expect(services.backend.listActiveSessions()).toEqual([]);
      expect(start).not.toHaveBeenCalled();
      const session = await services.terminal.create("home", launch);
      expect(session).toMatchObject({ cwd: NodeOS.homedir(), threadId: "home", shell: "pwsh" });
      expect(services.backend.listActiveSessions()).toMatchObject([{
        ptyId: session.ptyId, threadId: "home", cwd: NodeOS.homedir(), shell: "pwsh",
        kind: "shell", state: "running", exitCode: null,
      }]);
      expect(start).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0]?.[0]).toMatchObject({
        cwd: NodeOS.homedir(), launch: { resolvedProfile: { executable: "pwsh.exe" } },
      });
    } finally {
      await services.terminal.shutdown();
      await inputs.settings.dispose();
    }
  });
});
