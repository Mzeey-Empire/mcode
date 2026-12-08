import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockQuery, mockRenameSession } = vi.hoisted(() => ({ mockQuery: vi.fn(), mockRenameSession: vi.fn(async () => undefined) }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: mockQuery, renameSession: mockRenameSession }));

import { ClaudeProvider, stubEnvService, stubJobObject } from "./helpers/provider-fixture.js";

describe("ClaudeProvider.setSessionTitle", () => {
  let provider: ClaudeProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new ClaudeProvider(stubEnvService(), stubJobObject());
  });

  it("renames a persisted session whose runtime is not loaded, using the thread row's id and directory", async () => {
    await provider.setSessionTitle({ sessionId: "mcode-thread-1", nativeSessionId: "sdk-persisted", cwd: "/repo-wt" }, "Preserve login after refresh");

    expect(mockRenameSession).toHaveBeenCalledExactlyOnceWith("sdk-persisted", "Preserve login after refresh", { dir: "/repo-wt" });
  });

  it("skips a session with no native id anywhere", async () => {
    await provider.setSessionTitle({ sessionId: "mcode-thread-1", nativeSessionId: null, cwd: "/repo-wt" }, "Preserve login after refresh");

    expect(mockRenameSession).not.toHaveBeenCalled();
  });
});
