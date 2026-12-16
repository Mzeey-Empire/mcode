import { describe, expect, it } from "vitest";
import { projectRootTestFixture } from "../../../features/projects/composition/project-root-test-support.js";

describe("project, terminal preference and browser composition", () => {
  it("shares composed worktree persistence, preferences and profiles through the server graph", async () => {
    const { root, directory, construction } = await projectRootTestFixture();
    const workspaces = root.repositories.projects.workspaces;
    const worktrees = root.projects.worktreeRepository;
    const terminal = root.terminals;
    try {
      expect(construction.control.mock.calls[0]?.[0].worktrees).toBe(worktrees);
      expect(construction.terminals.mock.results[0]?.value.preferences).toBe(terminal.preferences);

      const workspace = await workspaces.create("composition-project", directory);
      expect(terminal.preferences.get(workspace.id)).toBeNull();
      await terminal.preferences.update(workspace.id, "certified:linux-bash");
      expect(root.terminals.preferences.get(workspace.id)?.defaultProfileId).toBe("certified:linux-bash");
      expect(await terminal.profiles.resolveLaunchProfile({ workspaceId: workspace.id })).toMatchObject({ requestedProfileId: "certified:linux-bash" });
      const prepared = await terminal.commands.prepare({ scope: { kind: "workspace", workspaceId: workspace.id }, script: "echo shared", timeoutMs: 1_000 });
      expect(prepared.kind).toBe("ready");
      if (prepared.kind === "ready") expect(prepared.command.snapshot.terminal.arguments).toContain("echo shared");
      const thread = await root.repositories.threads.threads.create(workspace.id, "Terminal sharing", "direct", "main");
      const session = await terminal.backend.create(thread.id);
      expect(terminal.terminal.listActiveSessions()).toMatchObject([{ ptyId: session.ptyId, threadId: thread.id }]);
      await terminal.terminal.kill(session.ptyId);
      expect(terminal.backend.listActiveSessions()).toEqual([]);
      await terminal.preferences.reset(workspace.id);
      expect(terminal.preferences.get(workspace.id)).toBeNull();
    } finally {
      await terminal.host.shutdown();
    }
  });

  it("shares the browser registry with its lease and observes revocation through either bridge", async () => {
    const { root } = await projectRootTestFixture();
    const browser = root.browserAutomation;
    try {
      expect(root.providerHost.browser.isConfigured()).toBe(false);
      expect(browser.sessionLease.claimsFor("codex", "mcode-session")).toBeNull();
      expect(browser.sessionLease.status()).toEqual({ active: 0, pending: 0 });
      expect(browser.sessionLease.credentials).toBe(browser.credentials);
      browser.sessionLease.configure({ worktreeIdentity: "composition-worktree" });
      expect(root.providerHost.browser.isConfigured()).toBe(true);
      const grant = root.providerHost.browser.issue({
        providerId: "codex",
        providerSessionId: "provider-session",
        mcodeSessionId: "mcode-session",
        threadId: "thread",
        workspaceId: "workspace",
        permissionCapability: "observe",
      });
      if (!grant) throw new Error("Configured browser lease must issue a credential");
      expect(browser.credentials.touch(grant.credentialId)?.threadId).toBe("thread");
      expect(root.providerHost.browser.revokeCredential(grant.credentialId)).toBe(true);
      expect(browser.sessionLease.claimsFor("codex", "mcode-session")).toBeNull();
      expect(browser.sessionLease.status()).toEqual({ active: 0, pending: 0 });
    } finally {
      browser.sessionLease.shutdown();

    }
  });
});
