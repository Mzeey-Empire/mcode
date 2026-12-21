import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import type { TerminalResolvedProfile, TerminalScope } from "@mcode/contracts/models/terminal";
import { TerminalCommandService } from "../../commands/terminal-command-service.js";
import {
  resolveTerminalScope,
  TerminalScopeResolutionError,
  type TerminalScopeResolverDependencies,
} from "../terminal-scope.js";

const workspaceId = "00000000-0000-4000-8000-000000000001";
const otherWorkspaceId = "00000000-0000-4000-8000-000000000003";
const threadId = "00000000-0000-4000-8000-000000000002";
const profile: TerminalResolvedProfile = {
  id: "certified:linux-bash",
  name: "Bash",
  executable: "bash",
  arguments: [],
  source: "certified",
  platform: "linux",
};

let root = "";

beforeEach(async () => {
  root = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "mcode-terminal-scope-"));
});

afterEach(async () => {
  await NodeFSPromises.rm(root, { recursive: true, force: true });
});

function dependencies(options: {
  readonly workspacePath: string;
  readonly worktreePath?: string | null;
  readonly threadWorkspaceId?: string;
}): TerminalScopeResolverDependencies {
  return {
    workspaces: { findById: (id) => id === workspaceId ? { id, path: options.workspacePath } : null },
    threads: {
      findById: (id) => id === threadId
        ? {
          id,
          workspace_id: options.threadWorkspaceId ?? workspaceId,
          mode: options.worktreePath ? "worktree" : "direct",
          worktree_path: options.worktreePath ?? null,
        }
        : null,
    },
    resolveWorkingDir: (workspacePath, _mode, worktreePath) => worktreePath ?? workspacePath,
  };
}

const workspaceScope: TerminalScope = { kind: "workspace", workspaceId };
const threadScope: TerminalScope = { kind: "thread", workspaceId, threadId };

describe("resolveTerminalScope", () => {
  it("resolves a workspace scope to its existing directory", async () => {
    await expect(resolveTerminalScope(workspaceScope, dependencies({ workspacePath: root }))).resolves.toBe(root);
  });

  it("resolves a Thread scope to the checkout chosen for that Thread", async () => {
    const worktree = NodePath.join(root, "worktree");
    await NodeFSPromises.mkdir(worktree);
    await expect(resolveTerminalScope(threadScope, dependencies({ workspacePath: root, worktreePath: worktree })))
      .resolves.toBe(worktree);
  });

  it("refuses a directory that does not exist", async () => {
    const missing = NodePath.join(root, "missing");
    const refusal = resolveTerminalScope(workspaceScope, dependencies({ workspacePath: missing }));
    await expect(refusal).rejects.toBeInstanceOf(TerminalScopeResolutionError);
    await expect(refusal).rejects.toThrow("The Terminal scope is invalid");
  });

  it("refuses a Thread whose own checkout is missing even when the workspace exists", async () => {
    const missing = NodePath.join(root, "removed-worktree");
    await expect(resolveTerminalScope(threadScope, dependencies({ workspacePath: root, worktreePath: missing })))
      .rejects.toBeInstanceOf(TerminalScopeResolutionError);
  });

  it("refuses a path that is a file", async () => {
    const file = NodePath.join(root, "not-a-directory");
    await NodeFSPromises.writeFile(file, "content");
    await expect(resolveTerminalScope(workspaceScope, dependencies({ workspacePath: file })))
      .rejects.toBeInstanceOf(TerminalScopeResolutionError);
  });

  it("refuses a relative path even when it exists", async () => {
    await expect(resolveTerminalScope(workspaceScope, dependencies({ workspacePath: "." })))
      .rejects.toBeInstanceOf(TerminalScopeResolutionError);
  });

  it("refuses a Thread owned by another workspace", async () => {
    await expect(resolveTerminalScope(threadScope, dependencies({ workspacePath: root, threadWorkspaceId: otherWorkspaceId })))
      .rejects.toBeInstanceOf(TerminalScopeResolutionError);
  });

  it("refuses the home scope because it has no checkout", async () => {
    await expect(resolveTerminalScope({ kind: "home" }, dependencies({ workspacePath: root })))
      .rejects.toBeInstanceOf(TerminalScopeResolutionError);
  });
});

describe("TerminalCommandService scope refusal", () => {
  function commandService(workspacePath: string) {
    const resolveLaunchProfile = vi.fn(async () => ({
      requestedProfileId: "automatic" as const,
      resolvedProfile: profile,
    }));
    const settings = getDefaultSettings();
    const service = new TerminalCommandService({
      platform: "linux",
      profiles: { resolveLaunchProfile },
      env: { getEnv: () => ({}) },
      settings: { get: () => settings },
      ...dependencies({ workspacePath }),
    });
    return { service, resolveLaunchProfile };
  }
  const request = { scope: threadScope, script: "bun run setup", timeoutMs: 1_000 };

  it("reports a missing checkout as unavailable before it resolves a profile", async () => {
    const { service, resolveLaunchProfile } = commandService(NodePath.join(root, "missing"));
    await expect(service.prepare(request)).resolves.toEqual({
      kind: "unavailable",
      snapshot: { checkoutPath: null, terminal: null },
      output: "The current Thread checkout is unavailable",
    });
    expect(resolveLaunchProfile).not.toHaveBeenCalled();
  });

  it("reports a file in place of the checkout as unavailable", async () => {
    const file = NodePath.join(root, "not-a-directory");
    await NodeFSPromises.writeFile(file, "content");
    const { service, resolveLaunchProfile } = commandService(file);
    await expect(service.prepare(request)).resolves.toMatchObject({
      kind: "unavailable",
      snapshot: { checkoutPath: null, terminal: null },
      output: "The current Thread checkout is unavailable",
    });
    expect(resolveLaunchProfile).not.toHaveBeenCalled();
  });

  it("propagates the filesystem error when the checkout links to itself", async () => {
    const loop = NodePath.join(root, "loop");
    await NodeFSPromises.symlink(loop, loop, process.platform === "win32" ? "junction" : "dir");
    const { service } = commandService(loop);
    await expect(service.prepare(request)).rejects.toMatchObject({ syscall: "stat", path: loop });
  });

  it("prepares a command rooted in an existing checkout", async () => {
    const { service } = commandService(root);
    const prepared = await service.prepare(request);
    expect(prepared.kind).toBe("ready");
    if (prepared.kind !== "ready") return;
    expect(prepared.command.snapshot.checkoutPath).toBe(root);
    await prepared.command.close();
  });
});
