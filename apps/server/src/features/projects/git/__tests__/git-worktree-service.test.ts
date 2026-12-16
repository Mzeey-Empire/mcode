import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { WorkspaceRepo } from "../../persistence/workspace-repo.js";
import type { WorktreeDirectoryRemover } from "../../worktrees/worktree-directory-remover.js";
import type { GitExecOptions, GitExecResult } from "../execution/types.js";
import { FakeGitExecutor } from "../execution/fake-git-executor.js";
import { GitWorktreeService } from "../git-worktree-service.js";
import { getManagedWorktreeBaseDir } from "../managed-worktree-paths.js";
import { NonCanonicalManagedWorktreePathError } from "../worktree-safety-service.js";

const pathExistsProbe = vi.hoisted(() => ({ afterCheck: undefined as ((path: string, present: boolean) => void) | undefined }));
vi.mock("../../../../shared/filesystem/path-existence.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../shared/filesystem/path-existence.js")>();
  return {
    pathExists: async (path: string) => {
      const present = await actual.pathExists(path);
      pathExistsProbe.afterCheck?.(path, present);
      return present;
    },
  };
});

const TEST_HOST_RUNTIME = { platform: "win32", architecture: "x64", nodeAbi: "127" } as const;

class InterferingGitExecutor extends FakeGitExecutor {
  constructor(private readonly interfere: (args: string[]) => void) {
    super();
  }

  override async exec(args: string[], opts?: GitExecOptions): Promise<GitExecResult> {
    const result = await super.exec(args, opts);
    this.interfere(args);
    return result;
  }
}

function managedTestRepository() {
  const repository = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-worktree-gap-"));
  const base = getManagedWorktreeBaseDir(repository);
  return {
    repository,
    base,
    cleanup: () => {
      NodeFS.rmSync(repository, { recursive: true, force: true });
      NodeFS.rmSync(base, { recursive: true, force: true });
    },
  };
}

describe("GitWorktreeService", () => {
  it("refuses a destination that appears while the branch lookup awaits Git", async () => {
    const { repository, base, cleanup } = managedTestRepository();
    const destination = NodePath.join(base, "appears");
    const gitExecutor = new InterferingGitExecutor((args) => {
      if (!args.includes("rev-parse")) return;
      NodeFS.mkdirSync(destination, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(destination, "precious.txt"), "user work");
    });
    const service = new GitWorktreeService({} as WorkspaceRepo, gitExecutor, TEST_HOST_RUNTIME);

    try {
      await expect(service.createWorktree(repository, "appears", "feature/appears"))
        .rejects.toThrow(`Worktree directory already exists: ${destination}`);

      expect(NodeFS.readFileSync(NodePath.join(destination, "precious.txt"), "utf8")).toBe("user work");
      expect(gitExecutor.calls.some((call) => call.args.includes("worktree"))).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("creates a managed worktree through Git with its creation timeout", async () => {
    const { repository, base, cleanup } = managedTestRepository();
    const gitExecutor = new FakeGitExecutor();
    gitExecutor.setResponse(["rev-parse", "--verify", "feature/created"], new Error("unknown revision"));
    const service = new GitWorktreeService({} as WorkspaceRepo, gitExecutor, TEST_HOST_RUNTIME);

    try {
      await expect(service.createWorktree(repository, "created", "feature/created")).resolves.toMatchObject({
        path: NodePath.join(base, "created"), branch: "feature/created", createdBranch: true,
      });

      const add = gitExecutor.calls.find((call) => call.args.includes("worktree") && call.args.includes("add"));
      expect(add?.args).toEqual(["-C", repository, "worktree", "add", NodePath.join(base, "created"), "-b", "feature/created"]);
      expect(add?.opts?.timeout).toBe(120_000);
    } finally {
      cleanup();
    }
  });

  it("refuses to create a worktree for a repository that is missing", async () => {
    const gitExecutor = new FakeGitExecutor();
    const service = new GitWorktreeService({} as WorkspaceRepo, gitExecutor, TEST_HOST_RUNTIME);
    const missing = NodePath.join(NodeOS.tmpdir(), `mcode-missing-repository-${Date.now()}`);

    await expect(service.createWorktree(missing, "never", "feature/never"))
      .rejects.toThrow(`Repository path does not exist: ${missing}`);
    expect(gitExecutor.calls).toHaveLength(0);
  });

  it("refuses a managed path that is swapped for a link while Git removes it", async ({ skip }) => {
    const { repository, base, cleanup } = managedTestRepository();
    const checkout = NodePath.join(base, "swapped");
    const outside = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-worktree-outside-"));
    NodeFS.writeFileSync(NodePath.join(outside, "outside.txt"), "not a worktree");
    const linkKind = process.platform === "win32" ? "junction" : "dir";
    const probe = NodePath.join(outside, "probe-link");
    try {
      NodeFS.symlinkSync(outside, probe, linkKind);
      NodeFS.rmSync(probe, { force: true });
    } catch {
      NodeFS.rmSync(outside, { recursive: true, force: true });
      skip();
      return;
    }
    NodeFS.mkdirSync(checkout, { recursive: true });
    let swapped = false;
    const gitExecutor = new InterferingGitExecutor((args) => {
      if (swapped || !args.includes("remove")) return;
      swapped = true;
      NodeFS.rmSync(checkout, { recursive: true, force: true });
      NodeFS.symlinkSync(outside, checkout, linkKind);
    });
    const remover = { remove: vi.fn().mockResolvedValue(undefined) };
    const service = new GitWorktreeService(
      {} as WorkspaceRepo, gitExecutor, TEST_HOST_RUNTIME, remover as unknown as WorktreeDirectoryRemover,
    );

    try {
      await expect(service.removeWorktree(repository, "swapped", {
        worktreePath: checkout, managedCanonicalOnly: true, deleteBranch: false,
      })).rejects.toBeInstanceOf(NonCanonicalManagedWorktreePathError);

      expect(remover.remove).not.toHaveBeenCalled();
      expect(swapped).toBe(true);
      expect(NodeFS.readFileSync(NodePath.join(outside, "outside.txt"), "utf8")).toBe("not a worktree");
    } finally {
      cleanup();
      NodeFS.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("refuses a user removal whose path is swapped for a link while Git removes it", async ({ skip }) => {
    const { repository, base, cleanup } = managedTestRepository();
    const checkout = NodePath.join(base, "user-swapped");
    const outside = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-worktree-outside-"));
    NodeFS.writeFileSync(NodePath.join(outside, "outside.txt"), "not a worktree");
    const linkKind = process.platform === "win32" ? "junction" : "dir";
    const probe = NodePath.join(outside, "probe-link");
    try {
      NodeFS.symlinkSync(outside, probe, linkKind);
      NodeFS.rmSync(probe, { force: true });
    } catch {
      NodeFS.rmSync(outside, { recursive: true, force: true });
      skip();
      return;
    }
    NodeFS.mkdirSync(checkout, { recursive: true });
    let swapped = false;
    const gitExecutor = new InterferingGitExecutor((args) => {
      if (swapped || !args.includes("remove")) return;
      swapped = true;
      NodeFS.rmSync(checkout, { recursive: true, force: true });
      NodeFS.symlinkSync(outside, checkout, linkKind);
    });
    const remover = { remove: vi.fn().mockResolvedValue(undefined) };
    const service = new GitWorktreeService(
      {} as WorkspaceRepo, gitExecutor, TEST_HOST_RUNTIME, remover as unknown as WorktreeDirectoryRemover,
    );

    try {
      await expect(service.removeWorktree(repository, "user-swapped", { deleteBranch: false }))
        .rejects.toThrow(`Worktree path changed before removal: ${checkout}`);

      expect(remover.remove).not.toHaveBeenCalled();
      expect(swapped).toBe(true);
      expect(NodeFS.readFileSync(NodePath.join(outside, "outside.txt"), "utf8")).toBe("not a worktree");
    } finally {
      NodeFS.rmSync(checkout, { force: true });
      cleanup();
      NodeFS.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("finishes a user removal whose directory disappears before its identity check", async () => {
    const { repository, base, cleanup } = managedTestRepository();
    const checkout = NodePath.join(base, "vanishing");
    NodeFS.mkdirSync(checkout, { recursive: true });
    let vanished = false;
    pathExistsProbe.afterCheck = (path, present) => {
      if (!present || vanished || path !== checkout) return;
      vanished = true;
      NodeFS.rmSync(checkout, { recursive: true, force: true });
    };
    const gitExecutor = new FakeGitExecutor();
    const remover = { remove: vi.fn().mockResolvedValue(undefined) };
    const service = new GitWorktreeService(
      {} as WorkspaceRepo, gitExecutor, TEST_HOST_RUNTIME, remover as unknown as WorktreeDirectoryRemover,
    );

    try {
      await expect(service.removeWorktree(repository, "vanishing", { branchName: "feature/vanishing" })).resolves.toBe(true);

      expect(vanished).toBe(true);
      expect(remover.remove).not.toHaveBeenCalled();
      expect(gitExecutor.calls.map((call) => call.args.slice(2))).toEqual(expect.arrayContaining([
        ["worktree", "prune"], ["branch", "-d", "feature/vanishing"],
      ]));
    } finally {
      pathExistsProbe.afterCheck = undefined;
      cleanup();
    }
  });

  it("lists a worktree it cannot resolve instead of failing the listing", async () => {
    const repository = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-worktree-listing-"));
    const unreadable = NodePath.join(repository, "bad\0name");
    const gitExecutor = new FakeGitExecutor();
    gitExecutor.setResponse(
      ["worktree", "list", "--porcelain"],
      { stdout: `worktree ${repository}\nbranch refs/heads/main\n\nworktree ${unreadable}\nbranch refs/heads/feature\n\n`, stderr: "" },
    );
    const service = new GitWorktreeService({} as WorkspaceRepo, gitExecutor, TEST_HOST_RUNTIME);

    try {
      await expect(service.listWorktreesAt(repository)).resolves.toEqual([
        { name: "bad\0name", path: unreadable, branch: "feature", managed: false },
      ]);
      await expect(service.isRegisteredWorktreePath(repository, NodePath.join(repository, "other")))
        .resolves.toBe(false);
    } finally {
      NodeFS.rmSync(repository, { recursive: true, force: true });
    }
  });

  it("refuses to remove a path outside managed storage and leaves its files", async () => {
    const { repository, cleanup } = managedTestRepository();
    const outside = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-worktree-outside-"));
    NodeFS.writeFileSync(NodePath.join(outside, "keep.txt"), "outside");
    const remover = { remove: vi.fn().mockResolvedValue(undefined) };
    const gitExecutor = new FakeGitExecutor();
    const service = new GitWorktreeService(
      {} as WorkspaceRepo, gitExecutor, TEST_HOST_RUNTIME, remover as unknown as WorktreeDirectoryRemover,
    );

    try {
      await expect(service.removeWorktree(repository, "outside", {
        worktreePath: outside, managedCanonicalOnly: true, deleteBranch: false,
      })).rejects.toBeInstanceOf(NonCanonicalManagedWorktreePathError);
      gitExecutor.setResponse(["worktree", "list", "--porcelain"], { stdout: "", stderr: "" });
      await expect(service.removeWorktree(repository, "outside", { worktreePath: outside, deleteBranch: false }))
        .rejects.toThrow("worktreePath is not a managed or registered worktree");

      expect(remover.remove).not.toHaveBeenCalled();
      expect(gitExecutor.calls.some((call) => call.args.includes("remove"))).toBe(false);
      expect(NodeFS.readFileSync(NodePath.join(outside, "keep.txt"), "utf8")).toBe("outside");
    } finally {
      cleanup();
      NodeFS.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("matches a registered worktree through a filesystem alias", async ({ skip }) => {
    const repository = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-worktree-repository-"));
    const target = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-worktree-target-"));
    const aliasParent = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-worktree-alias-"));
    const alias = NodePath.join(aliasParent, "worktree");

    try {
      NodeFS.symlinkSync(target, alias, process.platform === "win32" ? "junction" : "dir");
    } catch {
      NodeFS.rmSync(aliasParent, { recursive: true, force: true });
      NodeFS.rmSync(target, { recursive: true, force: true });
      NodeFS.rmSync(repository, { recursive: true, force: true });
      skip();
      return;
    }

    try {
      const gitExecutor = new FakeGitExecutor();
      gitExecutor.setResponse(
        ["worktree", "list", "--porcelain"],
        { stdout: `worktree ${alias}\ndetached\n\n`, stderr: "" },
      );
      const service = new GitWorktreeService({} as WorkspaceRepo, gitExecutor, TEST_HOST_RUNTIME);

      await expect(service.isRegisteredWorktreePath(repository, target)).resolves.toBe(true);
    } finally {
      NodeFS.rmSync(aliasParent, { recursive: true, force: true });
      NodeFS.rmSync(target, { recursive: true, force: true });
      NodeFS.rmSync(repository, { recursive: true, force: true });
    }
  });

  it("reads an absent path as not registered but refuses one that cannot be resolved", async () => {
    const repository = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-worktree-registered-"));
    const gitExecutor = new FakeGitExecutor();
    gitExecutor.setResponse(["worktree", "list", "--porcelain"], { stdout: "", stderr: "" });
    const service = new GitWorktreeService({} as WorkspaceRepo, gitExecutor, TEST_HOST_RUNTIME);

    try {
      await expect(service.isRegisteredWorktreePath(repository, NodePath.join(repository, "absent")))
        .resolves.toBe(false);
      // A NUL byte is neither ENOENT nor ENOTDIR, so it stands for any unreadable path.
      await expect(service.isRegisteredWorktreePath(repository, NodePath.join(repository, "bad\0name")))
        .rejects.toMatchObject({ code: "ERR_INVALID_ARG_VALUE" });
    } finally {
      NodeFS.rmSync(repository, { recursive: true, force: true });
    }
  });

  it("reports a failed git listing instead of an empty worktree list", async () => {
    const gitExecutor = new FakeGitExecutor();
    gitExecutor.setResponse(["worktree", "list", "--porcelain"], new Error("git timed out after 10000ms"));
    const service = new GitWorktreeService({} as WorkspaceRepo, gitExecutor, TEST_HOST_RUNTIME);

    await expect(service.listWorktreesAt("/repo")).rejects.toThrow("git timed out after 10000ms");
  });
});
