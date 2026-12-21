import { describe, it, expect, vi, beforeEach } from "vitest";
import { runBoundary } from "@mcode/shared/effect";

const { mockQuery, mockRenameSession } = vi.hoisted(() => ({ mockQuery: vi.fn(), mockRenameSession: vi.fn(async () => undefined) }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: mockQuery, renameSession: mockRenameSession }));

import { ClaudeProvider, stubEnvService, stubJobObject } from "./helpers/provider-fixture.js";
import { mockShutdownHost } from "../../__tests__/helpers/mock-shutdown-host.js";

describe("ClaudeProvider.setSessionTitle", () => {
  let provider: ClaudeProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new ClaudeProvider(stubEnvService(), stubJobObject());
  });

  it("renames a persisted session whose runtime is not loaded, using the thread row's id and directory", async () => {
    await runBoundary(provider.setSessionTitle({ sessionId: "mcode-thread-1", nativeSessionId: "sdk-persisted", cwd: "/repo-wt" }, "Preserve login after refresh"));

    expect(mockRenameSession).toHaveBeenCalledExactlyOnceWith("sdk-persisted", "Preserve login after refresh", { dir: "/repo-wt" });
  });

  it("skips a session with no native id anywhere", async () => {
    await runBoundary(provider.setSessionTitle({ sessionId: "mcode-thread-1", nativeSessionId: null, cwd: "/repo-wt" }, "Preserve login after refresh"));

    expect(mockRenameSession).not.toHaveBeenCalled();
  });
});

describe("ClaudeProvider.setSessionTitle before the SDK has written the session file", () => {
  const SESSION_ID = "mcode-thread-title";
  const target = { sessionId: SESSION_ID, nativeSessionId: "sdk-title", cwd: "/repo-wt" };
  let provider: ClaudeProvider;
  let endTurn!: () => void;

  beforeEach(() => {
    vi.clearAllMocks();
    // The SDK reports its session id at init but writes the file only once the turn is under way.
    mockQuery.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      const turnMayEnd = new Promise<void>((resolve) => { endTurn = resolve; });
      let closeSession!: () => void;
      const closed = new Promise<void>((resolve) => { closeSession = resolve; });
      const stream = (async function* () {
        await prompt[Symbol.asyncIterator]().next();
        yield { type: "system", subtype: "init", session_id: "sdk-title" };
        await turnMayEnd;
        yield { type: "result", is_error: false, result: "done", usage: { output_tokens: 1 } };
        await closed;
      })();
      return Object.assign(stream, { close: closeSession });
    });
    provider = new ClaudeProvider(stubEnvService(), stubJobObject(), undefined, undefined, undefined, mockShutdownHost(() => undefined));
  });

  async function startTurn(): Promise<void> {
    await runBoundary(provider.sendTurn({
      turnId: "turn-title", turnExecutionId: "44444444-4444-4444-8444-444444444444",
      sessionId: SESSION_ID, threadId: "thread-title", workspaceId: "workspace-title", message: "hi", cwd: "/repo-wt",
      model: "claude-sonnet-4-6", permissionMode: "supervised", approvalReviewMode: "manual", interactionMode: "build", providerOptions: {},
    }));
  }

  it("applies a title the SDK rejected when the turn ends", async () => {
    await startTurn();
    mockRenameSession.mockRejectedValueOnce(new Error("Session sdk-title not found in project directory"));

    await runBoundary(provider.setSessionTitle(target, "Preserve login after refresh"));
    expect(mockRenameSession).toHaveBeenCalledTimes(1);

    endTurn();
    await vi.waitFor(() => expect(mockRenameSession).toHaveBeenCalledTimes(2));
    expect(mockRenameSession).toHaveBeenLastCalledWith("sdk-title", "Preserve login after refresh", { dir: "/repo-wt" });
    await runBoundary(provider.shutdown());
  });

  it("keeps only the latest title when a second one arrives before the turn ends", async () => {
    await startTurn();
    mockRenameSession.mockRejectedValue(new Error("Session sdk-title not found in project directory"));

    await runBoundary(provider.setSessionTitle(target, "First title"));
    await runBoundary(provider.setSessionTitle(target, "Second title"));
    mockRenameSession.mockResolvedValue(undefined);

    endTurn();
    await vi.waitFor(() => expect(mockRenameSession).toHaveBeenCalledTimes(3));
    expect(mockRenameSession).toHaveBeenLastCalledWith("sdk-title", "Second title", { dir: "/repo-wt" });
    await runBoundary(provider.shutdown());
  });
});
