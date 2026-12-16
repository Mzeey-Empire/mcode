import "reflect-metadata";
import * as NodeEvents from "node:events";
import { Effect, Fiber, Layer } from "effect";
import { runWithLayer } from "../../../../../../../packages/shared/src/effect/testing.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GithubRemote, GithubRemoteLive, githubRemoteRunner, makeGithubRemote } from "../github-direct-runner.js";
import { GithubPullRequestClient, GithubPullRequestClientError } from "../github-pull-request-client.js";

const { execFile } = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock("node:child_process", () => ({ execFile }));

const options = () => ({ signal: new AbortController().signal, timeoutMs: 10_000, maxBuffer: 4096 });

describe("scoped GitHub remote", () => {
  beforeEach(() => { execFile.mockReset(); });

  it("kills an interrupted gh child, admits its queued successor, and kills remaining children on scope close", async () => {
    const children: Array<NodeEvents.EventEmitter & { kill: ReturnType<typeof vi.fn> }> = [];
    execFile.mockImplementation(() => {
      const child = Object.assign(new NodeEvents.EventEmitter(), { kill: vi.fn() });
      children.push(child);
      return child;
    });

    await runWithLayer(Effect.gen(function* () {
      const remote = yield* GithubRemote;
      const first = yield* Effect.forkScoped(remote.command(["first"], options()), { startImmediately: true });
      yield* Effect.forkScoped(remote.command(["second"], options()), { startImmediately: true });
      yield* Effect.forkScoped(remote.command(["third"], options()), { startImmediately: true });
      yield* Effect.forkScoped(remote.command(["queued"], options()), { startImmediately: true });
      expect(execFile.mock.calls.map((call) => call[1])).toEqual([["first"], ["second"], ["third"]]);
      yield* Fiber.interrupt(first);
      yield* Effect.promise(() => vi.waitFor(() => expect(children).toHaveLength(4)));
      expect(children[0]?.kill).toHaveBeenCalledTimes(1);
      expect(execFile.mock.calls[3]?.[1]).toEqual(["queued"]);
    }), GithubRemoteLive);

    expect(children.map((child) => child.kill.mock.calls.length)).toEqual([1, 1, 1, 1]);
  });

  it("admits at most eight HTTP requests and releases in-flight requests when its layer closes", async () => {
    const releases: Array<() => void> = [];
    let active = 0;
    let peak = 0;
    const fetcher = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
      active++;
      peak = Math.max(peak, active);
      const abort = () => { active--; reject(new Error("aborted")); };
      init.signal?.addEventListener("abort", abort, { once: true });
      releases.push(() => {
        active--;
        init.signal?.removeEventListener("abort", abort);
        resolve(new Response("{}"));
      });
    }));
    const layer = Layer.effect(GithubRemote)(Effect.gen(function* () {
      return makeGithubRemote(yield* Effect.scope, { run: async () => ({ stdout: "test-token", stderr: "" }) }, fetcher);
    }));

    await runWithLayer(Effect.gen(function* () {
      const remote = yield* GithubRemote;
      for (let index = 0; index < 9; index++) {
        yield* Effect.forkScoped(remote.run(["api", `repos/o/r/pulls/${index}`], options()), { startImmediately: true });
      }
      yield* Effect.promise(() => vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(8)));
      expect(active).toBe(8);
      releases[0]?.();
      yield* Effect.promise(() => vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(9)));
      expect(peak).toBe(8);
    }), layer);
    expect(active).toBe(0);
  });

  it("fences queued watcher commands while an accepted client write survives watcher cancellation", async () => {
    const completions = new Map<string, () => void>();
    execFile.mockImplementation((_file: string, args: string[], _options: unknown, callback: (error: null, stdout: string, stderr: string) => void) => {
      completions.set(args.join(" "), () => callback(null, "accepted", ""));
      return Object.assign(new NodeEvents.EventEmitter(), { kill: vi.fn() });
    });
    await runWithLayer(Effect.gen(function* () {
      const remote = yield* GithubRemote;
      for (const name of ["first", "second", "third"]) {
        yield* Effect.forkScoped(Effect.result(remote.command([name], options())), { startImmediately: true });
      }
      const queued = yield* Effect.forkScoped(Effect.result(remote.command(["queued"], options())), { startImmediately: true });
      const write = yield* Effect.forkScoped(remote.run(["pr", "create"], options()), { startImmediately: true });
      yield* Effect.promise(() => vi.waitFor(() => expect(completions.size).toBe(4)));
      yield* remote.cancel(undefined, "win32");
      expect(yield* Fiber.join(queued)).toMatchObject({ _tag: "Failure", failure: { cause: { name: "AbortError" } } });
      expect([...completions.keys()]).toEqual(["first", "second", "third", "pr create"]);
      completions.get("pr create")?.();
      expect(yield* Fiber.join(write)).toEqual({ stdout: "accepted", stderr: "" });
    }), GithubRemoteLive);
  });

  it("preserves a rate-limited read's code and reset timestamp through the Promise facade", async () => {
    const remote = makeGithubRemote(undefined, { run: async () => ({ stdout: "test-token", stderr: "" }) }, async () => new Response(
      '{"message":"API rate limit exceeded"}',
      { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1893456000" } },
    ));
    const client = new GithubPullRequestClient(githubRemoteRunner(remote));
    const failure = await client.getViewer(options().signal).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(GithubPullRequestClientError);
    expect(failure).toMatchObject({ code: "rate_limited", resetAt: "2030-01-01T00:00:00.000Z" });
  });
});
