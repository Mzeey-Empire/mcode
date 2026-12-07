import "reflect-metadata";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { validateBranchName } from "@mcode/shared";
import { mapRouteError } from "../../../../application/transport/ws-router.js";
import { GitPushService } from "../git-push-service.js";
import { GitRepositoryService } from "../git-repository-service.js";
import { createMockGitExecutor } from "../execution/__tests__/mock-git-executor.js";

vi.mock("@mcode/shared", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@mcode/shared")>()),
  validateBranchName: vi.fn(),
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

function gitFailure(stderr: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error("Command failed: git -C /repo push --set-upstream origin main"), { code: 1, stdout: "", stderr, ...extra });
}

function servicePushingWith(pushError: unknown) {
  const mock = createMockGitExecutor();
  mock.execFn.mockImplementation(async (args: string[]) => {
    if (args[2] === "push") throw pushError;
    if (args.includes("--symbolic-full-name")) throw Object.assign(new Error("no upstream configured"), { code: 128 });
    return { stdout: "", stderr: "" };
  });
  return new GitPushService(
    mock.executor,
    new GitRepositoryService({ findById: vi.fn() } as never, mock.executor),
    { pushPullRequestReviewBranch: vi.fn() } as never,
    { resolvePushTarget: () => ({ kind: "standard" }) } as never,
    { findByWorkspaceBranch: () => [], scheduleBumpAfterPush: vi.fn() } as never,
    { findById: vi.fn() } as never,
  );
}

async function pushFailure(pushError: unknown): Promise<Record<string, unknown>> {
  const service = servicePushingWith(pushError);
  try {
    await service.pushCheckedOutBranch({ workspaceId: "workspace-1", workspacePath: "/repo", branch: "main" });
  } catch (error) {
    return error as Record<string, unknown>;
  }
  throw new Error("push did not fail");
}

describe("probe: git push failure kinds and detail", () => {
  beforeEach(() => {
    vi.mocked(validateBranchName).mockImplementation(() => undefined);
  });

  it("probe: hook declined keeps remote and refused-ref lines and drops To and summary lines", async () => {
    const error = await pushFailure(gitFailure([
      "remote: Running release checks",
      "remote:",
      "remote: branch is frozen",
      "To https://bot:ghp_secret@github.com/o/r.git",
      " ! [remote rejected] main -> main (pre-receive hook declined)",
      "error: failed to push some refs to 'https://bot:ghp_secret@github.com/o/r.git'",
    ].join("\n")));
    expect(error).toMatchObject({
      code: "GIT_PUSH_FAILED",
      kind: "hook-declined",
      detail: "remote: Running release checks\nremote: branch is frozen\n! [remote rejected] main -> main (pre-receive hook declined)",
      message: "Running release checks\nbranch is frozen",
    });
  });

  it("probe: fetch first is remote-ahead", async () => {
    const error = await pushFailure(gitFailure("To /srv/origin.git\n ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs to '/srv/origin.git'"));
    expect(error).toMatchObject({ code: "GIT_PUSH_FAILED", kind: "remote-ahead", detail: "! [rejected]        main -> main (fetch first)" });
  });

  it("probe: non-fast-forward is remote-ahead", async () => {
    const error = await pushFailure(gitFailure(" ! [rejected]        main -> main (non-fast-forward)"));
    expect(error).toMatchObject({ code: "GIT_PUSH_FAILED", kind: "remote-ahead" });
  });

  it("probe: a refused ref with another reason is other", async () => {
    const error = await pushFailure(gitFailure(" ! [remote rejected] main -> main (shallow update not allowed)"));
    expect(error).toMatchObject({ code: "GIT_PUSH_FAILED", kind: "other", detail: "! [remote rejected] main -> main (shallow update not allowed)" });
  });

  it("probe: removes user info from a fatal line URL", async () => {
    const error = await pushFailure(gitFailure("fatal: unable to access 'https://user:tok@github.com/o/r.git/': Authentication failed"));
    expect(error).toMatchObject({
      code: "GIT_PUSH_FAILED",
      kind: "other",
      detail: "fatal: unable to access 'https://github.com/o/r.git/': Authentication failed",
    });
  });

  it("probe: removes a token from a URL query", async () => {
    const error = await pushFailure(gitFailure("fatal: unable to access 'https://git.example.com/o/r.git?access_token=tok': 403"));
    expect(error).toMatchObject({ detail: "fatal: unable to access 'https://git.example.com/o/r.git': 403" });
  });

  it("probe: falls back to the cleaned short reason when no line qualifies", async () => {
    const error = await pushFailure(gitFailure("Connection to https://u:p@git.example.com/r?t=1 reset"));
    expect(error).toMatchObject({ code: "GIT_PUSH_FAILED", kind: "other", detail: "Connection to https://git.example.com/r reset" });
  });

  it("probe: a timeout is timed-out with the message as detail", async () => {
    const error = await pushFailure(Object.assign(new Error("Command failed: git -C /repo push"), { killed: true }));
    expect(error).toMatchObject({ code: "GIT_PUSH_FAILED", kind: "timed-out", message: "Push timed out after 60s", detail: "Push timed out after 60s" });
  });

  it("probe: the router sends code, message and only kind and detail as data", async () => {
    const error = await pushFailure(gitFailure(" ! [rejected]        main -> main (fetch first)"));
    const response = mapRouteError({ id: "push-1", method: "git.push", params: {} } as never, error);
    expect(response).toEqual({
      id: "push-1",
      error: {
        code: "GIT_PUSH_FAILED",
        message: "! [rejected]        main -> main (fetch first)",
        data: { kind: "remote-ahead", detail: "! [rejected]        main -> main (fetch first)" },
      },
    });
  });

  it("probe: a non-git error passes through unchanged", async () => {
    const plain = new Error("socket hang up");
    const error = await pushFailure(plain);
    expect(error).toBe(plain);
  });
});
