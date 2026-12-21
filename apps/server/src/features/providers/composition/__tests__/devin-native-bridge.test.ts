import { getDefaultSettings } from "@mcode/contracts/models/settings";
import type { TurnRequest } from "@mcode/contracts/providers/interfaces";
import { createDevinProvider, ProviderOperationFailed, ProviderTurnError } from "@mcode/providers";
import { runBoundary } from "@mcode/shared/effect";
import { Effect, Result } from "effect";
import { expect, it, vi } from "vitest";
import { mockShutdownHost } from "../../../../../../../packages/providers/src/private/__tests__/helpers/mock-shutdown-host.js";
import { runNativeCommand } from "./native-command.js";

vi.mock("which", () => ({ default: async () => null }));

it("retains Devin's failed operation context and maps missing CLI dispatch to the server's existing turn error", async () => {
  const native = createDevinProvider({
    configuration: { cliPath: "missing-devin", idleSessionTtlMs: 60_000 },
    host: mockShutdownHost(() => {}),
    devin: { settings: { get: getDefaultSettings } },
  });
  const request: TurnRequest<"devin"> = {
    turnId: "turn", turnExecutionId: "11111111-1111-4111-8111-111111111111", sessionId: "session",
    workspaceId: "workspace", threadId: "thread", cwd: ".", message: "work", model: "swe-2",
    permissionMode: "default", approvalReviewMode: "manual", interactionMode: "build", providerOptions: {},
  };
  try {
    const result = await runBoundary(Effect.result(native.sendTurn(request)));
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isSuccess(result)) throw new Error("Missing CLI dispatch succeeded");
    expect(result.failure).toBeInstanceOf(ProviderOperationFailed);
    expect(result.failure).toMatchObject({ _tag: "ProviderOperationFailed", provider: "devin", operation: "sendTurn" });
    expect(result.failure.cause).toBeInstanceOf(ProviderTurnError);
    expect(result.failure.cause).toMatchObject({ failure: { kind: "fatal" }, cause: { name: "DevinCliMissingError" } });
    const provider = promiseCommands(native);
    await expect(provider.sendTurn(request)).rejects.toMatchObject({
      name: "ProviderTurnError", failure: { kind: "fatal" }, cause: { name: "DevinCliMissingError" },
    });
  } finally {
    await runNativeCommand(native.shutdown());
  }
});
const promiseCommands = (provider: ReturnType<typeof createDevinProvider>) => ({
  sendTurn: (...args: Parameters<typeof provider.sendTurn>) => runNativeCommand(provider.sendTurn(...args)),
  shutdown: (...args: Parameters<typeof provider.shutdown>) => runNativeCommand(provider.shutdown(...args)),
});

