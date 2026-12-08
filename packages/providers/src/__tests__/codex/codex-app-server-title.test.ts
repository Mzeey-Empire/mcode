import { describe, expect, it, vi } from "vitest";
import { CodexAppServer } from "../../private/codex/codex-app-server.js";

describe("Codex native session titles", () => {
  it("sends the native thread id and title to thread/name/set", async () => {
    const sendRequest = vi.fn(async () => ({}));
    const server = new CodexAppServer({ cliPath: "codex", platform: process.platform, workingDirectory: process.cwd() });
    Reflect.set(server, "_threadId", "native-thread");
    Reflect.set(server, "rpc", { sendRequest });
    await server.setSessionTitle("Fix login persistence");
    expect(sendRequest).toHaveBeenCalledExactlyOnceWith("thread/name/set", {
      threadId: "native-thread", name: "Fix login persistence",
    }, 10000);
  });

  it("does not send a rename before a native thread exists", async () => {
    const sendRequest = vi.fn();
    const server = new CodexAppServer({ cliPath: "codex", platform: process.platform, workingDirectory: process.cwd() });
    Reflect.set(server, "rpc", { sendRequest });
    await server.setSessionTitle("Fix login persistence");
    expect(sendRequest).not.toHaveBeenCalled();
  });
});
