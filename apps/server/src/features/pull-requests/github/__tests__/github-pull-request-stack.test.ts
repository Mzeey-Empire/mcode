import { describe, expect, it, vi } from "vitest";
import {
  GithubPullRequestClient,
  GithubPullRequestMutationClientError,
  type GithubPullRequestCommandRunner,
} from "../github-pull-request-client.js";
import { parseMergeAsyncResponse, stackMemberReadiness } from "../github-pull-request-stack.js";

const signal = new AbortController().signal;
const target = { owner: "acme", repository: "app", number: 417 };

function stackNode(entries: Array<{ position: number; number: number; state?: string; isDraft?: boolean; mergeStateStatus?: string }>) {
  return {
    pullRequest: {
      number: 417,
      stack: {
        baseRefName: "main",
        number: 9,
        entries: entries.map((entry) => ({
          position: entry.position,
          pullRequest: {
            number: entry.number,
            state: entry.state ?? "OPEN",
            isDraft: entry.isDraft ?? false,
            mergeStateStatus: entry.mergeStateStatus ?? "CLEAN",
          },
        })),
      },
    },
  };
}

function http(status: number, body: unknown): string {
  return `HTTP/2.0 ${status} X\r\ncontent-type: application/json\r\n\r\n${JSON.stringify(body)}`;
}

describe("reading GitHub stacks", () => {
  it("orders members by the position GitHub reports and keeps the verdict of each", async () => {
    const run = vi.fn<GithubPullRequestCommandRunner["run"]>().mockResolvedValue({
      stdout: JSON.stringify({ data: {
        r0: stackNode([
          { position: 2, number: 417, mergeStateStatus: "BLOCKED" },
          { position: 1, number: 412, state: "MERGED" },
          { position: 3, number: 420, isDraft: true, mergeStateStatus: "DRAFT" },
        ]),
        r1: { pullRequest: { number: 5, stack: null } },
      } }),
      stderr: "",
    });
    const stacks = await new GithubPullRequestClient({ run }).readStacks({
      pullRequests: [target, { owner: "acme", repository: "app", number: 5 }],
      signal,
    });
    expect(stacks).toHaveLength(1);
    expect(stacks[0]?.stack.members).toEqual([
      { number: 412, state: "merged", draft: false, readiness: "ready" },
      { number: 417, state: "open", draft: false, readiness: "blocked" },
      { number: 420, state: "open", draft: true, readiness: "blocked" },
    ]);
  });

  it("returns a stack shared by two requested pull requests once", async () => {
    const node = stackNode([{ position: 1, number: 412 }, { position: 2, number: 417 }]);
    const run = vi.fn<GithubPullRequestCommandRunner["run"]>().mockResolvedValue({
      stdout: JSON.stringify({ data: { r0: node, r1: node } }), stderr: "",
    });
    const stacks = await new GithubPullRequestClient({ run }).readStacks({
      pullRequests: [{ ...target, number: 412 }, target], signal,
    });
    expect(stacks.map((entry) => entry.stack.number)).toEqual([9]);
  });

  it("sends owner, name and number as variables and never writes", async () => {
    const run = vi.fn<GithubPullRequestCommandRunner["run"]>().mockResolvedValue({
      stdout: JSON.stringify({ data: { r0: { pullRequest: { number: 417, stack: null } } } }),
      stderr: "",
    });
    await new GithubPullRequestClient({ run }).readStacks({ pullRequests: [target], signal });
    const args = run.mock.calls[0]?.[0] ?? [];
    expect(args).toContain("o0=acme");
    expect(args).toContain("n0=app");
    expect(args.join(" ")).not.toMatch(/\bmutation\b/i);
    expect(args.join(" ")).not.toContain("--method");
  });

  it("maps merge states to a verdict without calling an unknown one ready", () => {
    expect(stackMemberReadiness("CLEAN")).toBe("ready");
    expect(stackMemberReadiness("UNSTABLE")).toBe("ready");
    expect(stackMemberReadiness("BEHIND")).toBe("blocked");
    expect(stackMemberReadiness("UNKNOWN")).toBe("unknown");
    expect(stackMemberReadiness(null)).toBe("unknown");
  });
});

describe("the asynchronous stack merge call", () => {
  it("puts one merge-async request that never bypasses rules and carries the confirmed head", async () => {
    const run = vi.fn<GithubPullRequestCommandRunner["run"]>().mockResolvedValue({
      stdout: http(202, { status: "pending", details: { uuid: "u-1" } }),
      stderr: "",
    });
    const status = await new GithubPullRequestClient({ run }).startStackMerge({
      target, headOid: "a".repeat(40), method: "squash", signal,
    });
    expect(status).toEqual({ state: "pending", uuid: "u-1" });
    const [args, options] = run.mock.calls[0] ?? [[], undefined];
    expect(args).toEqual(expect.arrayContaining(["--method", "PUT", "repos/acme/app/pulls/417/merge-async"]));
    expect(JSON.parse(options?.stdin ?? "{}")).toEqual({
      sha: "a".repeat(40), merge_method: "squash", merge_action: "default", bypass_rules: false,
    });
  });

  it("polls the merge by its id", async () => {
    const run = vi.fn<GithubPullRequestCommandRunner["run"]>().mockResolvedValue({
      stdout: http(200, { status: "merged", details: {} }),
      stderr: "",
    });
    const status = await new GithubPullRequestClient({ run }).pollStackMerge({ target, uuid: "u 1", signal });
    expect(status).toEqual({ state: "merged" });
    expect(run.mock.calls[0]?.[0]).toEqual(expect.arrayContaining(["GET", "repos/acme/app/pulls/417/merge-async/u%201"]));
  });

  it("reads a documented rejection from a failed gh exit as a definite failure", async () => {
    const run = vi.fn<GithubPullRequestCommandRunner["run"]>().mockRejectedValue(Object.assign(new Error("gh: HTTP 409"), {
      stdout: http(409, { message: "Pull request #415 is not mergeable", status: "409" }),
      stderr: "gh: HTTP 409",
      code: 1,
    }));
    const status = await new GithubPullRequestClient({ run }).startStackMerge({
      target, headOid: "a".repeat(40), method: "merge", signal,
    });
    expect(status).toMatchObject({ state: "failed", failureKind: "merge_blocked" });
    expect(status.state === "failed" && status.message).toContain("#415");
  });

  it("reports an unreadable failure as an unknown outcome, because the merge may have started", async () => {
    const run = vi.fn<GithubPullRequestCommandRunner["run"]>().mockRejectedValue(Object.assign(new Error("timeout"), { stdout: "", stderr: "" }));
    const client = new GithubPullRequestClient({ run });
    const attempt = client.startStackMerge({ target, headOid: "a".repeat(40), method: "merge", signal });
    await expect(attempt).rejects.toBeInstanceOf(GithubPullRequestMutationClientError);
    await expect(attempt).rejects.toMatchObject({ outcome: "unknown" });
  });

  it("treats a server error as unknown instead of a definite refusal", () => {
    expect(parseMergeAsyncResponse(http(502, { message: "Bad gateway" }))).toBeNull();
  });

  it("reads a queue answer as enqueued", () => {
    expect(parseMergeAsyncResponse(http(200, { status: "enqueued", details: {} }))).toEqual({ state: "enqueued" });
  });
});
