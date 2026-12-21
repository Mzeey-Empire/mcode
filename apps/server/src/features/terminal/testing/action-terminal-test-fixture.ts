import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import { vi } from "vitest";
import { SettingsSchema } from "@mcode/contracts/models/settings";
import { type TerminalResolvedProfile } from "@mcode/contracts/models/terminal";
import { TerminalCommandService } from "../commands/terminal-command-service.js";
import { TerminalService } from "../backends/legacy/terminal-service.js";
import { LegacyTerminalBackend } from "../backends/legacy/legacy-terminal-backend.js";
import type { PtyHostAdapter } from "../host/pty-host-adapter.js";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { GitWorktreeService } from "../../projects/git/git-worktree-service.js";
import { FakeGitExecutor } from "../../projects/git/execution/fake-git-executor.js";
import { createThreadPersistenceTestRuntime } from "../../thread-control/testing/thread-persistence-test-runtime.js";
import { SettingsService } from "../../settings/settings-service.js";
import { EnvService } from "../../../runtime/environment/env-service.js";
import { ShellEnvResolver } from "../../../runtime/environment/shell-env-resolver.js";
import { ProtectedEnvStore } from "../../../runtime/environment/protected-env-store.js";

/** Stable fixture scope accepted by the real host protocol. */
export const ACTION_TEST_THREAD = "00000000-0000-4000-8000-000000000001";
/** Stable fixture workspace accepted by command preparation. */
export const ACTION_TEST_WORKSPACE = "00000000-0000-4000-8000-000000000002";

/** Composes real terminal services around a supplied host and an isolated checkout. */
export function actionTerminalTestFixture(host: PtyHostAdapter, cwd: string, profile: TerminalResolvedProfile) {
  const persistence = createThreadPersistenceTestRuntime();
  persistence.database.prepare("INSERT INTO workspaces (id, name, path) VALUES (?, 'Fixture', ?)")
    .run(ACTION_TEST_WORKSPACE, cwd);
  persistence.database.prepare("INSERT INTO threads (id, workspace_id, title, mode, branch) VALUES (?, ?, 'Fixture', 'direct', 'main')")
    .run(ACTION_TEST_THREAD, ACTION_TEST_WORKSPACE);
  const threads = new ThreadRepo(persistence.reader, persistence.writer);
  const workspaces = new WorkspaceRepo(persistence.reader, persistence.writer);
  const profiles = { resolveLaunchProfile: async () => ({ requestedProfileId: "automatic" as const, resolvedProfile: profile }) };
  const settings = new SettingsService();
  vi.spyOn(settings, "get").mockReturnValue(SettingsSchema().parse({}));
  vi.spyOn(settings, "on").mockReturnValue(() => undefined);
  const hostRuntime: HostRuntime = {
    platform: profile.platform === "windows" ? "win32" : "linux", architecture: "x64", nodeAbi: "fixture",
  };
  const env = new EnvService(new ShellEnvResolver(hostRuntime, async () => ({ stdout: "", stderr: "" })), new ProtectedEnvStore());
  vi.spyOn(env, "getEnv").mockImplementation(() => Object.fromEntries(
    Object.entries(process.env).flatMap(([name, value]) =>
      value === undefined || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) ? [] : [[name, value]]),
  ));
  const gitWorktrees = new GitWorktreeService(workspaces, new FakeGitExecutor(), hostRuntime);
  const terminals = new TerminalService(
    threads, workspaces, gitWorktrees, settings, env, host,
  );
  const backend = new LegacyTerminalBackend(terminals, threads, profiles, hostRuntime);
  const commands = new TerminalCommandService({
    threads, workspaces, profiles, settings, env,
    platform: profile.platform === "windows" ? "win32" : "linux", resolveWorkingDir: () => cwd,
  });
  return { persistence, threads, workspaces, terminals, backend, commands };
}
