import { describe, expect, it, vi } from "vitest";
import * as NodePath from "node:path";
import {
  GithubPullRequestClient,
  GithubPullRequestMutationClientError,
  type GithubPullRequestCommandRunner,
} from "../github-pull-request-client.js";

const signal = new AbortController().signal;

function viewerResponse(extraHeaders: string[] = []): string {
  return [
    "HTTP/2.0 200 OK",
    "X-Oauth-Scopes: repo",
    ...extraHeaders,
    "",
    JSON.stringify({
      node_id: "U_viewer",
      login: "viewer",
      avatar_url: "https://avatars.githubusercontent.com/u/1",
      html_url: "https://github.com/viewer",
    }),
  ].join("\r\n");
}

/** Answers `gh --version` and `gh api -i user` the way the real CLI does. */
function cliRunner(options: { version?: string | Error; headers?: string[] }): GithubPullRequestCommandRunner["run"] {
  return vi.fn(async (args: readonly string[]) => {
    if (args[0] === "--version") {
      if (options.version instanceof Error) throw options.version;
      return { stdout: options.version ?? "", stderr: "" };
    }
    return { stdout: viewerResponse(options.headers), stderr: "" };
  });
}

describe("GithubPullRequestClient attachments", () => {
  describe("viewer attach support", () => {
    it.each([new Error("process failed"), "unreadable version"])("retries a failed version probe: %s", async (failure) => {
      let probes = 0;
      const run: GithubPullRequestCommandRunner["run"] = async (args, options) => {
        if (args[0] !== "--version") return { stdout: viewerResponse(), stderr: "" };
        expect(options.signal).not.toBe(signal);
        expect(options.timeoutMs).toBe(10_000);
        probes++;
        if (probes === 1) {
          if (failure instanceof Error) throw failure;
          return { stdout: failure, stderr: "" };
        }
        return { stdout: "gh version 2.99.0", stderr: "" };
      };
      const client = new GithubPullRequestClient({ run });
      expect((await client.getViewer(signal)).canAttachFiles).toBe(false);
      expect((await client.getViewer(signal)).canAttachFiles).toBe(true);
      expect((await client.getViewer(signal)).canAttachFiles).toBe(true);
      expect(probes).toBe(2);
    });
    it("reads CLI capability once even for concurrent viewer requests", async () => {
      const run = cliRunner({ version: "gh version 2.99.0" });
      const client = new GithubPullRequestClient({ run });
      const viewers = await Promise.all([client.getViewer(signal), client.getViewer(signal)]);
      expect(viewers.map((viewer) => viewer.canAttachFiles)).toEqual([true, true]);
      expect(vi.mocked(run).mock.calls.filter(([args]) => args[0] === "--version")).toHaveLength(1);
    });
    it.each([
      ["gh version 2.99.0 (2026-09-01)\nhttps://github.com/cli/cli/releases/tag/v2.99.0", true],
      ["gh version 2.99.1 (2026-09-10)", true],
      ["gh version 3.0.0 (2027-01-01)", true],
      ["gh version 2.98.9 (2026-08-01)", false],
      ["gh version 1.99.0 (2024-01-01)", false],
      ["not a version line", false],
    ])("reads %j as attach support %s", async (version, expected) => {
      const client = new GithubPullRequestClient({ run: cliRunner({ version }) });
      expect((await client.getViewer(signal)).canAttachFiles).toBe(expected);
    });

    it("reports no attach support when the CLI cannot print its version", async () => {
      const client = new GithubPullRequestClient({ run: cliRunner({ version: new Error("spawn gh ENOENT") }) });
      expect((await client.getViewer(signal)).canAttachFiles).toBe(false);
    });

    it("reports no attach support on GitHub Enterprise Server even with a new CLI", async () => {
      const client = new GithubPullRequestClient({
        run: cliRunner({ version: "gh version 2.99.0 (2026-09-01)", headers: ["X-GitHub-Enterprise-Version: 3.14.2"] }),
      });
      expect((await client.getViewer(signal)).canAttachFiles).toBe(false);
    });
  });

  describe("postComment with files", () => {
    const pullRequest = { owner: "Mzeey-Empire", repository: "mcode", number: 42 };
    const attachments = [
      { path: NodePath.resolve("staging#profile/u1/before.png"), alt: "before.png" },
      { path: NodePath.resolve("staging#profile/u2/demo.mp4"), alt: "demo.mp4" },
    ];

    function commentRunner(overrides: Partial<Record<"comment" | "read", () => Promise<{ stdout: string; stderr: string }>>> = {}) {
      return vi.fn<GithubPullRequestCommandRunner["run"]>(async (args) => {
        if (args[0] === "pr") {
          return overrides.comment
            ? overrides.comment()
            : { stdout: "https://github.com/Mzeey-Empire/mcode/pull/42#issuecomment-987\n", stderr: "" };
        }
        if (overrides.read) return overrides.read();
        return {
          stdout: JSON.stringify({
            node_id: "IC_987",
            html_url: "https://github.com/Mzeey-Empire/mcode/pull/42#issuecomment-987",
            created_at: "2026-12-02T10:00:00Z",
          }),
          stderr: "",
        };
      });
    }

    it("uploads every file through gh pr comment with the body on stdin and returns the comment", async () => {
      const run = commentRunner();
      const body = "Before and after, keep this prose out of argv.";

      const receipt = await new GithubPullRequestClient({ run }).postComment({
        pullRequestProviderNodeId: "PR_node",
        pullRequest,
        body,
        attachments,
        clientMutationId: "11111111-1111-4111-8111-111111111111",
        signal,
      });

      expect(receipt).toEqual({
        providerNodeId: "IC_987",
        url: "https://github.com/Mzeey-Empire/mcode/pull/42#issuecomment-987",
        createdAt: "2026-12-02T10:00:00Z",
      });
      const [args, options] = run.mock.calls[0]!;
      expect(args).toEqual([
        "pr", "comment", "42", "-R", "Mzeey-Empire/mcode", "--body-file", "-",
        "--attach", `${NodePath.join("u1", "before.png")}#before.png`,
        "--attach", `${NodePath.join("u2", "demo.mp4")}#demo.mp4`,
      ]);
      expect(options.cwd).toBe(NodePath.resolve("staging#profile"));
      expect(args.join(" ")).not.toContain(body);
      expect(options.stdin).toBe(body);
      expect(run.mock.calls[1]![0]).toEqual(["api", "repos/Mzeey-Empire/mcode/issues/comments/987"]);
    });

    it("keeps a comment without files on the GraphQL path", async () => {
      const run = vi.fn<GithubPullRequestCommandRunner["run"]>(async () => ({
        stdout: JSON.stringify({ data: { addComment: { commentEdge: { node: {
          id: "IC_plain",
          url: "https://github.com/Mzeey-Empire/mcode/pull/42#issuecomment-1",
          createdAt: "2026-12-02T10:00:00.000Z",
        } } } } }),
        stderr: "",
      }));

      await new GithubPullRequestClient({ run }).postComment({
        pullRequestProviderNodeId: "PR_node",
        pullRequest,
        body: "No files",
        clientMutationId: "11111111-1111-4111-8111-111111111111",
        signal,
      });

      expect(run.mock.calls[0]![0]).toEqual(["api", "graphql", "--input", "-"]);
    });

    it.each([
      ["a 403 from GitHub", "gh: HTTP 403: Resource not accessible by integration", "definite"],
      ["a rate limit", "API rate limit exceeded", "definite"],
      ["a timeout or crash", "signal: killed", "unknown"],
    ])("treats %s as a %s failure", async (_label, stderr, outcome) => {
      const run = commentRunner({
        comment: async () => { throw Object.assign(new Error("Command failed"), { stderr, stdout: "" }); },
      });

      const failure = await new GithubPullRequestClient({ run }).postComment({
        pullRequestProviderNodeId: "PR_node", pullRequest, body: "Body", attachments,
        clientMutationId: "11111111-1111-4111-8111-111111111111", signal,
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(GithubPullRequestMutationClientError);
      expect((failure as GithubPullRequestMutationClientError).outcome).toBe(outcome);
    });

    it("reports an unknown outcome when the CLI prints no comment URL", async () => {
      const run = commentRunner({ comment: async () => ({ stdout: "done\n", stderr: "" }) });

      await expect(new GithubPullRequestClient({ run }).postComment({
        pullRequestProviderNodeId: "PR_node", pullRequest, body: "Body", attachments,
        clientMutationId: "11111111-1111-4111-8111-111111111111", signal,
      })).rejects.toMatchObject({ outcome: "unknown" });
    });

    it("reports an unknown outcome when the posted comment cannot be read back", async () => {
      const run = commentRunner({ read: async () => { throw new Error("network"); } });

      await expect(new GithubPullRequestClient({ run }).postComment({
        pullRequestProviderNodeId: "PR_node", pullRequest, body: "Body", attachments,
        clientMutationId: "11111111-1111-4111-8111-111111111111", signal,
      })).rejects.toMatchObject({ outcome: "unknown" });
    });
  });

  describe("getAccountPlan", () => {
    function planRunner(responses: Record<string, unknown>) {
      return vi.fn<GithubPullRequestCommandRunner["run"]>(async (args) => {
        const response = responses[args[1] ?? ""];
        if (response === undefined) throw Object.assign(new Error("HTTP 404"), { stderr: "HTTP 404" });
        return { stdout: JSON.stringify(response), stderr: "" };
      });
    }

    it("uses the viewer's own plan for a repository they own", async () => {
      const client = new GithubPullRequestClient({
        run: planRunner({ user: { login: "Viewer", plan: { name: "pro" } } }),
      });
      expect(await client.getAccountPlan("viewer", signal)).toBe("paid");
    });

    it("reads an organisation's plan when the viewer owns a different account", async () => {
      const client = new GithubPullRequestClient({
        run: planRunner({
          user: { login: "viewer", plan: { name: "free" } },
          "orgs/acme": { login: "acme", plan: { name: "team" } },
        }),
      });
      expect(await client.getAccountPlan("acme", signal)).toBe("paid");
    });

    it("falls back to the Free limit when the organisation hides its plan or cannot be read", async () => {
      const hidden = new GithubPullRequestClient({
        run: planRunner({ user: { login: "viewer", plan: { name: "pro" } }, "orgs/acme": { login: "acme" } }),
      });
      expect(await hidden.getAccountPlan("acme", signal)).toBe("free");
      const unreadable = new GithubPullRequestClient({ run: planRunner({ user: { login: "viewer", plan: { name: "pro" } } }) });
      expect(await unreadable.getAccountPlan("acme", signal)).toBe("free");
    });
  });
});
