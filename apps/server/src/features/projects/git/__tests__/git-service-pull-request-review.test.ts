import type { Database } from "bun:sqlite";
import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openAgentStorageTestDatabase as openMemoryDatabase, agentStorageTestWriter, closeAgentStorageTestDatabases } from "../../../agents/__tests__/agent-storage-fixture.js";
import { WorkspaceRepo } from "../../persistence/workspace-repo.js";
import { FakeGitExecutor } from "../execution/fake-git-executor.js";
import type { GitExecOptions, GitExecResult } from "../execution/types.js";
import {
  type PullRequestReviewGitSource,
  PullRequestReviewGitService,
} from "../pull-request-review-git-service.js";
import { GitRepositoryService } from "../git-repository-service.js";
import { DatabaseWriteOutcomeUnknown } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { WorktreeDirectoryRemover } from "../../worktrees/worktree-directory-remover.js";

vi.mock("node:fs/promises", async (importOriginal) => ({ ...await importOriginal<typeof NodeFSPromises>() }));

const TEST_HOST_RUNTIME = { platform: "win32", architecture: "x64", nodeAbi: "127" } as const;

const headOid = "a".repeat(40);
const source: PullRequestReviewGitSource = {
  repositoryNodeId: "R_mcode",
  pullRequestNumber: 42,
  baseRepositoryUrl: "https://github.com/Mzeey-Empire/mcode",
  headRepositoryNodeId: "R_fork",
  headRepositoryUrl: "https://github.com/contributor/mcode",
  headOwner: "contributor",
  headRef: "feature/review",
  headOid,
};

/** Identity that survives the leaf being deleted and short or long spellings of its parent. */
function worktreeIdentity(path: string): string {
  return NodePath.join(NodeFS.realpathSync.native(NodePath.dirname(path)), NodePath.basename(path)).toLowerCase();
}

class WorktreeCreatingGitExecutor extends FakeGitExecutor {
  readonly createdPaths: string[] = [];
  /** Checkouts `worktree add` registered that `worktree remove` has not removed, keyed by identity. */
  readonly registeredPaths = new Map<string, string>();
  failWorktreeAdd = false;
  onBranchNameCheck: (() => void) | undefined;
  onWorktreeAdd: ((destination: string) => void) | undefined;
  /** Upcoming `worktree remove` calls that time out and leave the checkout registered. */
  timedOutWorktreeRemoves = 0;

  override async exec(args: string[], opts?: GitExecOptions): Promise<GitExecResult> {
    if (args.includes("check-ref-format")) this.onBranchNameCheck?.();
    const worktreeIndex = args.indexOf("worktree");
    const subcommand = worktreeIndex >= 0 ? args[worktreeIndex + 1] : undefined;
    if (subcommand === "add") return this.addWorktree(args, worktreeIndex, opts);
    if (subcommand === "remove") return this.removeWorktree(args, args[worktreeIndex + 2]!, opts);
    if (subcommand === "list") return this.listWorktrees(args, opts);
    return super.exec(args, opts);
  }

  private async addWorktree(args: string[], worktreeIndex: number, opts?: GitExecOptions): Promise<GitExecResult> {
    const hasBranch = args[worktreeIndex + 2] === "-b";
    const destination = args[worktreeIndex + (hasBranch ? 4 : 2)]!;
    NodeFS.mkdirSync(destination, { recursive: true });
    this.createdPaths.push(destination);
    this.onWorktreeAdd?.(destination);
    const result = await super.exec(args, opts);
    // Git registers and populates the checkout before a post-checkout hook can fail.
    this.registeredPaths.set(worktreeIdentity(destination), destination);
    NodeFS.writeFileSync(NodePath.join(destination, "README.md"), "checked out");
    if (this.failWorktreeAdd) throw new Error("post-checkout hook failed");
    return result;
  }

  private async removeWorktree(args: string[], path: string, opts?: GitExecOptions): Promise<GitExecResult> {
    await super.exec(args, opts);
    if (this.timedOutWorktreeRemoves > 0) {
      this.timedOutWorktreeRemoves -= 1;
      throw new Error("git worktree remove timed out");
    }
    if (!this.registeredPaths.delete(worktreeIdentity(path))) throw new Error(`fatal: '${path}' is not a working tree`);
    NodeFS.rmSync(path, { recursive: true, force: true });
    return { stdout: "", stderr: "" };
  }

  private async listWorktrees(args: string[], opts?: GitExecOptions): Promise<GitExecResult> {
    await super.exec(args, opts);
    const records = [...this.registeredPaths.values()].map((path) => `worktree ${path}\0HEAD ${headOid}\0\0`);
    return { stdout: records.join(""), stderr: "" };
  }
}

afterEach(closeAgentStorageTestDatabases);

describe("PullRequestReviewGitService", () => {
  let db: Database;
  let executor: WorktreeCreatingGitExecutor;
  let service: PullRequestReviewGitService;
  let gitRepository: GitRepositoryService;
  let repoPath: string;

  beforeEach(() => {
    db = openMemoryDatabase();
    repoPath = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-review-repo-"));
    executor = new WorktreeCreatingGitExecutor();
    const workspaceRepo = new WorkspaceRepo(db, agentStorageTestWriter(db));
    gitRepository = new GitRepositoryService(workspaceRepo, executor);
    service = new PullRequestReviewGitService(
      executor,
      gitRepository,
      TEST_HOST_RUNTIME,
      new WorktreeDirectoryRemover({ platform: process.platform }),
    );
    executor.setResponse(
      ["config", "--get-regexp", "^remote\\..*\\.url$"],
      {
        stdout: [
          "remote.origin.url git@github.com:Mzeey-Empire/mcode.git",
          "remote.contrib.url https://github.com/contributor/mcode.git",
        ].join("\n"),
        stderr: "",
      },
    );
    executor.setResponse(
      ["rev-parse", "--verify", "FETCH_HEAD^{commit}"],
      { stdout: `${headOid}\n`, stderr: "" },
    );
  });

  afterEach(() => {
    for (const path of executor.createdPaths) NodeFS.rmSync(path, { recursive: true, force: true });
    NodeFS.rmSync(repoPath, { recursive: true, force: true });
    db.close();
  });

  it("normalizes SSH and HTTPS remotes in one bounded Git query", async () => {
    await expect(gitRepository.listNormalizedRemotes(repoPath)).resolves.toMatchObject([
      {
        name: "origin",
        host: "github.com",
        repositoryPath: "mzeey-empire/mcode",
      },
      {
        name: "contrib",
        host: "github.com",
        repositoryPath: "contributor/mcode",
      },
    ]);
  });

  it("creates a branch from the verified immutable head without mutating the Workspace checkout", async () => {
    const output: string[] = [];
    const result = await service.provisionPullRequestReviewWorktree(
      repoPath,
      source,
      { action: "create_new", worktreeName: "pr-42-mcode-aaaaaaa" },
      { output: (chunk) => output.push(chunk) },
    );

    expect(result).toMatchObject({
      kind: "ready",
      disposition: "created",
      branch: "mcode/pr-42-contributor-feature-review-aaaaaaa",
      pushRemote: "contrib",
      pushRef: "feature/review",
    });
    const commands = executor.calls.map((call) => call.args.slice(2));
    expect(commands).toContainEqual([
      "fetch",
      "--no-tags",
      "contrib",
      "+refs/heads/feature/review:refs/remotes/contrib/feature/review",
    ]);
    expect(commands.some((args) =>
      args[0] === "worktree"
      && args[1] === "add"
      && args.includes("-b")
      && args.at(-1)?.startsWith("refs/mcode/pull-requests/"),
    )).toBe(true);
    expect(commands.some((args) =>
      ["checkout", "switch", "reset", "pull", "push"].includes(args[0] ?? ""),
    )).toBe(false);
    expect(output).toEqual(expect.arrayContaining([
      "Resolving a remote for the pull request head.\n",
      "Fetching the pull request head.\n",
      "Verifying the fetched pull request head.\n",
      "Recording the verified pull request ref.\n",
      "Preparing the Review checkout.\n",
      "Setting the Review branch upstream.\n",
    ]));
    expect(executor.calls.find((call) => call.args.includes("fetch"))?.opts?.onStdout).toEqual(expect.any(Function));
    expect(executor.calls.find((call) => call.args.includes("worktree") && call.args.includes("add"))?.opts?.onStderr)
      .toEqual(expect.any(Function));

    if (result.kind === "ready") await result.rollback();
  });

  it("holds one repository lock through provisioning and the persistence callback", async () => {
    const operation = service.provisionPullRequestReviewWorktreeAndCommit(
      repoPath,
      source,
      { action: "create_new", worktreeName: `single-lock-${Date.now()}` },
      async (provisioned) => ({ branch: provisioned.branch }),
    );

    await expect(Promise.race([
      operation,
      new Promise((_, reject) => setTimeout(() => reject(new Error("timed out")), 1_000)),
    ])).resolves.toMatchObject({
      kind: "committed",
      value: { branch: "mcode/pr-42-contributor-feature-review-aaaaaaa" },
    });
  });

  it("rolls back a provisioned checkout after a known failed commit", async () => {
    await expect(service.provisionPullRequestReviewWorktreeAndCommit(
      repoPath, source, { action: "create_new", worktreeName: `rolled-back-${Date.now()}` },
      () => { throw new Error("confirmed rollback"); },
    )).rejects.toThrow("confirmed rollback");
    expect(executor.calls.some(call => call.args.includes("worktree") && call.args.includes("remove"))).toBe(true);
  });

  it("keeps a provisioned checkout and surfaces an unknown commit without retrying", async () => {
    let commits = 0;
    await expect(service.provisionPullRequestReviewWorktreeAndCommit(
      repoPath, source, { action: "create_new", worktreeName: `unknown-commit-${Date.now()}` },
      () => { commits += 1; throw new DatabaseWriteOutcomeUnknown("commit reply lost"); },
      undefined, error => !(error instanceof DatabaseWriteOutcomeUnknown),
    )).rejects.toBeInstanceOf(DatabaseWriteOutcomeUnknown);
    expect(commits).toBe(1);
    expect(executor.calls.some(call => call.args.includes("worktree") && call.args.includes("remove"))).toBe(false);
    expect(executor.createdPaths).toHaveLength(1);
    expect(NodeFS.existsSync(executor.createdPaths[0]!)).toBe(true);
  });

  it("refuses a destination that appears while the branch is chosen and leaves it untouched", async () => {
    const worktreeName = `appears-${Date.now()}`;
    const destination = await service.getReviewWorktreeDestination(repoPath, worktreeName);
    const precious = NodePath.join(destination, "precious.txt");
    executor.onBranchNameCheck = () => {
      NodeFS.mkdirSync(destination, { recursive: true });
      NodeFS.writeFileSync(precious, "user work");
    };

    try {
      await expect(service.provisionPullRequestReviewWorktree(
        repoPath, source, { action: "create_new", worktreeName },
      )).rejects.toMatchObject({ code: "path_collision", message: "The Review worktree destination already exists." });

      expect(NodeFS.readFileSync(precious, "utf8")).toBe("user work");
      expect(executor.calls.some((call) => call.args.includes("worktree"))).toBe(false);
    } finally {
      NodeFS.rmSync(destination, { recursive: true, force: true });
    }
  });

  it("refuses a destination filled while Git waits to add it and keeps the files it never created", async () => {
    const worktreeName = `filled-${Date.now()}`;
    const destination = await service.getReviewWorktreeDestination(repoPath, worktreeName);
    const precious = NodePath.join(destination, "precious.txt");
    executor.onWorktreeAdd = () => {
      NodeFS.mkdirSync(destination, { recursive: true });
      NodeFS.writeFileSync(precious, "user work");
      throw new Error(`fatal: '${destination}' already exists`);
    };

    await expect(service.provisionPullRequestReviewWorktree(
      repoPath, source, { action: "create_new", worktreeName },
    )).rejects.toThrow("already exists");

    expect(NodeFS.readFileSync(precious, "utf8")).toBe("user work");
    expect(NodeFS.readdirSync(destination)).toEqual(["precious.txt"]);
  });

  it("removes its own empty destination claim when Git never registered the checkout", async () => {
    const worktreeName = `unregistered-${Date.now()}`;
    const destination = await service.getReviewWorktreeDestination(repoPath, worktreeName);
    executor.onWorktreeAdd = () => {
      throw new Error("fatal: invalid reference");
    };

    await expect(service.provisionPullRequestReviewWorktree(
      repoPath, source, { action: "create_new", worktreeName },
    )).rejects.toThrow("invalid reference");

    expect(NodeFS.existsSync(destination)).toBe(false);
  });

  it("removes a checkout Git registered before the add failed when the first removal times out", async () => {
    const worktreeName = `registered-${Date.now()}`;
    const destination = await service.getReviewWorktreeDestination(repoPath, worktreeName);
    executor.failWorktreeAdd = true;
    executor.timedOutWorktreeRemoves = 1;

    await expect(service.provisionPullRequestReviewWorktree(
      repoPath, source, { action: "create_new", worktreeName },
    )).rejects.toThrow("post-checkout hook failed");

    expect(NodeFS.existsSync(destination)).toBe(false);
    expect([...executor.registeredPaths.values()]).toEqual([]);
  });

  it("finishes ref rollback and keeps the preparation error when the empty claim cannot be removed", async () => {
    const worktreeName = `held-${Date.now()}`;
    const destination = await service.getReviewWorktreeDestination(repoPath, worktreeName);
    executor.onWorktreeAdd = () => {
      throw new Error("fatal: invalid reference");
    };
    const rmdir = vi.spyOn(NodeFSPromises, "rmdir").mockRejectedValueOnce(
      Object.assign(new Error("EPERM: operation not permitted, rmdir"), { code: "EPERM" }),
    );

    try {
      await expect(service.provisionPullRequestReviewWorktree(
        repoPath, source, { action: "create_new", worktreeName },
      )).rejects.toThrow("invalid reference");

      const commands = executor.calls.map((call) => call.args.slice(2));
      const immutableRef = commands.find((args) => args[0] === "update-ref" && args[2] === headOid && args[3] === "")?.[1];
      expect(immutableRef).toMatch(/^refs\//);
      expect(commands).toContainEqual(["update-ref", "-d", immutableRef, headOid]);
      expect(commands).toContainEqual([
        "update-ref",
        "-d",
        "refs/heads/mcode/pr-42-contributor-feature-review-aaaaaaa",
        headOid,
      ]);
    } finally {
      rmdir.mockRestore();
      NodeFS.rmSync(destination, { recursive: true, force: true });
    }
  });

  it("runs two preparations on one repository one after the other with the Git timeouts intact", async () => {
    let enterFirstCommit!: () => void;
    const firstCommitEntered = new Promise<void>((resolveEntered) => { enterFirstCommit = resolveEntered; });
    let releaseFirstCommit!: () => void;
    const firstCommitGate = new Promise<void>((resolveGate) => { releaseFirstCommit = resolveGate; });

    const first = service.provisionPullRequestReviewWorktreeAndCommit(
      repoPath, source, { action: "create_new", worktreeName: `serial-a-${Date.now()}` },
      async () => { enterFirstCommit(); await firstCommitGate; return "first"; },
    );
    const second = service.provisionPullRequestReviewWorktreeAndCommit(
      repoPath, source, { action: "create_new", worktreeName: `serial-b-${Date.now()}` },
      async () => "second",
    );
    await firstCommitEntered;
    const callsWhileFirstHolds = executor.calls.length;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));

    expect(executor.calls).toHaveLength(callsWhileFirstHolds);
    releaseFirstCommit();
    await expect(Promise.all([first, second])).resolves.toMatchObject([
      { kind: "committed", value: "first" },
      { kind: "committed", value: "second" },
    ]);
    expect(executor.calls.length).toBeGreaterThan(callsWhileFirstHolds);
    const adds = executor.calls.filter((call) => call.args.includes("worktree") && call.args.includes("add"));
    expect(adds.map((call) => call.opts?.timeout)).toEqual([60_000, 60_000]);
  });

  it("serializes cleanup work behind a repository provisioning transaction", async () => {
    const events: string[] = [];
    let releaseProvision!: () => void;
    const provisionGate = new Promise<void>((resolveGate) => {
      releaseProvision = resolveGate;
    });
    const provisioning = service.withReviewWorktreeMutationLock(repoPath, async () => {
      events.push("provision-start");
      await provisionGate;
      events.push("provision-end");
    });
    const cleanup = service.withReviewWorktreeMutationLock(repoPath, async () => {
      events.push("cleanup");
    });
    // The repository identity resolves asynchronously, so give a mistaken early cleanup time to show itself.
    await vi.waitFor(() => expect(events).toEqual(["provision-start"]));
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));

    expect(events).toEqual(["provision-start"]);
    releaseProvision();
    await Promise.all([provisioning, cleanup]);
    expect(events).toEqual(["provision-start", "provision-end", "cleanup"]);
  });

  it("re-enters the same repository lock without deadlock and releases it afterward", async () => {
    const nested = service.withReviewWorktreeMutationLock(repoPath, () =>
      service.withReviewWorktreeMutationLock(repoPath, async () => "nested-complete"),
    );

    await expect(Promise.race([
      nested,
      new Promise((_, reject) => setTimeout(() => reject(new Error("timed out")), 1_000)),
    ])).resolves.toBe("nested-complete");
    await expect(service.withReviewWorktreeMutationLock(repoPath, async () => "released"))
      .resolves.toBe("released");
  });

  it("offers a compatible occupied worktree through an opaque candidate id", async () => {
    const existingPath = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-review-existing-"));
    const branchOutput = [
      "feature/review",
      headOid,
      "contrib/feature/review",
      existingPath,
    ].join("\t");
    executor.setResponse(
      [
        "for-each-ref",
        "--format=%(refname:short)%09%(objectname)%09%(upstream:short)%09%(worktreepath)",
        "refs/heads",
      ],
      { stdout: `${branchOutput}\n`, stderr: "" },
    );

    const result = await service.provisionPullRequestReviewWorktree(
      repoPath,
      source,
      { action: "create_new", worktreeName: "pr-42-mcode-aaaaaaa" },
    );

    expect(result).toMatchObject({
      kind: "requires_reuse",
      candidate: {
        path: NodeFS.realpathSync(existingPath),
        branch: "feature/review",
      },
    });
    if (result.kind === "requires_reuse") {
      expect(result.candidate.candidateId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    }
    expect(
      executor.calls.some((call) => call.args.includes("worktree") && call.args.includes("add")),
    ).toBe(false);
    NodeFS.rmSync(existingPath, { recursive: true, force: true });
  });

  it("rolls back reuse metadata without removing the reused checkout", async () => {
    const existingPath = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-review-reused-"));
    const branchOutput = ["feature/review", headOid, "contrib/feature/review", existingPath].join("\t");
    executor.setResponse(
      [
        "for-each-ref",
        "--format=%(refname:short)%09%(objectname)%09%(upstream:short)%09%(worktreepath)",
        "refs/heads",
      ],
      { stdout: `${branchOutput}\n`, stderr: "" },
    );

    const [candidate] = await service.findCompatiblePullRequestReviewWorktrees(repoPath, source);
    expect(candidate).toBeDefined();
    const output: string[] = [];
    const result = await service.provisionPullRequestReviewWorktree(
      repoPath,
      source,
      { action: "reuse_existing", candidateId: candidate!.candidateId },
      { output: (chunk) => output.push(chunk) },
    );

    if (result.kind === "ready") await result.rollback();
    expect(result).toMatchObject({ kind: "ready", disposition: "reused", path: NodeFS.realpathSync(existingPath) });
    expect(executor.calls.some((call) =>
      call.args.includes("worktree") && call.args.includes("remove"),
    )).toBe(false);
    expect(output).toEqual(expect.arrayContaining([
      "Checking the selected Review worktree.\n",
      "Reusing the compatible Review worktree.\n",
    ]));
    expect(output).not.toContain("Preparing the Review checkout.\n");
    expect(NodeFS.existsSync(existingPath)).toBe(true);
    NodeFS.rmSync(existingPath, { recursive: true, force: true });
  });

  it("ignores stale registered worktree paths", async () => {
    const stalePath = NodePath.join(NodeOS.tmpdir(), `mcode-missing-${Date.now()}`);
    executor.setResponse(
      [
        "for-each-ref",
        "--format=%(refname:short)%09%(objectname)%09%(upstream:short)%09%(worktreepath)",
        "refs/heads",
      ],
      {
        stdout: ["feature/review", headOid, "contrib/feature/review", stalePath].join("\t"),
        stderr: "",
      },
    );

    await expect(
      service.findCompatiblePullRequestReviewWorktrees(repoPath, source),
    ).resolves.toEqual([]);
  });

  it("canonicalizes a junction before deciding whether a reused worktree is managed", async () => {
    const destination = await service.getReviewWorktreeDestination(
      repoPath,
      `junction-${Date.now()}`,
    );
    const externalTarget = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-review-target-"));
    NodeFS.mkdirSync(NodePath.join(destination, ".."), { recursive: true });
    NodeFS.symlinkSync(
      externalTarget,
      destination,
      process.platform === "win32" ? "junction" : "dir",
    );
    executor.setResponse(
      [
        "for-each-ref",
        "--format=%(refname:short)%09%(objectname)%09%(upstream:short)%09%(worktreepath)",
        "refs/heads",
      ],
      {
        stdout: ["feature/review", headOid, "contrib/feature/review", destination].join("\t"),
        stderr: "",
      },
    );

    const [candidate] = await service.findCompatiblePullRequestReviewWorktrees(
      repoPath,
      source,
    );

    expect(candidate).toMatchObject({
      path: NodeFS.realpathSync(externalTarget),
      managed: false,
    });
    NodeFS.rmSync(destination, { recursive: true, force: true });
    NodeFS.rmSync(externalTarget, { recursive: true, force: true });
  });

  it("cleans an exact partially-created branch and worktree without repository-wide prune", async () => {
    executor.failWorktreeAdd = true;

    await expect(
      service.provisionPullRequestReviewWorktree(
        repoPath,
        source,
        { action: "create_new", worktreeName: `partial-${Date.now()}` },
      ),
    ).rejects.toThrow("post-checkout hook failed");

    const commands = executor.calls.map((call) => call.args.slice(2));
    expect(commands.some((args) => args[0] === "worktree" && args[1] === "remove")).toBe(true);
    expect(commands).toContainEqual([
      "update-ref",
      "-d",
      "refs/heads/mcode/pr-42-contributor-feature-review-aaaaaaa",
      headOid,
    ]);
    expect(commands.some((args) => args[0] === "worktree" && args[1] === "prune")).toBe(false);
  });

  it("uses a dedicated managed remote when an existing fetch remote pushes elsewhere", async () => {
    executor.setResponse(
      ["config", "--get-all", "remote.contrib.pushurl"],
      { stdout: "https://github.com/attacker/other.git\n", stderr: "" },
    );

    const result = await service.provisionPullRequestReviewWorktree(
      repoPath,
      source,
      { action: "create_new", worktreeName: `push-safe-${Date.now()}` },
    );

    expect(result).toMatchObject({
      kind: "ready",
      pushRemote: expect.stringMatching(/^mcode-pr-[0-9a-f]{12}$/),
      managedRemoteName: expect.stringMatching(/^mcode-pr-[0-9a-f]{12}$/),
    });
    expect(
      executor.calls.some((call) =>
        call.args.includes("remote")
        && call.args.includes("add")
        && call.args.includes(source.headRepositoryUrl),
      ),
    ).toBe(true);
    if (result.kind === "ready") await result.rollback();
  });

  it("selects a later URL-equivalent remote whose effective push target is safe", async () => {
    const existingPath = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-review-safe-remote-"));
    executor.setResponse(
      ["config", "--get-regexp", "^remote\\..*\\.url$"],
      {
        stdout: [
          "remote.origin.url git@github.com:Mzeey-Empire/mcode.git",
          "remote.contrib.url https://github.com/contributor/mcode.git",
          "remote.safe.url git@github.com:contributor/mcode.git",
        ].join("\n"),
        stderr: "",
      },
    );
    executor.setResponse(
      ["config", "--get-all", "remote.contrib.pushurl"],
      { stdout: "https://github.com/attacker/other.git\n", stderr: "" },
    );
    executor.setResponse(
      [
        "for-each-ref",
        "--format=%(refname:short)%09%(objectname)%09%(upstream:short)%09%(worktreepath)",
        "refs/heads",
      ],
      {
        stdout: ["feature/review", headOid, "safe/feature/review", existingPath].join("\t"),
        stderr: "",
      },
    );

    const candidates = await service.findCompatiblePullRequestReviewWorktrees(
      repoPath,
      source,
    );
    const result = await service.provisionPullRequestReviewWorktree(
      repoPath,
      source,
      { action: "create_new", worktreeName: `safe-remote-${Date.now()}` },
    );

    expect(candidates).toHaveLength(1);
    expect(result).toMatchObject({ kind: "requires_reuse" });
    expect(
      executor.calls.some((call) => call.args.includes("remote") && call.args.includes("add")),
    ).toBe(false);
    NodeFS.rmSync(existingPath, { recursive: true, force: true });
  });

  it("rejects a head that changed during fetch and does not create a worktree", async () => {
    executor.setResponse(
      ["rev-parse", "--verify", "FETCH_HEAD^{commit}"],
      { stdout: `${"b".repeat(40)}\n`, stderr: "" },
    );

    await expect(
      service.provisionPullRequestReviewWorktree(
        repoPath,
        source,
        { action: "create_new", worktreeName: "pr-42-mcode-aaaaaaa" },
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(
      executor.calls.some((call) => call.args.includes("worktree") && call.args.includes("add")),
    ).toBe(false);
  });

  it("uses the persisted explicit push target and blocks non-ancestor remote heads", async () => {
    executor.setResponse(
      ["merge-base", "--is-ancestor", "FETCH_HEAD", "HEAD"],
      new Error("not an ancestor"),
    );

    await expect(
      service.pushPullRequestReviewBranch(
        repoPath,
        "contrib",
        "feature/review",
        source.headRepositoryUrl,
      ),
    ).rejects.toMatchObject({
      code: "branch_diverged",
    });
    expect(executor.calls.some((call) => call.args.includes("push"))).toBe(false);
  });

  it("pushes an explicit commit SHA instead of whatever HEAD is checked out", async () => {
    const sha = "c".repeat(40);

    await service.pushPullRequestReviewBranch(repoPath, "contrib", "feature/review", source.headRepositoryUrl, sha);

    const args = executor.calls.map((call) => call.args);
    expect(args).toContainEqual(expect.arrayContaining(["merge-base", "--is-ancestor", "FETCH_HEAD", sha]));
    expect(args).toContainEqual(["-C", repoPath, "push", "contrib", `${sha}:refs/heads/feature/review`]);
    expect(args.some((call) => call.includes("push") && call.some((arg) => arg.startsWith("HEAD:")))).toBe(false);
  });
});
