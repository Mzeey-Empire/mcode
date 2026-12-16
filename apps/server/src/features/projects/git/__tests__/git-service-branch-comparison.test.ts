import { describe, it, expect, beforeEach, vi } from "vitest";
import * as NodeFS from "fs";
import { GitComparisonService } from "../git-comparison-service.js";
import { GitRepositoryService } from "../git-repository-service.js";
import { createMockGitExecutor } from "../execution/__tests__/mock-git-executor.js";

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock("fs", () => ({
  existsSync: vi.fn(),
  mkdirSync: vi.fn(),
}));

vi.mock("fs/promises", () => ({
  // The checkout guard awaits access(); resolving means the checkout exists.
  access: vi.fn(async () => undefined),
  rm: vi.fn(),
  rename: vi.fn(),
  rmdir: vi.fn(),
}));

vi.mock("@mcode/shared", () => ({
  getMcodeDir: () => "/mock/mcode",
  validateBranchName: vi.fn(),
  validateWorktreeName: vi.fn(),
  logger: mockLogger,
}));

import type { Mock } from "vitest";
import type { GitExecOptions, GitExecResult } from "../execution/types.js";

/**
 * Builds the `git branch -a --format=...` output the standalone ref lister
 * parses: one line per ref, fields joined by `|||`
 * (refname, refname:short, objectname:short, HEAD marker, worktreepath).
 */
function branchListOutput(
  rows: Array<{ full: string; short: string; head?: boolean }>,
): string {
  return rows
    .map((r) => `${r.full}|||${r.short}|||abc1234|||${r.head ? "*" : ""}|||`)
    .join("\n");
}

const REPO = "/repo";

type BranchComparisonScenario = {
  current: string;
  branches: Array<{ full: string; short: string; head?: boolean }>;
  hasCommits?: boolean;
  defaultBranch?: string | null;
  localDefaultBranches?: string[];
  upstream?: string | null;
};

type GitScenarioResponse = { stdout: string; stderr: string };

function resolveBranchComparisonScenario(scenario: BranchComparisonScenario) {
  return {
    ...scenario,
    hasCommits: scenario.hasCommits ?? true,
    defaultBranch: scenario.defaultBranch === undefined ? "main" : scenario.defaultBranch,
    localDefaultBranches: scenario.localDefaultBranches ?? [],
    upstream: scenario.upstream === undefined ? null : scenario.upstream,
  };
}

function mockBranchComparisonGit(
  args: string[],
  scenario: ReturnType<typeof resolveBranchComparisonScenario>,
): GitScenarioResponse {
  if (args.includes("--symbolic-full-name")) {
    const ref = args.at(-1) ?? "";
    return { stdout: `${ref.startsWith("origin/") ? "refs/remotes/" : "refs/heads/"}${ref}\n`, stderr: "" };
  }
  const handlers = [
    branchListScenarioResponse,
    abbreviatedRefScenarioResponse,
    verifiedHeadScenarioResponse,
    symbolicRefScenarioResponse,
    missingRemoteScenarioResponse,
    localRefScenarioResponse,
  ];
  for (const handler of handlers) {
    const response = handler(args, scenario);
    if (response) return response;
  }
  return { stdout: "", stderr: "" };
}

function branchListScenarioResponse(
  args: string[],
  scenario: ReturnType<typeof resolveBranchComparisonScenario>,
): GitScenarioResponse | null {
  return args.includes("branch") && args.includes("-a")
    ? { stdout: branchListOutput(scenario.branches), stderr: "" }
    : null;
}

function abbreviatedRefScenarioResponse(
  args: string[],
  scenario: ReturnType<typeof resolveBranchComparisonScenario>,
): GitScenarioResponse | null {
  if (!args.includes("rev-parse") || !args.includes("--abbrev-ref")) return null;
  if (!args.includes("@{upstream}")) return { stdout: `${scenario.current}\n`, stderr: "" };
  if (!scenario.upstream) throw new Error("no upstream");
  return { stdout: `${scenario.upstream}\n`, stderr: "" };
}

function verifiedHeadScenarioResponse(
  args: string[],
  scenario: ReturnType<typeof resolveBranchComparisonScenario>,
): GitScenarioResponse | null {
  if (!args.includes("rev-parse") || !args.includes("--verify")) return null;
  // `rev-parse --verify --quiet HEAD` exits 1 with no stderr on an unborn branch.
  if (!scenario.hasCommits) throw Object.assign(new Error("unborn"), { code: 1, stderr: "" });
  return { stdout: "deadbeef\n", stderr: "" };
}

function symbolicRefScenarioResponse(
  args: string[],
  scenario: ReturnType<typeof resolveBranchComparisonScenario>,
): GitScenarioResponse | null {
  if (!args.includes("symbolic-ref")) return null;
  if (scenario.defaultBranch === null) throw new Error("no origin head");
  return { stdout: `origin/${scenario.defaultBranch}\n`, stderr: "" };
}

function missingRemoteScenarioResponse(
  args: string[],
  _scenario: ReturnType<typeof resolveBranchComparisonScenario>,
): GitScenarioResponse | null {
  if (!args.includes("remote")) return null;
  throw new Error("no origin");
}

function localRefScenarioResponse(
  args: string[],
  scenario: ReturnType<typeof resolveBranchComparisonScenario>,
): GitScenarioResponse | null {
  if (!args.includes("show-ref")) return null;
  const branch = (args.at(-1) ?? "").replace("refs/heads/", "");
  if (!scenario.localDefaultBranches.includes(branch)) throw new Error("missing local default");
  return { stdout: "", stderr: "" };
}

describe("GitComparisonService.resolveBranchComparison", () => {
  let gitService: GitComparisonService;
  let execFn: Mock<(args: string[], opts?: GitExecOptions) => Promise<GitExecResult>>;

  beforeEach(() => {
    vi.resetAllMocks();
    const mock = createMockGitExecutor();
    execFn = mock.execFn;
    const workspaceRepo = { findById: () => undefined };
    gitService = new GitComparisonService(
      workspaceRepo,
      mock.executor,
      new GitRepositoryService(workspaceRepo, mock.executor),
    );
  });

  /**
   * Wire the git mocks for one scenario. `current` is the abbreviated HEAD ref
   * (a branch name, or "HEAD" when detached); `hasCommits` toggles the unborn
   * path; `defaultBranch` is what `symbolic-ref origin/HEAD` resolves to.
   */
  function setup(opts: BranchComparisonScenario) {
    const scenario = resolveBranchComparisonScenario(opts);
    execFn.mockImplementation(async (args: string[]) => mockBranchComparisonGit(args, scenario));
  }

  it("prefers upstream over origin default when the branch tracks a remote", async () => {
    setup({
      current: "feat/x",
      upstream: "origin/feat/x",
      branches: [
        { full: "refs/heads/main", short: "main" },
        { full: "refs/heads/feat/x", short: "feat/x", head: true },
        { full: "refs/remotes/origin/main", short: "origin/main" },
        { full: "refs/remotes/origin/feat/x", short: "origin/feat/x" },
      ],
    });

    const result = await gitService.resolveBranchComparison("ws", REPO);

    expect(result).toMatchObject({
      base: "refs/remotes/origin/feat/x",
      compare: "refs/heads/feat/x",
      isUnborn: false,
      isComparisonAvailable: true,
    });
  });

  it("compares origin default → current when the branch has no upstream", async () => {
    setup({
      current: "feat/x",
      branches: [
        { full: "refs/heads/main", short: "main" },
        { full: "refs/heads/feat/x", short: "feat/x", head: true },
        { full: "refs/remotes/origin/main", short: "origin/main" },
      ],
    });

    const result = await gitService.resolveBranchComparison("ws", REPO);

    expect(result).toMatchObject({
      base: "refs/remotes/origin/main",
      compare: "refs/heads/feat/x",
      isUnborn: false,
      isComparisonAvailable: true,
    });
  });

  it("shows unpushed commits on the default branch when upstream is set", async () => {
    setup({
      current: "main",
      upstream: "origin/main",
      branches: [
        { full: "refs/heads/main", short: "main", head: true },
        { full: "refs/remotes/origin/main", short: "origin/main" },
      ],
    });

    const result = await gitService.resolveBranchComparison("ws", REPO);

    expect(result).toMatchObject({
      base: "refs/remotes/origin/main",
      compare: "refs/heads/main",
      isUnborn: false,
      isComparisonAvailable: true,
    });
  });

  it("shows unpushed commits on the default branch without upstream", async () => {
    setup({
      current: "main",
      branches: [
        { full: "refs/heads/main", short: "main", head: true },
        { full: "refs/remotes/origin/main", short: "origin/main" },
      ],
    });

    const result = await gitService.resolveBranchComparison("ws", REPO);

    expect(result).toMatchObject({
      base: "refs/remotes/origin/main",
      compare: "refs/heads/main",
      isUnborn: false,
      isComparisonAvailable: true,
    });
  });

  it("marks comparison unavailable on a local-only default branch", async () => {
    setup({
      current: "main",
      defaultBranch: null,
      localDefaultBranches: ["main"],
      branches: [{ full: "refs/heads/main", short: "main", head: true }],
    });

    const result = await gitService.resolveBranchComparison("ws", REPO);

    expect(result).toMatchObject({
      base: "refs/heads/main",
      compare: "refs/heads/main",
      isUnborn: false,
      isComparisonAvailable: false,
    });
  });

  it("compares base → HEAD on a detached HEAD", async () => {
    setup({
      current: "HEAD",
      branches: [
        { full: "refs/heads/main", short: "main" },
        { full: "refs/remotes/origin/main", short: "origin/main" },
      ],
    });

    const result = await gitService.resolveBranchComparison("ws", REPO);

    expect(result).toMatchObject({
      base: "refs/remotes/origin/main",
      compare: "HEAD",
      isUnborn: false,
      isComparisonAvailable: true,
    });
  });

  it("uses the saved base for a branchless checkout", async () => {
    setup({
      current: "HEAD",
      branches: [
        { full: "(no branch)", short: "(no branch)", head: true },
        { full: "refs/heads/main", short: "main" },
        { full: "refs/remotes/origin/main", short: "origin/main" },
      ],
    });

    const result = await gitService.resolveBranchComparison("ws", REPO, "release");

    expect(result).toMatchObject({
      base: "refs/heads/release",
      compare: "HEAD",
      isUnborn: false,
      isComparisonAvailable: true,
    });
  });

  it("reports an explicit empty state on an unborn branch", async () => {
    setup({
      current: "main",
      branches: [],
      hasCommits: false,
    });

    const result = await gitService.resolveBranchComparison("ws", REPO);

    expect(result).toEqual({
      base: null,
      compare: null,
      isUnborn: true,
      isComparisonAvailable: false,
    });
  });

  it("uses a non-main origin default branch", async () => {
    setup({
      current: "feat/y",
      defaultBranch: "develop",
      branches: [
        { full: "refs/heads/develop", short: "develop" },
        { full: "refs/heads/feat/y", short: "feat/y", head: true },
        { full: "refs/remotes/origin/develop", short: "origin/develop" },
      ],
    });

    const result = await gitService.resolveBranchComparison("ws", REPO);

    expect(result).toMatchObject({
      base: "refs/remotes/origin/develop",
      compare: "refs/heads/feat/y",
      isComparisonAvailable: true,
    });
  });

  it("falls back to a local main branch when origin is unavailable", async () => {
    setup({
      current: "feat/local-only",
      defaultBranch: null,
      localDefaultBranches: ["main"],
      branches: [
        { full: "refs/heads/main", short: "main" },
        { full: "refs/heads/feat/local-only", short: "feat/local-only", head: true },
      ],
    });

    const result = await gitService.resolveBranchComparison("ws", REPO);

    expect(result).toMatchObject({
      base: "refs/heads/main",
      compare: "refs/heads/feat/local-only",
      isUnborn: false,
      isComparisonAvailable: true,
    });
  });

  it("opens with no base when no default branch can be detected", async () => {
    setup({
      current: "feat/unknown-base",
      defaultBranch: null,
      branches: [
        { full: "refs/heads/feat/unknown-base", short: "feat/unknown-base", head: true },
      ],
    });

    const result = await gitService.resolveBranchComparison("ws", REPO);

    expect(result).toMatchObject({
      base: null,
      compare: "refs/heads/feat/unknown-base",
      isUnborn: false,
      isComparisonAvailable: true,
    });
  });
});

describe("GitComparisonService branch comparison ranges", () => {
  let gitService: GitComparisonService;
  let execFn: Mock<(args: string[], opts?: GitExecOptions) => Promise<GitExecResult>>;

  beforeEach(() => {
    vi.resetAllMocks();
    const mock = createMockGitExecutor();
    execFn = mock.execFn;
    const workspaceRepo = { findById: () => undefined };
    gitService = new GitComparisonService(
      workspaceRepo,
      mock.executor,
      new GitRepositoryService(workspaceRepo, mock.executor),
    );
    execFn.mockResolvedValue({ stdout: "a.ts\nb.ts", stderr: "" });
    vi.mocked(NodeFS.existsSync).mockReturnValue(true);
  });


  it("diffs an explicit pair three-dot for branchDiff with renames", async () => {
    await gitService.readBranchComparisonDiff("ws", "main", "origin/main", { filePath: "a.ts", repoPath: REPO });

    expect(execFn).toHaveBeenCalledWith(
      ["-C", REPO, "diff", "--find-renames", "main...origin/main", "--", "a.ts"],
      expect.objectContaining({ timeout: expect.any(Number) }),
    );
  });

  it("rejects a ref that could smuggle a git flag (argument injection)", async () => {
    await expect(
      gitService.readReviewComparison("ws", "branch", { base: "--output=/tmp/pwned", compare: "HEAD" }, REPO),
    ).resolves.toMatchObject({ status: "failed", failure: { kind: "unsafe-ref" } });
    await expect(
      gitService.readBranchComparisonDiff("ws", "main", "-rf", { repoPath: REPO }),
    ).rejects.toThrow(/unsafe git ref/i);
    expect(execFn).not.toHaveBeenCalled();
  });

  it("falls back to the detected default base ...HEAD when no pair is given", async () => {
    // symbolic-ref resolves the default branch; the diff call returns the files.
    execFn.mockImplementation(async (args: string[]) => {
      if (args.includes("symbolic-ref")) return { stdout: "origin/main\n", stderr: "" };
      return { stdout: "a.ts", stderr: "" };
    });

    await gitService.readReviewComparison("ws", "branch", {}, REPO);

    expect(execFn).toHaveBeenCalledWith(
      ["-C", REPO, "diff", "--name-status", "-z", "--find-renames", "--find-copies", "main...HEAD"],
      expect.objectContaining({ timeout: expect.any(Number) }),
    );
  });

  it("reports no base when no default base is detected", async () => {
    execFn.mockImplementation(async (args: string[]) => {
      if (args.includes("symbolic-ref")) throw new Error("no origin head");
      if (args.includes("remote")) throw new Error("no origin");
      if (args.includes("show-ref")) throw new Error("missing local default");
      return { stdout: "a.ts", stderr: "" };
    });

    const result = await gitService.readReviewComparison("ws", "branch", {}, REPO);

    expect(result).toEqual({ status: "unavailable", reason: "no-base" });
    expect(execFn).not.toHaveBeenCalledWith(
      expect.arrayContaining(["diff"]),
      expect.anything(),
    );
  });
});
