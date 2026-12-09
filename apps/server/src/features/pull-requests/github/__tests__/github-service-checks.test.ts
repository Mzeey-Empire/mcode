import "reflect-metadata";
import { describe, it, expect, beforeEach, vi } from "vitest";
import * as NodeEvents from "node:events";

const { mockExecFile } = vi.hoisted(() => ({
  mockExecFile: vi.fn(),
}));
const { mockKillProcessTree } = vi.hoisted(() => ({
  mockKillProcessTree: vi.fn(),
}));

vi.mock("node:child_process", () => ({
  execFile: mockExecFile,
}));

vi.mock("../../../../runtime/process/containment/process-kill.js", () => ({
  killProcessTree: mockKillProcessTree,
}));

vi.mock("@mcode/shared", () => ({
  getMcodeDir: () => "/mock/mcode",
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { GithubService } from "../github-service.js";
import { GitRepositoryService } from "../../../projects/git/git-repository-service.js";
import { GithubPullRequestClient } from "../github-pull-request-client.js";

const gitRepository = new GitRepositoryService({ findById: () => undefined }, {
  exec: async () => { throw new Error("Unexpected git command"); },
});
const pullRequestClient = new GithubPullRequestClient();

const TEST_HOST_RUNTIME = { platform: "win32", architecture: "x64", nodeAbi: "127" } as const;

type CallbackFn = (error: Error | null, stdout: string, stderr: string) => void;

function githubWatchPr(number: number, state: "OPEN" | "CLOSED" | "MERGED", isDraft = false) {
  return { number, state, isDraft, title: `PR ${number}`, url: `https://github.com/o/r/pull/${number}` };
}

async function waitFor(
  predicate: () => boolean,
  message: string,
  maxTurns = 100,
): Promise<void> {
  for (let i = 0; i < maxTurns; i++) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(message);
}

describe("GithubService.cancelForRepoPath", () => {
  let ghService: GithubService;

  beforeEach(() => {
    vi.clearAllMocks();
    mockKillProcessTree.mockResolvedValue(undefined);
    ghService = new GithubService({ findById: () => undefined }, TEST_HOST_RUNTIME, gitRepository, pullRequestClient);
  });

  it("terminates active gh processes for normalized matching repo paths", async () => {
    let child!: NodeEvents.EventEmitter & { pid: number };
    mockExecFile.mockImplementation(
      (_cmd: string, _args: string[], _opts: unknown, _cb: CallbackFn) => {
        child = Object.assign(new NodeEvents.EventEmitter(), { pid: 6789 });
        return child;
      },
    );

    void ghService.getBranchPr("main", "C:\\Repo\\Worktree\\");
    await waitFor(() => Boolean(child), "gh process did not start");

    await ghService.cancelForRepoPath("c:/repo/worktree");

    expect(mockKillProcessTree).toHaveBeenCalledWith(6789, { platform: "win32" });
  });
});

describe("GithubService.getPullRequestWatchSnapshots", () => {
  let ghService: GithubService;

  beforeEach(() => {
    vi.clearAllMocks();
    mockKillProcessTree.mockResolvedValue(undefined);
    ghService = new GithubService({ findById: () => undefined }, TEST_HOST_RUNTIME, gitRepository, pullRequestClient);
    vi.spyOn(ghService, "resolveRepoSlug").mockResolvedValue("owner/test-repo");
  });

  it("fetches two pull request snapshots in one GraphQL subprocess", async () => {
    mockExecFile.mockImplementation(
      (_cmd: string, args: string[], _opts: unknown, cb: CallbackFn) => {
        expect(args.slice(0, 2)).toEqual(["api", "graphql"]);
        expect(args.find((arg) => arg.startsWith("query="))).toContain("pr0: pullRequest");
        expect(args.find((arg) => arg.startsWith("query="))).toContain("pr1: pullRequest");
        cb(null, JSON.stringify({
          data: {
            repository: {
              pr0: {
                ...githubWatchPr(41, "OPEN", true),
                commits: {
                  nodes: [{
                    commit: {
                      statusCheckRollup: {
                        contexts: {
                          nodes: [{
                            __typename: "CheckRun",
                            name: "test",
                            status: "IN_PROGRESS",
                            conclusion: null,
                            startedAt: "2026-07-18T10:00:00Z",
                            completedAt: null,
                            checkSuite: { app: { databaseId: 15368 } },
                          }],
                        },
                      },
                    },
                  }],
                },
              },
              pr1: {
                ...githubWatchPr(42, "MERGED"),
                commits: { nodes: [] },
              },
            },
          },
        }), "");
      },
    );

    const snapshots = await ghService.getPullRequestWatchSnapshots([
      { threadId: "thread-1", prNumber: 41, repoPath: "/repo" },
      { threadId: "thread-2", prNumber: 42, repoPath: "/repo" },
    ]);

    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]).toMatchObject({
      threadId: "thread-1",
      prNumber: 41,
      state: "draft",
      title: "PR 41",
      url: "https://github.com/o/r/pull/41",
      checks: { aggregate: "pending" },
    });
    expect(snapshots[1]).toMatchObject({
      threadId: "thread-2",
      prNumber: 42,
      state: "merged",
      checks: { aggregate: "no_checks" },
    });
  });

  it("keeps the latest check suite per workflow even when start times match", async () => {
    const run = (databaseId: number, conclusion: string, workflow = 1) => ({
      __typename: "CheckRun", name: "PR Title", databaseId, status: "COMPLETED", conclusion,
      startedAt: "2026-07-18T10:00:00Z", completedAt: "2026-07-18T10:01:00Z",
      checkSuite: { databaseId, app: { databaseId: 10 }, workflowRun: { workflow: { databaseId: workflow } } },
    });
    mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: CallbackFn) => {
      cb(null, JSON.stringify({ data: { repository: { pr0: {
        ...githubWatchPr(41, "OPEN"),
        commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [
          run(1, "CANCELLED"), run(2, "SUCCESS"), run(3, "SUCCESS"), run(4, "FAILURE", 2),
        ] } } } }] },
      } } } }), "");
    });
    const snapshots = await ghService.getPullRequestWatchSnapshots([
      { threadId: "thread-1", prNumber: 41, repoPath: "/repo" },
    ]);
    expect(snapshots[0]?.checks).toMatchObject({ aggregate: "failing", runs: [
      { name: "PR Title", conclusion: "success" }, { name: "PR Title", conclusion: "failure" },
    ] });
  });

  it.each([
    { output: JSON.stringify({ data: { repository: { pr0: githubWatchPr(41, "OPEN"), pr1: null } }, errors: [{ type: "NOT_FOUND", path: ["repository", "pr1"] }] }), numbers: [41] },
    { output: "not JSON", numbers: [] },
    { output: JSON.stringify({ errors: [{ type: "FORBIDDEN" }] }), numbers: [] },
  ])("keeps only resolved snapshots after a failed gh batch: $numbers", async ({ output, numbers }) => {
    mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: CallbackFn) => {
      cb(new Error("gh exited 1"), output, "failed");
    });
    const snapshots = await ghService.getPullRequestWatchSnapshots([
      { threadId: "thread-1", prNumber: 41, repoPath: "/repo" },
      { threadId: "thread-2", prNumber: 42, repoPath: "/repo" },
    ]);
    expect(snapshots.map(({ prNumber }) => prNumber)).toEqual(numbers);
    if (numbers.length > 0) expect(snapshots[0]).toMatchObject({ state: "open", title: "PR 41", threadId: "thread-1" });
  });

  it.each([
    { path: ["repository", "pr1", "commits", "nodes", 0, "commit", "statusCheckRollup"], numbers: [41] },
    { path: undefined, numbers: [] },
    { path: ["viewer", "pr1"], numbers: [] },
  ])("omits errored aliases and rejects batches with unknown error scope: $path", async ({ path, numbers }) => {
    mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: CallbackFn) => {
      cb(new Error("gh exited 1"), JSON.stringify({
        data: {
          repository: {
            pr0: githubWatchPr(41, "OPEN"),
            pr1: {
              ...githubWatchPr(42, "OPEN"),
              commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
            },
          },
        },
        errors: [{ type: "FORBIDDEN", path }],
      }), "failed");
    });

    const snapshots = await ghService.getPullRequestWatchSnapshots([
      { threadId: "thread-1", prNumber: 41, repoPath: "/repo" },
      { threadId: "thread-2", prNumber: 42, repoPath: "/repo" },
    ]);

    expect(snapshots.map(({ prNumber }) => prNumber)).toEqual(numbers);
  });

  it("queries a duplicated pull request once and fans the snapshot out to both threads", async () => {
    mockExecFile.mockImplementation(
      (_cmd: string, args: string[], _opts: unknown, cb: CallbackFn) => {
        const query = args.find((arg) => arg.startsWith("query=")) ?? "";
        expect(query).toContain("pr0: pullRequest");
        expect(query).not.toContain("pr1: pullRequest");
        cb(null, JSON.stringify({
          data: {
            repository: {
              pr0: { ...githubWatchPr(41, "OPEN"), commits: { nodes: [] } },
            },
          },
        }), "");
      },
    );

    const snapshots = await ghService.getPullRequestWatchSnapshots([
      { threadId: "thread-1", prNumber: 41, repoPath: "C:\\Repo" },
      { threadId: "thread-2", prNumber: 41, repoPath: "c:/repo/" },
    ]);

    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(snapshots.map((snapshot) => snapshot.threadId)).toEqual(["thread-1", "thread-2"]);
  });

  it("keeps case-distinct POSIX repository paths in separate batches", async () => {
    mockExecFile.mockImplementation(
      (_cmd: string, args: string[], _opts: unknown, cb: CallbackFn) => {
        const number = Number(args.find((arg) => arg.startsWith("number0="))?.split("=")[1]);
        cb(null, JSON.stringify({
          data: {
            repository: {
              pr0: { ...githubWatchPr(number, "OPEN"), commits: { nodes: [] } },
            },
          },
        }), "");
      },
    );

    await ghService.getPullRequestWatchSnapshots([
      { threadId: "thread-upper", prNumber: 41, repoPath: "/repo/A" },
      { threadId: "thread-lower", prNumber: 42, repoPath: "/repo/a" },
    ]);

    expect(mockExecFile).toHaveBeenCalledTimes(2);
  });

  it("bounds repository work before resolving slugs", async () => {
    const releases: Array<() => void> = [];
    let active = 0;
    let maxActive = 0;
    vi.mocked(ghService.resolveRepoSlug).mockImplementation(() => new Promise((resolve) => {
      active++;
      maxActive = Math.max(maxActive, active);
      const slugNumber = releases.length;
      releases.push(() => {
        active--;
        resolve(`owner/repo-${slugNumber}`);
      });
    }));
    mockExecFile.mockImplementation(
      (_cmd: string, args: string[], _opts: unknown, cb: CallbackFn) => {
        const number = Number(args.find((arg) => arg.startsWith("number0="))?.split("=")[1]);
        cb(null, JSON.stringify({
          data: {
            repository: {
              pr0: { ...githubWatchPr(number, "OPEN"), commits: { nodes: [] } },
            },
          },
        }), "");
      },
    );

    const pending = ghService.getPullRequestWatchSnapshots(
      Array.from({ length: 5 }, (_, index) => ({
        threadId: `thread-${index}`,
        prNumber: index + 1,
        repoPath: `/repo/${index}`,
      })),
    );

    await waitFor(() => releases.length === 3, "expected the fixed worker pool to fill");
    expect(maxActive).toBe(3);
    for (let index = 0; index < 5; index++) {
      await waitFor(() => releases.length > index, `expected repository worker ${index}`);
      releases[index]();
    }
    await pending;
    expect(maxActive).toBe(3);
  });

  it("does not start queued repository work after global cancellation", async () => {
    const started: string[] = [];
    const rejecters: Array<(error: Error) => void> = [];
    vi.mocked(ghService.resolveRepoSlug).mockImplementation((repoPath) => new Promise((_, reject) => {
      started.push(repoPath);
      rejecters.push(reject);
    }));

    const pending = ghService.getPullRequestWatchSnapshots(
      Array.from({ length: 5 }, (_, index) => ({
        threadId: `thread-${index}`,
        prNumber: index + 1,
        repoPath: `/repo/${index}`,
      })),
    );

    await waitFor(() => started.length === 3, "expected the fixed worker pool to fill");
    await ghService.cancelAllInFlight();
    for (const reject of rejecters) reject(new Error("cancelled"));
    await pending;

    expect(started).toHaveLength(3);
  });

  it("skips queued work for a repository after teardown", async () => {
    const started: string[] = [];
    const releases: Array<() => void> = [];
    vi.mocked(ghService.resolveRepoSlug).mockImplementation((repoPath) => new Promise((resolve) => {
      started.push(repoPath);
      releases.push(() => resolve("owner/repo"));
    }));
    mockExecFile.mockImplementation(
      (_cmd: string, args: string[], _opts: unknown, cb: CallbackFn) => {
        const number = Number(args.find((arg) => arg.startsWith("number0="))?.split("=")[1]);
        cb(null, JSON.stringify({
          data: {
            repository: {
              pr0: { ...githubWatchPr(number, "OPEN"), commits: { nodes: [] } },
            },
          },
        }), "");
      },
    );

    const pending = ghService.getPullRequestWatchSnapshots(
      Array.from({ length: 5 }, (_, index) => ({
        threadId: `thread-${index}`,
        prNumber: index + 1,
        repoPath: `/repo/${index}`,
      })),
    );

    await waitFor(() => started.length === 3, "expected the fixed worker pool to fill");
    await ghService.cancelForRepoPath("/repo/3");
    for (let index = 0; index < 4; index++) {
      await waitFor(() => releases.length > index, `expected repository worker ${index}`);
      releases[index]();
    }
    await pending;

    expect(started).not.toContain("/repo/3");
    expect(started).toContain("/repo/4");
  });
});

describe("GithubService.resolveRepoSlug", () => {
  let ghService: GithubService;

  beforeEach(() => {
    vi.clearAllMocks();
    ghService = new GithubService({ findById: () => undefined }, TEST_HOST_RUNTIME, gitRepository, pullRequestClient);
  });

  it("returns owner/repo from gh repo view", async () => {
    mockExecFile.mockImplementationOnce((_cmd: string, args: string[], _opts: unknown, cb: CallbackFn) => {
      expect(args).toContain("repo");
      expect(args).toContain("view");
      cb(null, "owner/my-repo\n", "");
    });
    const slug = await ghService.resolveRepoSlug("/some/repo");
    expect(slug).toBe("owner/my-repo");
  });

  it("caches the slug per repoPath", async () => {
    mockExecFile.mockImplementationOnce((_cmd: string, _args: string[], _opts: unknown, cb: CallbackFn) => {
      cb(null, "owner/cached-repo\n", "");
    });
    await ghService.resolveRepoSlug("/cached");
    const slug = await ghService.resolveRepoSlug("/cached");
    expect(slug).toBe("owner/cached-repo");
    expect(mockExecFile).toHaveBeenCalledTimes(1);
  });

  it("throws when gh repo view fails", async () => {
    mockExecFile.mockImplementationOnce((_cmd: string, _args: string[], _opts: unknown, cb: CallbackFn) => {
      cb(new Error("not a git repo"), "", "");
    });
    await expect(ghService.resolveRepoSlug("/bad")).rejects.toThrow();
  });

  it("deduplicates concurrent calls for the same path", async () => {
    let callCount = 0;
    mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: CallbackFn) => {
      callCount++;
      setImmediate(() => cb(null, "owner/dedup-repo\n", ""));
    });
    const [slug1, slug2] = await Promise.all([
      ghService.resolveRepoSlug("/dedup"),
      ghService.resolveRepoSlug("/dedup"),
    ]);
    expect(slug1).toBe("owner/dedup-repo");
    expect(slug2).toBe("owner/dedup-repo");
    expect(callCount).toBe(1);
  });

  // H2: Slug cache TTL - re-fetches after expiry
  it("re-fetches slug after TTL expires", async () => {
    vi.useFakeTimers();

    mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: CallbackFn) => {
      cb(null, "owner/ttl-repo\n", "");
    });

    // First call populates cache
    await ghService.resolveRepoSlug("/ttl-repo");
    expect(mockExecFile).toHaveBeenCalledTimes(1);

    // Advance past 30-minute TTL
    vi.advanceTimersByTime(31 * 60 * 1000);

    // Second call after TTL should re-fetch
    await ghService.resolveRepoSlug("/ttl-repo");
    expect(mockExecFile).toHaveBeenCalledTimes(2);

    vi.useRealTimers();
  });

  // M2: Malformed slug rejected
  it("throws when gh repo view returns malformed output", async () => {
    mockExecFile.mockImplementationOnce((_cmd: string, _args: string[], _opts: unknown, cb: CallbackFn) => {
      cb(null, "not-a-slug\n", "");
    });
    await expect(ghService.resolveRepoSlug("/malformed")).rejects.toThrow("Unexpected slug format");
  });
});
