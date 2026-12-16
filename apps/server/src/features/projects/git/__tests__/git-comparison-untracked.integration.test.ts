import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockGitReviewState } from "@mcode/contracts/testing";
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { createOwnedTestDatabase, type OwnedTestDatabase } from "../../testing/owned-test-database.js";
import { WorkspaceRepo } from "../../persistence/workspace-repo.js";
import { GitComparisonService } from "../git-comparison-service.js";
import { RealGitExecutor } from "../execution/real-git-executor.js";
import type { GitExecutor } from "../execution/index.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, copyFile: vi.fn(actual.copyFile), unlink: vi.fn(actual.unlink) };
});

describe("Review comparisons with the real Git index", { timeout: 30_000 }, () => {
  let owned: OwnedTestDatabase;
  let repo: WorkspaceRepo;
  let cwd: string;
  let service: GitComparisonService;
  const executor = new RealGitExecutor();
  const git = (...args: string[]) => NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  const write = (path: string, content: string) => NodeFS.writeFileSync(NodePath.join(cwd, path), content);
  const indexHash = () => NodeFS.existsSync(NodePath.join(cwd, ".git/index"))
    ? NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(NodePath.join(cwd, ".git/index"))).digest("hex") : null;
  const temporaryIndexes = () => NodeFS.readdirSync(NodePath.join(cwd, ".git")).filter((name) => name.startsWith("mcode-review-index-"));
  async function read(view: "unstaged" | "uncommitted" | "staged") {
    const result = await readResult(view);
    if (result.status !== "ready") throw new Error(JSON.stringify(result));
    return result.comparison;
  }
  async function readResult(view: "unstaged" | "uncommitted" | "staged") {
    const before = indexHash();
    try { return await service.readReviewComparison("fixture", view, {}, cwd); }
    finally {
      expect(indexHash()).toBe(before);
      expect(temporaryIndexes()).toEqual([]);
    }
  }
  function commit() {
    git("add", ".");
    git("-c", "core.hooksPath=/dev/null", "commit", "-m", "fixture");
  }
  beforeAll(() => {
    owned = createOwnedTestDatabase();
    repo = new WorkspaceRepo(owned.db, owned.writer);
  });
  afterAll(async () => { await owned.close(); });
  beforeEach(() => {
    cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-review-"));
    git("init", "-b", "main");
    git("config", "user.name", "Review Test");
    git("config", "user.email", "review@example.test");
    git("config", "core.autocrlf", "false");
    service = new GitComparisonService(repo, executor);
  });
  afterEach(() => { NodeFS.rmSync(cwd, { recursive: true, force: true }); });

  it("reports a deleted checkout as missing instead of a Git failure", async () => {
    await NodeFSPromises.rm(cwd, { recursive: true });
    expect(await service.readReviewComparison("fixture", "staged", {}, cwd))
      .toMatchObject({ status: "failed", failure: { kind: "worktree-missing" } });
  });

  it("preserves a Git failure when the checkout exists", async () => {
    write("tracked.txt", "original\n");
    commit();
    expect(await service.readReviewComparison("fixture", "branch", { base: "missing-branch", compare: "HEAD" }, cwd))
      .toMatchObject({ status: "failed", failure: { kind: "git-error" } });
  });

  it("lists literal untracked paths with counts in an unborn repository without creating the real index", async () => {
    write("[notes].md", "one\ntwo\n");
    for (const view of ["unstaged", "uncommitted"] as const) {
      expect(await read(view)).toEqual({
        files: [{ path: "[notes].md", previousPath: null, changeType: "added", binary: false, additions: 2, deletions: 0, untracked: true }],
        additions: 2, deletions: 0,
      });
    }
    expect(indexHash()).toBeNull();
    const patch = await service.readWorkingTreeDiff("fixture", false, { filePath: "[notes].md", repoPath: cwd, untracked: true });
    expect(patch).toContain("@@ -0,0 +1,2 @@\n+one\n+two\n");
    expect(indexHash()).toBeNull();
    expect(temporaryIndexes()).toEqual([]);
  });

  it("pairs a deleted tracked file with its untracked new name", async () => {
    write("old.txt", "one\ntwo\nthree\n");
    commit();
    NodeFS.renameSync(NodePath.join(cwd, "old.txt"), NodePath.join(cwd, "new.txt"));
    expect(git("status", "--porcelain")).toBe("D old.txt\n?? new.txt");
    for (const view of ["unstaged", "uncommitted"] as const) {
      expect((await read(view)).files).toEqual([
        { path: "new.txt", previousPath: "old.txt", changeType: "renamed", binary: false, additions: 0, deletions: 0, untracked: true },
      ]);
    }
    const patch = await service.readWorkingTreeDiff("fixture", false, { filePath: "new.txt", repoPath: cwd, untracked: true, previousPath: "old.txt" });
    expect(patch).toContain("similarity index 100%\nrename from old.txt\nrename to new.txt");
    expect(patch).not.toContain("new file mode");
  });

  it.each([false, true])("excludes an embedded repository with a commit: %s", async (committed) => {
    const nested = NodePath.join(cwd, "[nested]");
    NodeFS.mkdirSync(nested);
    git("-C", nested, "init", "-b", "main");
    NodeFS.writeFileSync(NodePath.join(nested, "inner.txt"), "nested\n");
    if (committed) {
      git("-C", nested, "add", ".");
      git("-C", nested, "-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", "commit", "-m", "nested");
    }
    write("visible.txt", "visible\n");
    for (const view of ["unstaged", "uncommitted"] as const) {
      expect((await read(view)).files).toEqual([
        { path: "visible.txt", previousPath: null, changeType: "added", binary: false, additions: 1, deletions: 0, untracked: true },
      ]);
    }
  });

  it.each([false, true])("tolerates an untracked file removed after listing, single file: %s", async (singleFile) => {
    write("gone.txt", "gone\n");
    let adds = 0;
    service = new GitComparisonService(repo, {
      exec: async (args, options) => {
        if (args.includes("add")) {
          adds++;
          NodeFS.unlinkSync(NodePath.join(cwd, "gone.txt"));
        }
        return executor.exec(args, options);
      },
    });
    if (singleFile) {
      expect(await service.readWorkingTreeDiff("fixture", false, { filePath: "gone.txt", repoPath: cwd, untracked: true })).toBe("");
      expect(await service.readWorkingTreeDiff("fixture", false, { filePath: "gone.txt", repoPath: cwd, untracked: true })).toBe("");
    } else {
      expect(await read("unstaged")).toEqual({ files: [], additions: 0, deletions: 0 });
    }
    expect(adds).toBe(1);
    expect(indexHash()).toBeNull();
    expect(temporaryIndexes()).toEqual([]);
  });

  it("retries surviving untracked paths when another path disappears before add", async () => {
    write("gone.txt", "gone\n");
    write("[kept].txt", "kept\n");
    let adds = 0;
    service = new GitComparisonService(repo, {
      exec: async (args, options) => {
        if (args.includes("add") && ++adds === 1) NodeFS.unlinkSync(NodePath.join(cwd, "gone.txt"));
        return executor.exec(args, options);
      },
    });
    expect(await read("unstaged")).toEqual({
      files: [{ path: "[kept].txt", previousPath: null, changeType: "added", binary: false, additions: 1, deletions: 0, untracked: true }],
      additions: 1, deletions: 0,
    });
    expect(adds).toBe(2);
  });

  it.each([
    { limit: "path count", prefix: "new-", batchSizes: [128, 2] },
    { limit: "command length", prefix: "x".repeat(160), batchSizes: [111, 19] },
  ])("batches untracked paths by $limit without staging tracked edits", async ({ prefix, batchSizes }) => {
    write("tracked.txt", "base\n");
    commit();
    write("tracked.txt", "base\nedit\n");
    const paths = Array.from({ length: 130 }, (_, index) => `${prefix}${String(index).padStart(3, "0")}.txt`);
    for (const path of paths) write(path, "new\n");
    const adds: string[][] = [];
    service = new GitComparisonService(repo, {
      exec: (args, options) => {
        if (args.includes("add")) adds.push(args.slice(args.indexOf("--") + 1));
        return executor.exec(args, options);
      },
    });
    const comparison = await read("unstaged");
    expect(comparison.files).toHaveLength(131);
    expect(comparison.additions).toBe(131);
    expect(comparison.deletions).toBe(0);
    expect(comparison.files.find((file) => file.path === "tracked.txt")).toMatchObject({ additions: 1, deletions: 0, untracked: false });
    expect(adds.map((batch) => batch.length)).toEqual(batchSizes);
    expect(adds.flat().sort()).toEqual(paths.map((path) => `:(literal)${path}`).sort());
    expect(git("diff", "--cached")).toBe("");
  });

  it("returns an empty rename patch when its untracked destination has disappeared", async () => {
    write("old.txt", "base\n");
    commit();
    NodeFS.unlinkSync(NodePath.join(cwd, "old.txt"));
    const before = indexHash();
    expect(await service.readWorkingTreeDiff("fixture", false, { filePath: "new.txt", repoPath: cwd, untracked: true, previousPath: "old.txt" })).toBe("");
    expect(indexHash()).toBe(before);
    expect(temporaryIndexes()).toEqual([]);
  });

  it("preserves the real index stat cache after touching a tracked file", async () => {
    write("tracked.txt", "base\n");
    commit();
    const before = indexHash();
    const later = new Date(Date.now() + 60_000);
    NodeFS.utimesSync(NodePath.join(cwd, "tracked.txt"), later, later);
    for (const view of ["unstaged", "staged", "uncommitted"] as const) {
      expect(await read(view)).toEqual({ files: [], additions: 0, deletions: 0 });
      expect(indexHash(), view).toBe(before);
    }
    for (const staged of [false, true]) {
      expect(await service.readWorkingTreeDiff("fixture", staged, { filePath: "tracked.txt", repoPath: cwd })).toBe("");
      expect(indexHash(), `working-tree staged=${staged}`).toBe(before);
    }
  });

  it.each([false, true])("honours global excludes with observed execution %s", async (observed) => {
    const config = NodePath.join(cwd, ".git", "test-global-config");
    const excludes = NodePath.join(cwd, ".git", "test-global-excludes");
    NodeFS.writeFileSync(excludes, "*.global-ignore\n");
    git("config", "--file", config, "core.excludesFile", excludes);
    vi.stubEnv("GIT_CONFIG_GLOBAL", config);
    if (observed) {
      service = new GitComparisonService(repo, {
        exec: (args, options) => executor.exec(args, { ...options, onStdout: () => {} }),
      });
    }
    try {
      write("hidden.global-ignore", "ignored\n");
      write("visible.txt", "visible\n");
      expect(git("status", "--porcelain")).toBe("?? visible.txt");
      expect((await read("unstaged")).files).toEqual([
        { path: "visible.txt", previousPath: null, changeType: "added", binary: false, additions: 1, deletions: 0, untracked: true },
      ]);
      expect(await service.readReviewState("fixture", cwd)).toEqual(createMockGitReviewState({
        head: null,
        uncommitted: { staged: 0, unstaged: 0, untracked: 1 },
        branchDefault: { unavailable: "unborn" },
      }));
    } finally { vi.unstubAllEnvs(); }
  });

  it("keeps staged and unstaged edits distinct, preserves intent-to-add, and excludes ignored files", async () => {
    write("tracked.txt", "base\n");
    write(".gitignore", "ignored.txt\n");
    commit();
    write("tracked.txt", "base\nstaged\n");
    git("add", "tracked.txt");
    write("tracked.txt", "base\nstaged\nunstaged\n");
    write("intent.txt", "intent\n");
    git("add", "-N", "intent.txt");
    write("ignored.txt", "ignored\n");
    expect(git("status", "--porcelain")).toBe("A intent.txt\nMM tracked.txt");
    expect((await read("unstaged")).files).toEqual([
      { path: "intent.txt", previousPath: null, changeType: "added", binary: false, additions: 1, deletions: 0, untracked: false },
      { path: "tracked.txt", previousPath: null, changeType: "modified", binary: false, additions: 1, deletions: 0, untracked: false },
    ]);
    expect((await read("uncommitted")).files).toEqual([
      { path: "intent.txt", previousPath: null, changeType: "added", binary: false, additions: 1, deletions: 0, untracked: false },
      { path: "tracked.txt", previousPath: null, changeType: "modified", binary: false, additions: 2, deletions: 0, untracked: false },
    ]);
    expect((await read("staged")).files).toEqual([
      { path: "tracked.txt", previousPath: null, changeType: "modified", binary: false, additions: 1, deletions: 0, untracked: false },
    ]);
  });

  it("preserves unmerged stages and returns one entry for the conflicted path", async () => {
    write("conflict.txt", "base\n");
    commit();
    git("checkout", "-b", "other");
    write("conflict.txt", "other\n");
    commit();
    git("checkout", "main");
    write("conflict.txt", "main\n");
    commit();
    expect(() => git("merge", "other")).toThrow();
    expect(git("status", "--porcelain")).toBe("UU conflict.txt");
    write("notes.md", "notes\n");
    expect((await read("unstaged")).files).toEqual([
      { path: "conflict.txt", previousPath: null, changeType: "modified", binary: false, additions: 4, deletions: 0, untracked: false },
      { path: "notes.md", previousPath: null, changeType: "added", binary: false, additions: 1, deletions: 0, untracked: true },
    ]);
    expect((await read("uncommitted")).files).toEqual([
      { path: "conflict.txt", previousPath: null, changeType: "modified", binary: false, additions: 4, deletions: 0, untracked: false },
      { path: "notes.md", previousPath: null, changeType: "added", binary: false, additions: 1, deletions: 0, untracked: true },
    ]);
  });

  it("reports a corrupt index as a typed Git error and preserves its bytes", async () => {
    NodeFS.writeFileSync(NodePath.join(cwd, ".git/index"), "unreadable index data");
    await expect(readResult("unstaged")).resolves.toMatchObject({ status: "failed", failure: { kind: "git-error" } });
  });

  it("never substitutes an empty index when copying the real index fails", async () => {
    write("tracked.txt", "tracked\n");
    commit();
    write("notes.md", "notes\n");
    const failure = Object.assign(new Error("permission denied"), { code: "EACCES" });
    const copy = vi.mocked(NodeFSPromises.copyFile).mockClear().mockRejectedValueOnce(failure);
    try {
      await expect(readResult("unstaged")).resolves.toMatchObject({ status: "failed", failure: { kind: "git-error" } });
      expect(copy).toHaveBeenCalledTimes(1);
    } finally { copy.mockReset(); }
  });

  it.each(["failure", "timeout"])("cleans the temporary index after a diff %s", async (mode) => {
    write("base.txt", "base\n");
    commit();
    write("notes.md", "notes\n");
    const boundary: GitExecutor = {
      exec: async (args, options) => {
        if (args.includes("--name-status")) throw Object.assign(new Error("injected Git failure"), { killed: mode === "timeout" });
        return executor.exec(args, options);
      },
    };
    service = new GitComparisonService(repo, boundary);
    await expect(readResult("unstaged")).resolves.toMatchObject({ status: "failed", failure: { kind: mode === "timeout" ? "timeout" : "git-error" } });
  });

  it("cleans the temporary index and lock after add times out", async () => {
    write("notes.md", "notes\n");
    service = new GitComparisonService(repo, {
      exec: async (args, options) => {
        if (args.includes("add")) {
          const temporary = options?.env?.GIT_INDEX_FILE;
          if (!temporary) throw new Error("Expected a temporary index");
          NodeFS.writeFileSync(`${temporary}.lock`, "partial index");
          throw Object.assign(new Error("Git timed out"), { killed: true });
        }
        return executor.exec(args, options);
      },
    });
    await expect(readResult("unstaged")).resolves.toMatchObject({ status: "failed", failure: { kind: "timeout" } });
  });

  it("keeps dirty counts when origin/HEAD points to a missing ref", async () => {
    write("tracked.txt", "base\n");
    commit();
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    write("tracked.txt", "changed\n");
    write("notes.md", "notes\n");
    expect(await service.readReviewState("fixture", cwd)).toEqual(createMockGitReviewState({
      head: git("rev-parse", "HEAD"),
      uncommitted: { staged: 0, unstaged: 1, untracked: 1 },
      branchDefault: { base: "refs/remotes/origin/main", compare: "refs/heads/main" },
    }));
  });

  it("counts untracked-only and staged-only trees as dirty without refreshing the real index", async () => {
    write("notes.md", "notes\n");
    const before = indexHash();
    expect(await service.readReviewState("fixture", cwd)).toEqual(createMockGitReviewState({
      head: null,
      uncommitted: { staged: 0, unstaged: 0, untracked: 1 },
      branchDefault: { unavailable: "unborn" },
    }));
    expect(indexHash()).toBe(before);
    git("add", "notes.md");
    const staged = indexHash();
    expect(await service.readReviewState("fixture", cwd)).toEqual(createMockGitReviewState({
      head: null,
      uncommitted: { staged: 1, unstaged: 0, untracked: 0 },
      branchDefault: { unavailable: "unborn" },
    }));
    expect(indexHash()).toBe(staged);
  });

  it.each(["success", "failure"])("preserves a comparison %s when temporary index cleanup fails", async (outcome) => {
    write("notes.md", "notes\n");
    const failure = Object.assign(new Error("Git timed out"), { killed: true, stderr: "Git timed out" });
    service = new GitComparisonService(repo, {
      exec: (args, options) => {
        if (outcome === "failure" && args.includes("--name-status")) return Promise.reject(failure);
        return executor.exec(args, options);
      },
    });
    const unlink = vi.mocked(NodeFSPromises.unlink).mockRejectedValueOnce(
      Object.assign(new Error("index busy"), { code: "EBUSY" }),
    );
    const before = indexHash();
    try {
      const result = service.readReviewComparison("fixture", "unstaged", {}, cwd);
      if (outcome === "failure") {
        await expect(result).resolves.toEqual({ status: "failed", failure: { kind: "timeout", summary: "Git comparison timed out", detail: "Git timed out" } });
      } else {
        const ready = await result;
        if (ready.status !== "ready") throw new Error(JSON.stringify(ready));
        expect(ready.comparison).toEqual({
          files: [{ path: "notes.md", previousPath: null, changeType: "added", binary: false, additions: 1, deletions: 0, untracked: true }],
          additions: 1, deletions: 0,
        });
      }
      expect(indexHash()).toBe(before);
      expect(temporaryIndexes()).toHaveLength(1);
    } finally { unlink.mockReset(); }
  });

  it("probes commits ahead and the ADR-0007 local branch default", async () => {
    write("base.txt", "base\n");
    commit();
    git("checkout", "-b", "feature");
    write("feature.txt", "feature\n");
    commit();
    const before = indexHash();
    expect(await service.readReviewState("fixture", cwd)).toEqual(createMockGitReviewState({
      head: git("rev-parse", "HEAD"), branch: "feature",
      commitsAhead: { count: 1, base: "refs/heads/main" },
      branchDefault: { base: "refs/heads/main", compare: "refs/heads/feature" },
    }));
    expect(indexHash()).toBe(before);
  });

  it("diffs a diverged local branch against its origin twin from the fork point, in the picked direction", async () => {
    write("shared.txt", "base\n");
    commit();
    git("checkout", "-b", "remote-side");
    write("shared.txt", "origin\n");
    commit();
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("checkout", "main");
    git("branch", "-D", "remote-side");
    write("shared.txt", "local\n");
    write("local.txt", "local only\n");
    commit();
    const compare = async (base: string, head: string) => {
      const result = await service.readReviewComparison("fixture", "branch", { base, compare: head }, cwd);
      if (result.status !== "ready") throw new Error(JSON.stringify(result));
      return result.comparison.files.map(({ path, changeType, additions, deletions }) => ({ path, changeType, additions, deletions }));
    };
    expect(await compare("refs/remotes/origin/main", "refs/heads/main")).toEqual([
      { path: "local.txt", changeType: "added", additions: 1, deletions: 0 },
      { path: "shared.txt", changeType: "modified", additions: 1, deletions: 1 },
    ]);
    expect(await compare("refs/heads/main", "refs/remotes/origin/main")).toEqual([
      { path: "shared.txt", changeType: "modified", additions: 1, deletions: 1 },
    ]);
    const patch = await service.readBranchComparisonDiff("fixture", "refs/remotes/origin/main", "refs/heads/main", { filePath: "shared.txt", repoPath: cwd });
    expect(patch).toContain("-base\n+local\n");
    expect(patch).not.toMatch(/^[-+]origin$/m);
  });

  it("hides whitespace-only edits but retains mode-only changes and pure renames", async () => {
    write("space.txt", "a b\n");
    write("mode.txt", "mode\n");
    write("old.txt", "rename\n");
    write("code.txt", "before\n");
    commit();
    write("space.txt", "a  b\n");
    write("code.txt", "after\n");
    git("mv", "old.txt", "new.txt");
    git("add", ".");
    git("update-index", "--chmod=+x", "mode.txt");

    const before = indexHash();
    expect(await service.readReviewComparison("fixture", "staged", { ignoreWhitespace: true }, cwd)).toEqual({
      status: "ready", comparison: { files: [
        { path: "code.txt", previousPath: null, changeType: "modified", binary: false, additions: 1, deletions: 1, untracked: false },
        { path: "mode.txt", previousPath: null, changeType: "modified", binary: false, additions: 0, deletions: 0, untracked: false },
        { path: "new.txt", previousPath: "old.txt", changeType: "renamed", binary: false, additions: 0, deletions: 0, untracked: false },
      ], additions: 1, deletions: 1 },
    });
    expect((await read("staged")).files.map((file) => file.path)).toEqual(["code.txt", "mode.txt", "new.txt", "space.txt"]);
    expect(await service.readWorkingTreeDiff("fixture", true, { filePath: "space.txt", repoPath: cwd, ignoreWhitespace: true })).toBe("");
    expect(await service.readWorkingTreeDiff("fixture", true, { filePath: "mode.txt", repoPath: cwd, ignoreWhitespace: true })).toContain("new mode 100755");
    expect(indexHash()).toBe(before);
  });

  it("uses -w through the intent-to-add path without dropping new files", async () => {
    write("space.txt", "a b\n");
    commit();
    write("space.txt", "a  b\n");
    write("new.txt", "new\n");
    const before = indexHash();
    expect(await service.readReviewComparison("fixture", "unstaged", { ignoreWhitespace: true }, cwd)).toMatchObject({
      status: "ready", comparison: { files: [{ path: "new.txt", changeType: "added", untracked: true }], additions: 1, deletions: 0 },
    });
    expect(await service.readWorkingTreeDiff("fixture", false, { filePath: "space.txt", repoPath: cwd, untracked: true, ignoreWhitespace: true })).toBe("");
    expect(await service.readWorkingTreeDiff("fixture", false, { filePath: "new.txt", repoPath: cwd, untracked: true, ignoreWhitespace: true })).toContain("+new");
    expect(indexHash()).toBe(before);
    expect(temporaryIndexes()).toEqual([]);
  });

  it.each([false, true])("keeps same-stat tracked edits in selected diffs (untracked: %s)", async (includeUntracked) => {
    git("config", "core.trustctime", "false");
    const timestamp = new Date("2000-01-01T00:00:00Z");
    const tracked = NodePath.join(cwd, "tracked.ts");
    write("tracked.ts", "one\n");
    NodeFS.utimesSync(tracked, timestamp, timestamp);
    commit();
    // Preserve a racily clean entry without depending on filesystem clock resolution.
    NodeFS.utimesSync(NodePath.join(cwd, ".git/index"), timestamp, timestamp);
    write("tracked.ts", "two\n");
    NodeFS.utimesSync(tracked, timestamp, timestamp);
    if (includeUntracked) write("[new].md", "fresh\n");
    const before = indexHash();
    expect(git("diff", "HEAD", "--", "tracked.ts")).toContain("+two");
    // Linux copies get a new mtime; Windows copies can preserve the source mtime.
    vi.mocked(NodeFSPromises.copyFile).mockImplementationOnce(async (source, destination) => {
      NodeFS.copyFileSync(source, destination);
      const copiedAt = new Date();
      NodeFS.utimesSync(destination, copiedAt, copiedAt);
    });

    const diff = await service.readSelectedPathsDiff(cwd, includeUntracked ? ["tracked.ts", "[new].md"] : ["tracked.ts"]);

    expect(diff.stat).toContain("tracked.ts");
    expect(diff.patch).toContain("-one\n+two");
    if (includeUntracked) expect(diff.patch).toContain("+fresh");
    expect(indexHash()).toBe(before);
    expect(temporaryIndexes()).toEqual([]);
  });

  it("diffs only the selected paths from HEAD, untracked included, without touching the real index", async () => {
    write("tracked.ts", "one\n");
    write("other.ts", "one\n");
    commit();
    write("tracked.ts", "two\n");
    write("other.ts", "two\n");
    write("[new].md", "fresh\n");
    const before = indexHash();

    const diff = await service.readSelectedPathsDiff(cwd, ["tracked.ts", "[new].md"]);

    expect(diff.stat).toContain("tracked.ts");
    expect(diff.stat).toContain("[new].md");
    expect(diff.patch).toContain("+fresh");
    expect(diff.patch).not.toContain("other.ts");
    expect(indexHash()).toBe(before);
    expect(temporaryIndexes()).toEqual([]);
  });
});
