import { describe, expect, it, vi } from "vitest";
import { GithubDirectRunner } from "../github-direct-runner.js";
import { GithubPullRequestClient, type GithubPullRequestCommandRunner } from "../github-pull-request-client.js";

const token = "recognisable-secret-token";
const options = () => ({ signal: new AbortController().signal, timeoutMs: 10_000, maxBuffer: 4096 });
const reply = (body = '{"ok":true}', status = 200, headers = {}) => new Response(body, { status, headers: { "content-type": "application/json", ...headers } });
function harness() {
  const fallback = { run: vi.fn<GithubPullRequestCommandRunner["run"]>().mockResolvedValue({ stdout: token, stderr: "" }) };
  const fetcher = vi.fn<(url: string, init: RequestInit) => Promise<Response>>().mockImplementation(async () => reply());
  return { fallback, fetcher, runner: new GithubDirectRunner(fallback, fetcher) };
}

describe("GitHub direct runner", () => {
  it("sends Code-tab files GET pagination directly to fetch", async () => {
    const { runner, fallback, fetcher } = harness();
    fetcher.mockResolvedValueOnce(reply('[{"filename":"src/code.ts","patch":"+code"}]'));
    const result = await runner.run([
      "api", "--method", "GET", "repos/o/r/pulls/42/files",
      "-F", "per_page=100", "-F", "page=2",
    ], options());
    expect(result.stdout).toBe('[{"filename":"src/code.ts","patch":"+code"}]');
    expect(fetcher.mock.calls[0]?.[0]).toBe("https://api.github.com/repos/o/r/pulls/42/files?per_page=100&page=2");
    expect(fetcher.mock.calls[0]?.[1].method).toBe("GET");
    expect(fetcher.mock.calls[0]?.[1].body).toBeUndefined();
    expect(fallback.run.mock.calls.map(([args]) => args)).toEqual([["auth", "token", "--hostname", "github.com"]]);
  });

  it("evicts by stored body bytes and skips bodies over eight MiB", async () => {
    const { runner, fetcher } = harness();
    const body = "é".repeat(4 * 1024 * 1024);
    const largeOptions = { ...options(), maxBuffer: 10 * 1024 * 1024 };
    fetcher.mockImplementation(async () => reply(body, 200, { etag: '"v1"' }));
    for (let index = 0; index < 8; index++) {
      await runner.run(["api", `users/u${index}`], largeOptions);
    }
    await runner.run(["api", "users/u0"], largeOptions);
    await runner.run(["api", "users/new"], largeOptions);
    await runner.run(["api", "users/u0"], largeOptions);
    await runner.run(["api", "users/u1"], largeOptions);
    expect(new Headers(fetcher.mock.calls[10]?.[1].headers).get("If-None-Match")).toBe('"v1"');
    expect(new Headers(fetcher.mock.calls[11]?.[1].headers).get("If-None-Match")).toBeNull();
    fetcher.mockResolvedValueOnce(reply(body + "x", 200, { etag: '"large"' }));
    await runner.run(["api", "users/large"], largeOptions);
    fetcher.mockResolvedValueOnce(reply("{}"));
    await runner.run(["api", "users/large"], largeOptions);
    expect(new Headers(fetcher.mock.calls[13]?.[1].headers).get("If-None-Match")).toBeNull();
  });

  it.each([
    { args: ["api", "user"], method: "GET", path: "https://api.github.com/user", body: undefined },
    { args: ["api", "orgs/acme"], method: "GET", path: "https://api.github.com/orgs/acme", body: undefined },
    { args: ["api", "repos/o/r/issues/comments/1"], method: "GET", path: "https://api.github.com/repos/o/r/issues/comments/1", body: undefined },
    { args: ["api", "graphql", "-i", "-f", "query=query Q { viewer { login } }", "-f", "owner=acme", "-F", "first=30", "-F", "after=null", "-F", "enabled=true", "-f", "states[]=OPEN", "-f", "states[]=CLOSED"], method: "POST", path: "https://api.github.com/graphql", body: '{"query":"query Q { viewer { login } }","variables":{"owner":"acme","first":30,"after":null,"enabled":true,"states":["OPEN","CLOSED"]}}' },
    { args: ["api", "graphql", "--input", "-"], method: "POST", path: "https://api.github.com/graphql", body: '{"query":"mutation { x }"}', stdin: '{"query":"mutation { x }"}' },
    { args: ["api", "--method", "DELETE", "repos/o/r/pulls/1/requested_reviewers", "--input", "-"], method: "DELETE", path: "https://api.github.com/repos/o/r/pulls/1/requested_reviewers", body: '{"reviewers":["a"]}', stdin: '{"reviewers":["a"]}' },
    { args: ["api", "-i", "--method", "PUT", "repos/o/r/merges", "--input", "-"], method: "PUT", path: "https://api.github.com/repos/o/r/merges", body: "{}", stdin: "{}" },
    { args: ["api", "-i", "--method", "GET", "repos/o/r/merges/id"], method: "GET", path: "https://api.github.com/repos/o/r/merges/id", body: undefined },
    { args: ["api", "--hostname", "git.acme.test", "user", "-H", "Accept: application/test", "-H", "X-GitHub-Api-Version: custom"], method: "GET", path: "https://git.acme.test/api/v3/user", body: undefined },
    { args: ["api", "--hostname", "git.acme.test", "graphql", "--input", "-"], method: "POST", path: "https://git.acme.test/api/graphql", body: "{}", stdin: "{}" },
  ])("preserves API shape $args", async ({ args, method, path, body, stdin }) => {
    const { runner, fetcher } = harness();
    const result = await runner.run(args, { ...options(), stdin });
    const init = fetcher.mock.calls[0]?.[1];
    expect(fetcher.mock.calls[0]?.[0]).toBe(path);
    expect(init?.method).toBe(method);
    expect(init?.body).toBe(body);
    const headers = new Headers(init?.headers);
    expect(headers.get("Authorization")).toBe(`Bearer ${token}`);
    expect(headers.get("User-Agent")).toBe("mcode");
    expect(headers.get("Accept")).toBe(args.includes("Accept: application/test") ? "application/test" : "application/vnd.github+json");
    expect(headers.get("X-GitHub-Api-Version")).toBe(args.includes("X-GitHub-Api-Version: custom") ? "custom" : "2022-11-28");
    expect(result.stdout).toBe(args.includes("-i") ? 'HTTP/2.0 200 OK\r\ncontent-type: application/json\r\n\r\n{"ok":true}' : '{"ok":true}');
  });

  it("refreshes a rejected token once and succeeds", async () => {
    const { runner, fallback, fetcher } = harness();
    fallback.run.mockResolvedValueOnce({ stdout: token, stderr: "" }).mockResolvedValueOnce({ stdout: "fresh-secret", stderr: "" });
    fetcher.mockResolvedValueOnce(reply("{}", 401));
    expect(await runner.run(["api", "user"], options())).toEqual({ stdout: '{"ok":true}', stderr: "" });
    expect(fetcher.mock.calls.map(([, init]) => new Headers(init.headers).get("Authorization"))).toEqual([`Bearer ${token}`, "Bearer fresh-secret"]);
    expect(fallback.run.mock.calls.map(([args]) => args)).toEqual(Array(2).fill(["auth", "token", "--hostname", "github.com"]));
  });

  it("preserves the client's parsed viewer and OAuth scopes", async () => {
    const { runner, fetcher } = harness();
    fetcher.mockResolvedValueOnce(reply(JSON.stringify({ node_id: "U_alice", login: "alice", avatar_url: "https://avatars.github.com/u/1", html_url: "https://github.com/alice" }), 200, { "x-oauth-scopes": "repo, read:org" }));
    expect(await new GithubPullRequestClient(runner).getViewer(options().signal)).toMatchObject({
      actor: { providerNodeId: "U_alice", login: "alice", avatarUrl: "https://avatars.github.com/u/1", profileUrl: "https://github.com/alice" },
      scopes: ["repo", "read:org"],
    });
  });

  it("shares a token lookup, caps requests at eight, and cancels a queued request", async () => {
    const { runner, fallback, fetcher } = harness();
    const completions: Array<(response: Response) => void> = [];
    let eightStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => { eightStarted = resolve; });
    fetcher.mockImplementation(() => new Promise<Response>((resolve) => {
      completions.push(resolve);
      if (completions.length === 8) eightStarted();
    }));
    const requests = Array.from({ length: 8 }, (_, i) => runner.run(["api", `users/u${i}`], options()));
    await started;
    const controller = new AbortController();
    const queued = runner.run(["api", "users/queued"], { ...options(), signal: controller.signal });
    controller.abort();
    await expect(queued).rejects.toMatchObject({ name: "AbortError" });
    expect(fetcher).toHaveBeenCalledTimes(8);
    completions.forEach((complete) => complete(reply()));
    expect(await Promise.all(requests)).toEqual(Array(8).fill({ stdout: '{"ok":true}', stderr: "" }));
    expect(fallback.run).toHaveBeenCalledTimes(1);
    fetcher.mockResolvedValue(reply());
    expect((await runner.run(["api", "user"], options())).stdout).toBe('{"ok":true}');
  });

  it("expires tokens after five minutes and failed lookups after one minute", async () => {
    const { runner, fallback } = harness();
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockReturnValue(0);
      await runner.run(["api", "user"], options());
      clock.mockReturnValue(299_999);
      await runner.run(["api", "user"], options());
      expect(fallback.run).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(300_000);
      fallback.run.mockRejectedValueOnce(new Error("signed out")).mockResolvedValueOnce({ stdout: "gh output", stderr: "" });
      expect((await runner.run(["api", "user"], options())).stdout).toBe("gh output");
      clock.mockReturnValue(360_000);
      expect((await runner.run(["api", "user"], options())).stdout).toBe('{"ok":true}');
      expect(fallback.run.mock.calls.map(([args]) => args[0])).toEqual(["auth", "auth", "api", "auth"]);
    } finally { clock.mockRestore(); }
  });

  it("evicts least recently used responses and expires bodies after an hour", async () => {
    const { runner, fetcher } = harness();
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    fetcher.mockImplementation(async () => reply("{}", 200, { etag: '"v1"' }));
    try {
      for (let index = 0; index < 512; index++) await runner.run(["api", `users/u${index}`], options());
      await runner.run(["api", "users/u0"], options());
      await runner.run(["api", "users/new"], options());
      await runner.run(["api", "users/u1"], options());
      expect(new Headers(fetcher.mock.calls[512]?.[1].headers).get("If-None-Match")).toBe('"v1"');
      expect(new Headers(fetcher.mock.calls[514]?.[1].headers).get("If-None-Match")).toBeNull();
      clock.mockReturnValue(3_600_000);
      await runner.run(["api", "users/u0"], options());
      expect(new Headers(fetcher.mock.calls[515]?.[1].headers).get("If-None-Match")).toBeNull();
    } finally { clock.mockRestore(); }
  });

  it.each([true, false])("surfaces auth failure without looping (changed=%s)", async (changed) => {
    const { runner, fallback, fetcher } = harness();
    fallback.run.mockResolvedValueOnce({ stdout: token, stderr: "" }).mockResolvedValue({ stdout: changed ? "fresh-secret" : token, stderr: "" });
    fetcher.mockImplementation(async () => reply("{}", 401));
    await expect(new GithubPullRequestClient(runner).getViewer(options().signal)).rejects.toMatchObject({ code: "unauthenticated" });
    expect(fallback.run).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenCalledTimes(changed ? 2 : 1);
    await expect(runner.run(["api", "user"], options())).rejects.toMatchObject({ code: 1 });
    expect(fallback.run).toHaveBeenCalledTimes(4);
  });

  it("revalidates a GET and merges fresh rate headers into its saved body", async () => {
    const { runner, fetcher } = harness();
    fetcher.mockResolvedValueOnce(reply('{"login":"alice"}', 200, { etag: '"v1"', "last-modified": "yesterday", "x-ratelimit-remaining": "10" }))
      .mockResolvedValueOnce(new Response(null, { status: 304, headers: { "x-ratelimit-remaining": "9" } }));
    await runner.run(["api", "-i", "user"], options());
    const result = await runner.run(["api", "-i", "user"], options());
    expect(new Headers(fetcher.mock.calls[1]?.[1].headers).get("If-None-Match")).toBe('"v1"');
    expect(result.stdout).toContain('HTTP/2.0 200 OK');
    expect(result.stdout).toContain('x-ratelimit-remaining: 9');
    expect(result.stdout).toContain('{"login":"alice"}');
  });

  it.each([["pr", "view"], ["repo", "view"], ["api", "user", "--jq", ".login"], ["api", "user", "--paginate", "--slurp"], ["api", "user", "--unknown"]])("falls back for %s", async (...args) => {
    const { runner, fallback, fetcher } = harness();
    fallback.run.mockResolvedValue({ stdout: "gh output", stderr: "" });
    expect(await runner.run(args, options())).toEqual({ stdout: "gh output", stderr: "" });
    expect(fetcher).not.toHaveBeenCalled();
    expect(fallback.run.mock.calls[0]?.[0]).toEqual(args);
  });

  it("falls back after token lookup fails and throttles further lookups", async () => {
    const { runner, fallback, fetcher } = harness();
    fallback.run.mockRejectedValueOnce(new Error("not signed in")).mockResolvedValue({ stdout: "gh output", stderr: "" });
    expect((await runner.run(["api", "user"], options())).stdout).toBe("gh output");
    expect((await runner.run(["api", "user"], options())).stdout).toBe("gh output");
    expect(fallback.run.mock.calls.map(([args]) => args)).toEqual([["auth", "token", "--hostname", "github.com"], ["api", "user"], ["api", "user"]]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([401, 403, 404, 422, 429, 500])("returns safe gh-compatible HTTP %s failure", async (status) => {
    const { runner, fetcher } = harness();
    fetcher.mockImplementation(async () => reply(JSON.stringify({ message: `failure ${token}` }), status));
    const failure = await runner.run(["api", "-i", "user"], options()).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 1, stderr: expect.stringContaining(`(HTTP ${status})`), stdout: expect.stringContaining(`HTTP/2.0 ${status}`) });
    expect(JSON.stringify(failure)).not.toContain(token);
    expect(String(failure)).not.toContain(token);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("sanitizes network errors and bounds response output", async () => {
    const { runner, fetcher } = harness();
    fetcher.mockRejectedValueOnce(new Error(token));
    await expect(runner.run(["api", "user"], options())).rejects.toThrow("GitHub request failed");
    fetcher.mockResolvedValueOnce(reply("x".repeat(100)));
    await expect(runner.run(["api", "user"], { ...options(), maxBuffer: 10 })).rejects.toMatchObject({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
  });

  it("never returns a token echoed by a successful response", async () => {
    const { runner, fetcher } = harness();
    fetcher.mockResolvedValueOnce(reply(JSON.stringify({ message: token })));
    expect(await runner.run(["api", "user"], options())).toEqual({ stdout: '{"message":"[redacted]"}', stderr: "" });
  });
});
