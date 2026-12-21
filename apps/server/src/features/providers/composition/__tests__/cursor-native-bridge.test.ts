import { getDefaultSettings } from "@mcode/contracts/models/settings";
import type { TurnRequest } from "@mcode/contracts/providers/interfaces";
import { createCursorProvider, ProviderOperationFailed } from "@mcode/providers";
import { runBoundary } from "@mcode/shared/effect";
import { Effect, Result } from "effect";
import { expect, it, vi } from "vitest";
import { mockShutdownHost } from "../../../../../../../packages/providers/src/private/__tests__/helpers/mock-shutdown-host.js";
import { runNativeCommand } from "./native-command.js";

const promiseCommands = (provider: ReturnType<typeof createCursorProvider>) => ({
  sendTurn: (...args: Parameters<typeof provider.sendTurn>) => runNativeCommand(provider.sendTurn(...args)),
  shutdown: (...args: Parameters<typeof provider.shutdown>) => runNativeCommand(provider.shutdown(...args)),
});
import { AcpSessionRuntime } from "../../../../../../../packages/providers/src/private/protocols/acp/acp-session-runtime.js";

vi.mock("which", () => ({ default: async () => null }));

it("retains Cursor delivery failure context and maps it to the server's existing rejection", async () => {
  const cause = new Error("writer unavailable");
  const start = vi.spyOn(AcpSessionRuntime, "start").mockRejectedValue(new Error("Cursor CLI unavailable"));
  const host = mockShutdownHost(() => {});
  host.events.submit = async () => { throw cause; };
  const native = createCursorProvider({
    configuration: { cliPath: "missing-cursor", idleSessionTtlMs: 60_000 }, host,
    cursor: { settings: { get: getDefaultSettings }, skills: { list: async () => [] } },
  });
  const request: TurnRequest<"cursor"> = {
    turnId: "turn", turnExecutionId: "11111111-1111-4111-8111-111111111111", sessionId: "session",
    workspaceId: "workspace", threadId: "thread", cwd: ".", message: "work", model: "cursor-model",
    permissionMode: "default", approvalReviewMode: "manual", interactionMode: "build", providerOptions: {},
  };
  try {
    const result = await runBoundary(Effect.result(native.sendTurn(request)));
    if (Result.isSuccess(result)) throw new Error("Failed delivery succeeded");
    expect(result.failure).toBeInstanceOf(ProviderOperationFailed);
    expect(result.failure).toMatchObject({ _tag: "ProviderOperationFailed", provider: "cursor", operation: "sendTurn" });
    expect(result.failure.cause).toBe(cause);
    const provider = promiseCommands(native);
    await expect(provider.sendTurn({ ...request, turnExecutionId: "22222222-2222-4222-8222-222222222222" })).rejects.toBe(cause);
  } finally {
    await runBoundary(Effect.result(native.shutdown()));
    start.mockRestore();
  }
});
