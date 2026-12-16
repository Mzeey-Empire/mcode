/**
 * Real-Git regression tests for starting a thread from a picked pull request: fetchPullRequestHeadAt must never
 * silently discard local-only branch history (issue #1730) and must name the commit it fetched without relying on
 * state another fetch in the same checkout can overwrite. Exercises the production GitRepositoryService through
 * RealGitExecutor against disposable local repositories; no test reaches a real remote.
 */
import "reflect-metadata";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { WorkspaceRepo } from "../../persistence/workspace-repo.js";
import { RealGitExecutor } from "../execution/real-git-executor.js";
import type { GitExecutor } from "../execution/types.js";
import { GitRepositoryService, OriginFetchError } from "../git-repository-service.js";

const tempDirs: string[] = [];
let template: Pick<RepoFixture, "root" | "remote"> | undefined;

beforeAll(async () => {
  const fixture = createRepo();
  await fixture.service.fetchOriginTrackingBranch(fixture.root, "main");
  template = fixture;
  tempDirs.length = 0;
});

afterAll(() => {
  if (!template) return;
  for (const dir of [template.root, template.remote]) NodeFS.rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, ...args: string[]): string {
  return NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout: 15_000,
  }).trim();
}

function commitFile(root: string, name: string, content: string, message: string): void {
  NodeFS.writeFileSync(NodePath.join(root, name), content);
  git(root, "add", name);
  git(root, "commit", "-m", message);
}

interface RepoFixture {
  root: string;
  remote: string;
  service: GitRepositoryService;
  request(number: number, branch: string): { remoteUrl: string; number: number; branch: string };
}

/** Disposable clone-shaped repo: main committed and pushed to a bare origin. */
function createRepo(executor: GitExecutor = new RealGitExecutor()): RepoFixture {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-fetch-1730-"));
  const remote = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-fetch-remote-1730-"));
  tempDirs.push(root, remote);
  if (template) {
    // Copy both sides so tests share neither refs, working files nor the bare origin.
    NodeFS.cpSync(template.root, root, { recursive: true });
    NodeFS.cpSync(template.remote, remote, { recursive: true });
    git(root, "remote", "set-url", "origin", remote);
  } else {
    git(root, "init", "-b", "main");
    git(root, "config", "commit.gpgSign", "false");
    git(root, "config", "core.hooksPath", root);
    git(root, "config", "user.name", "Fetch Regression");
    git(root, "config", "user.email", "fetch@example.invalid");
    NodeChildProcess.execFileSync("git", ["init", "--bare", remote], { encoding: "utf8", timeout: 15_000 });
    git(root, "remote", "add", "origin", remote);
    commitFile(root, "base.txt", "base", "base");
    git(root, "push", "-u", "origin", "main");
  }

  const service = new GitRepositoryService(
    { findById: () => ({ path: root }) } as unknown as WorkspaceRepo,
    executor,
  );
  return { root, remote, service, request: (number, branch) => ({ remoteUrl: remote, number, branch }) };
}

/** Create a commit on the bare origin, advancing it past the chosen parent. */
function pushRemoteOnlyCommit(fixture: RepoFixture, branch: string, message: string, parent = `refs/heads/${branch}`): string {
  // These proofs depend on commit ancestry, so the remote commit can reuse its parent's tree.
  const head = git(fixture.remote, "-c", "user.name=Fetch Regression", "-c", "user.email=fetch@example.invalid",
    "-c", "commit.gpgSign=false", "commit-tree", `${parent}^{tree}`, "-p", parent, "-m", message);
  git(fixture.remote, "update-ref", `refs/heads/${branch}`, head);
  return head;
}

/** Point refs/pull/<n>/head on the bare origin at the given commit. */
function setPullHead(fixture: RepoFixture, prNumber: number, sha: string): void {
  NodeChildProcess.execFileSync(
    "git",
    ["-C", fixture.remote, "update-ref", `refs/pull/${prNumber}/head`, sha],
    { encoding: "utf8", timeout: 15_000 },
  );
}

/** Create the pull-request branch only on the bare origin and return its commit. */
function pushPullBranch(fixture: RepoFixture, branch: string, message: string): string {
  return pushRemoteOnlyCommit(fixture, branch, message, "refs/heads/main");
}

describe("GitRepositoryService.fetchPullRequestHeadAt", () => {
  it("rethrows the exact Git failure at its Promise boundary", async () => {
    const failure = Object.assign(new TypeError("checkout denied"), { code: 128, stderr: "fatal: checkout denied" });
    const service = new GitRepositoryService(
      { findById: () => undefined },
      new RealGitExecutor(() => Promise.reject(failure)),
    );

    await expect(service.createBranch("/repo", "feature")).rejects.toBe(failure);
    await expect(service.createBranch("/repo", "feature")).rejects.toMatchObject({
      name: "TypeError", message: "checkout denied", code: 128, stderr: "fatal: checkout denied",
    });
  });

  it("preserves the origin fetch error class, message and code when origin is missing", async () => {
    const { root, service } = createRepo();
    git(root, "remote", "remove", "origin");

    const failure = await service.fetchOriginTrackingBranch(root, "main").catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(OriginFetchError);
    expect(failure).toMatchObject({
      name: "OriginFetchError", code: "no_origin", message: "This project has no origin remote.",
    });
  });

  it("preserves an existing local branch that is ahead of the fetched head", async () => {
    const fixture = createRepo();
    const { root, service } = fixture;
    git(root, "checkout", "-b", "feature");
    git(root, "push", "-u", "origin", "feature");
    commitFile(root, "local.txt", "unpushed work", "local unpushed work");
    const before = git(root, "rev-parse", "feature");
    git(root, "checkout", "main");
    setPullHead(fixture, 42, git(root, "rev-parse", "origin/feature"));

    await service.fetchPullRequestHeadAt(root, fixture.request(42, "feature"));

    expect(git(root, "rev-parse", "feature")).toBe(before);
    expect(git(root, "log", "feature", "--format=%s")).toContain("local unpushed work");
  });

  it("rejects a diverged local branch without altering it", async () => {
    const fixture = createRepo();
    const { root, service } = fixture;
    git(root, "checkout", "-b", "feature");
    commitFile(root, "feat.txt", "feat", "shared base commit");
    git(root, "push", "-u", "origin", "feature");
    commitFile(root, "local.txt", "divergent work", "local divergent work");
    const before = git(root, "rev-parse", "feature");
    git(root, "checkout", "main");
    setPullHead(fixture, 42, pushRemoteOnlyCommit(fixture, "feature", "remote divergent work"));

    await expect(service.fetchPullRequestHeadAt(root, fixture.request(42, "feature"))).rejects.toThrow("diverged");

    expect(git(root, "rev-parse", "feature")).toBe(before);
    expect(git(root, "log", "feature", "--format=%s")).toContain("local divergent work");
  });

  it("fast-forwards a local branch that is behind the fetched head", async () => {
    const fixture = createRepo();
    const { root, service } = fixture;
    git(root, "checkout", "-b", "feature");
    commitFile(root, "feat.txt", "feat", "local pushed commit");
    git(root, "push", "-u", "origin", "feature");
    git(root, "checkout", "main");
    const remoteHead = pushRemoteOnlyCommit(fixture, "feature", "remote ahead commit");
    setPullHead(fixture, 42, remoteHead);

    const commit = await service.fetchPullRequestHeadAt(root, fixture.request(42, "feature"));

    expect(commit).toBe(remoteHead);
    expect(git(root, "rev-parse", "feature")).toBe(remoteHead);
    expect(git(root, "log", "feature", "--format=%s")).toContain("local pushed commit");
  });

  it("creates the local branch at the fetched head when it does not exist", async () => {
    const fixture = createRepo();
    const { root, service } = fixture;
    const head = pushPullBranch(fixture, "incoming", "incoming commit");
    setPullHead(fixture, 42, head);

    const commit = await service.fetchPullRequestHeadAt(root, fixture.request(42, "incoming"));

    expect(commit).toBe(head);
    expect(git(root, "rev-parse", "refs/heads/incoming")).toBe(head);
  });

  it("leaves an up-to-date local branch untouched", async () => {
    const fixture = createRepo();
    const { root, service } = fixture;
    git(root, "checkout", "-b", "feature");
    commitFile(root, "feat.txt", "feat", "feature commit");
    git(root, "push", "-u", "origin", "feature");
    const before = git(root, "rev-parse", "feature");
    git(root, "checkout", "main");
    setPullHead(fixture, 42, before);

    await service.fetchPullRequestHeadAt(root, fixture.request(42, "feature"));

    expect(git(root, "rev-parse", "feature")).toBe(before);
  });

  it("does not move a behind branch checked out in a linked worktree", async () => {
    const fixture = createRepo();
    const { root, service } = fixture;
    git(root, "branch", "feature", "main");
    const before = git(root, "rev-parse", "feature");
    git(fixture.remote, "update-ref", "refs/heads/feature", before);
    const remoteHead = pushRemoteOnlyCommit(fixture, "feature", "remote ahead commit");
    setPullHead(fixture, 42, remoteHead);
    const worktreeDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-fetch-wt-1730-"));
    tempDirs.push(worktreeDir);
    git(root, "worktree", "add", NodePath.join(worktreeDir, "wt"), "feature");

    await expect(service.fetchPullRequestHeadAt(root, fixture.request(42, "feature"))).rejects.toThrow();

    expect(git(root, "rev-parse", "feature")).toBe(before);
  });

  it("resolves without moving an up-to-date branch checked out in a worktree", async () => {
    const fixture = createRepo();
    const { root, service } = fixture;
    git(root, "checkout", "-b", "feature");
    commitFile(root, "feat.txt", "feat", "feature commit");
    git(root, "push", "-u", "origin", "feature");
    const before = git(root, "rev-parse", "feature");
    git(root, "checkout", "main");
    setPullHead(fixture, 42, before);
    const worktreeDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-fetch-wt-eq-1730-"));
    tempDirs.push(worktreeDir);
    git(root, "worktree", "add", NodePath.join(worktreeDir, "wt"), "feature");

    await service.fetchPullRequestHeadAt(root, fixture.request(42, "feature"));

    expect(git(root, "rev-parse", "feature")).toBe(before);
  });

  it("treats a tag-only name as an absent branch", async () => {
    const fixture = createRepo();
    const { root, service } = fixture;
    const head = pushPullBranch(fixture, "incoming", "incoming commit");
    setPullHead(fixture, 42, head);
    commitFile(root, "unrelated.txt", "unrelated", "unrelated tag target");
    git(root, "tag", "incoming");

    await service.fetchPullRequestHeadAt(root, fixture.request(42, "incoming"));

    expect(git(root, "rev-parse", "refs/heads/incoming")).toBe(head);
  });

  it("rejects when the pull request head does not exist on the remote", async () => {
    const fixture = createRepo();
    await expect(fixture.service.fetchPullRequestHeadAt(fixture.root, fixture.request(99, "missing"))).rejects.toThrow();
    expect(git(fixture.root, "branch", "--list", "missing")).toBe("");
  });

  it("leaves no fetch ref or tag behind", async () => {
    const fixture = createRepo();
    const { root, service } = fixture;
    setPullHead(fixture, 42, pushPullBranch(fixture, "incoming", "incoming commit"));
    git(fixture.remote, "tag", "v1", git(root, "rev-parse", "main"));

    await service.fetchPullRequestHeadAt(root, fixture.request(42, "incoming"));

    expect(git(root, "for-each-ref", "refs/mcode", "refs/tags")).toBe("");
  });

  it("keeps the commit it fetched when another pull request is fetched in the same checkout meanwhile", async () => {
    // Runs a second pull request's whole fetch between this one's network fetch and its read of the commit, the
    // moment a shared FETCH_HEAD would be overwritten.
    let interleave: (() => Promise<void>) | undefined;
    const real = new RealGitExecutor();
    const interleaving: GitExecutor = {
      exec: async (args, options) => {
        const result = await real.exec(args, options);
        if (args.some((arg) => arg.startsWith("refs/pull/42/head:")) && interleave) {
          const run = interleave;
          interleave = undefined;
          await run();
        }
        return result;
      },
    };
    const fixture = createRepo(interleaving);
    const { root, service } = fixture;
    const head42 = pushPullBranch(fixture, "feature/forty-two", "forty-two");
    const head43 = pushPullBranch(fixture, "feature/forty-three", "forty-three");
    setPullHead(fixture, 42, head42);
    setPullHead(fixture, 43, head43);
    interleave = async () => {
      await service.fetchPullRequestHeadAt(root, fixture.request(43, "feature/forty-three"));
    };

    const commit = await service.fetchPullRequestHeadAt(root, fixture.request(42, "feature/forty-two"));

    expect(commit).toBe(head42);
    expect(git(root, "rev-parse", "refs/heads/feature/forty-two")).toBe(head42);
    expect(git(root, "rev-parse", "refs/heads/feature/forty-three")).toBe(head43);
  });
});

describe("GitRepositoryService.resolveOriginRepository", () => {
  it.each([
    ["https://github.com/Acme/Widgets.git", "acme/widgets"],
    ["git@github.com:Acme/Widgets.git", "acme/widgets"],
    ["https://github.com/acme/widgets", "acme/widgets"],
  ])("names the GitHub repository behind %s", async (url, repository) => {
    const { root, service } = createRepo();
    git(root, "remote", "set-url", "origin", url);

    await expect(service.resolveOriginRepository(root)).resolves.toEqual({ repository, remoteUrl: url });
  });

  it.each([
    ["a non-GitHub host", "https://gitlab.com/acme/widgets.git"],
    ["a nested path", "https://github.com/acme/widgets/extra.git"],
    ["a local path", "/srv/git/widgets.git"],
  ])("returns null for %s", async (_label, url) => {
    const { root, service } = createRepo();
    git(root, "remote", "set-url", "origin", url);

    await expect(service.resolveOriginRepository(root)).resolves.toBeNull();
  });

  it("returns null when there is no origin", async () => {
    const { root, service } = createRepo();
    git(root, "remote", "remove", "origin");

    await expect(service.resolveOriginRepository(root)).resolves.toBeNull();
  });
});
